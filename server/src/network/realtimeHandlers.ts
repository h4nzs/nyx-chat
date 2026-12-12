// server/src/network/realtimeHandlers.ts
//
// Extracted realtime handlers (KEY_SYNC, ACK) that were previously
// inlined as switch cases inside redisBridge.ts. Message submission is REST-only
// through the conversation token (docs/44 H); CHAT_MESSAGE is inbound-only.
//
// They are intentionally dependency-injected via `RealtimeContext` so that BOTH
// the Rust-WebTransport upstream path (redisBridge.ts) and the new socket.io
// WebSocket fallback gateway (gateway.ts) can drive identical business logic
// without creating an import cycle between this module and redisBridge.ts.
//
// The bodies below are carried over VERBATIM from redisBridge.ts — only the
// bridge-local helpers (sendAck / emitEventToUser / sendJsonToUser / prisma /
// redisClient / pubClient / checkRateLimit / isActiveDeviceAllowed) are now
// reached through `ctx`. Do NOT redesign the logic here.

import type { RedisClientType } from 'redis';
import type { PrismaClient } from '@prisma/client';
import {
  TransportOpCode,
  PushSubscribePayloadSchema,
  PushVerifyPayloadSchema,
} from '@nyx/shared';
import type {
  KeyRequestPayload,
  KeyFulfillmentPayload,
  GroupKeyRequestPayload,
} from '@nyx/shared';
import crypto from 'crypto';

import { encodeMessageContent } from '../utils/messageContent.js';
// [docs/28 Tier 2 — B1] seq atomik per-conversation.
import { reserveMessageSeq, type SeqPrismaClient } from '../utils/messageSequence.js';
// [docs/28 Tier 2 — B3] message time bucket (coarse createdAt/expiresAt).
import { messageTimeBucket } from '../utils/temporalBucket.js';
import { sendPushVerificationChallenge } from '../utils/sendPushNotification.js';
// [docs/44 G] One-time challenge binding an endpoint to a device that can receive.
import {
  consumePushChallenge,
  createPushChallenge,
  type PushChallengeStore,
} from '../utils/pushChallenge.js';
import {
  isAllowedPushEndpoint,
  PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE,
} from '../utils/pushEndpoint.js';
import { sanitizeForLog } from '../utils/logger.js';
import { getSodium } from '../lib/sodium.js';
import { credentialTokenMatches, sealAtRest } from '../utils/atRestSecrets.js';
import {
  identityTag,
  openIdentityMembers,
  sealIdentity,
} from '../utils/redisIdentity.js';
// [docs/44 C] View-once keys are conversation-scoped HMAC tags built inside
// viewOnceState.ts, so this module needs no direct tag import.
// [docs/44 C] View-once recipient/open state lives in Redis; the only thing
// Postgres keeps is the `isViewOnce` flag on the message row.
import { tagCandidates } from '../utils/routingIdentity.js';
// [AUDIT 2026-10-31 — F-02/F-11] Authorization for SYSTEM row writes over realtime.
import { authorizeGroupSystemWrite, type GroupRealtimeAuthDb } from '../utils/groupRealtimeAuth.js';
// [AUDIT PASS 2 — REG-2/N-02] Participant proof is scoped PER conversation (not
// a global peer union, which is empty for 1:1 and for the group creator).
import {
  filterConversationParticipants,
  isConversationParticipant,
  type ConversationParticipantDb,
} from '../utils/conversationParticipants.js';
// [AUDIT media purge] Unsend also destroys the R2 blob, not just the DB row.
import { deleteR2File } from '../utils/r2.js';
// [docs/28 Tier 4] sender identity at rest: a client pseudonym is used as-is,
// otherwise the userId is stored SEALED and opened again on the read path.
import {
  openSenderId,
  sealSystemContentDeviceKeys,
  senderIdForStorage,
} from '../utils/senderIdentity.js';
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js';
// [docs/30 §30.9 WS-E(2)] Call relay is addressed through an opaque relay token.
import { relayCallSignal } from '../utils/callRelayTokens.js';
// [docs/30 WS-G] Event-only metrics: the label is a short opcode, never a userId.
import { incCounter, SECURITY_BLOCKS } from '../utils/metrics.js';
// [AUDIT 2026-10-24] GUEST-only cap (burner identities can be minted repeatedly)
// and a per-user room index so disconnect cleanup does not scan the keyspace.
import { burnerHostKey, BURNER_TERMINATED_TTL_SECONDS, decodeBurnerHost } from '../utils/burnerRooms.js';
import { BURNER_EVENT_RATE_LIMIT } from '../utils/guestPolicy.js';
import { joinRoom, type RoomRedisClient } from '../utils/roomMembership.js';

/**
 * Dependency-injection context. Every helper the extracted handlers need is
 * supplied by the caller (redisBridge.ts for the WT path, gateway.ts for the
 * WS path) so outbound delivery always rides `nyx:downstream` uniformly.
 */
export interface RealtimeContext {
  sendToUser: (
    targetUserId: string,
    opCode: TransportOpCode,
    base64Payload: string,
    isDatagram?: boolean,
    deviceId?: string
  ) => Promise<void>;
  sendToDevice: (
    targetUserId: string,
    targetDeviceId: string,
    opCode: TransportOpCode,
    base64Payload: string,
    isDatagram?: boolean
  ) => Promise<void>;
  broadcastToUsers: (
    userIds: string[],
    opCode: TransportOpCode,
    data: unknown
  ) => Promise<void>;
  sendJsonToUser: (
    targetUserId: string,
    opCode: TransportOpCode,
    data: unknown,
    isDatagram?: boolean,
    deviceId?: string
  ) => Promise<void>;
  checkRateLimit: (
    userId: string,
    event: string,
    limit: number,
    windowSeconds: number
  ) => Promise<boolean>;
  isActiveDeviceAllowed: (userId: string, deviceId: string) => Promise<boolean>;
  prisma: PrismaClient;
  redisClient: RedisClientType;
  pubClient: RedisClientType;
}

// --- Internal thin wrappers (mirror redisBridge.sendAck / emitEventToUser) ---
// These are reimplemented here (instead of imported) to keep this module free
// of a runtime import on redisBridge.ts and thus break the cycle.

async function sendAck(
  ctx: RealtimeContext,
  userId: string,
  deviceId: string,
  msgId: string,
  data: Record<string, unknown>
): Promise<void> {
  await ctx.sendJsonToUser(userId, TransportOpCode.ACK, { msgId, data }, false, deviceId);
}

async function emitEventToUser(
  ctx: RealtimeContext,
  userId: string,
  event: string,
  data: unknown,
  deviceId?: string
): Promise<void> {
  await ctx.sendJsonToUser(userId, TransportOpCode.KEY_SYNC, { event, data }, false, deviceId);
}

/** Opcode label that is safe for metrics (`0x3`) — a bounded value, no identity. */
function opcodeLabel(opCode: number): string {
  return `0x${opCode.toString(16)}`;
}

// ===========================================================================
// KEY_SYNC (0x02) — session / group key exchange + assorted realtime events
// ===========================================================================
export async function handleKeySync(
  ctx: RealtimeContext,
  userId: string,
  deviceId: string,
  payload: { event: string, msgId: string, data: unknown },
  _msgIdFromRust?: string
): Promise<void> {
   const { event, msgId, data } = payload;

   try {
     switch (event) {
       case 'session:request_key': {
         const { conversationId, sessionId, targetId } = data as KeyRequestPayload;
         if (!conversationId) return;
         if (!await ctx.checkRateLimit(userId, 'session_request_key', 20, 60)) return;

         if (targetId) {
             // [AUDIT session:request_key] `targetId` comes from the payload;
             // without participant proof the key request could be sent to an
             // arbitrary id (spam + leaking activity to an unrelated person).
             // The requester must also be a participant of the named conversation.
             const participantDb = ctx.prisma as unknown as ConversationParticipantDb;
             const [requesterIsParticipant, targetIsParticipant] = await Promise.all([
               isConversationParticipant(participantDb, conversationId, userId).catch(() => false),
               isConversationParticipant(participantDb, conversationId, targetId).catch(() => false),
             ]);
             if (!requesterIsParticipant || !targetIsParticipant) {
               console.warn('[Security] session:request_key denied — requester/target is not a participant:', sanitizeForLog(userId));
               await emitEventToUser(ctx, userId, 'session:request_key_failed', { sessionId, targetId: 'UNAUTHORIZED', reason: 'Not a conversation participant' });
               break;
             }

             const me = await ctx.prisma.user.findUnique({ where: { id: userId }, include: { devices: { where: { id: deviceId } } } });
             const meDevice = me?.devices[0];

             await emitEventToUser(ctx, targetId, 'session:request_key', {
                 conversationId,
                 requesterId: userId,
                 sessionId,
                 requesterPqPublicKey: meDevice?.pqPublicKey ? Buffer.from(meDevice.pqPublicKey).toString('base64url') : undefined,
                 requesterDeviceId: deviceId
             });
         } else if (sessionId) {
             // In Opaque Mailbox, we can't find an online participant automatically because we don't know who they are.
             // We require the client to provide targetId.
             await emitEventToUser(ctx, userId, "session:request_key_failed", { sessionId, targetId: "UNKNOWN", reason: "Opaque Mailbox requires targetId" });
         }
         break;
       }

       case 'session:fulfill_response': {
         const { requesterId, conversationId, sessionId, encryptedKey, targetDeviceId } = data as KeyFulfillmentPayload;
         if (!requesterId || !conversationId || !encryptedKey) return;
         if (!await ctx.checkRateLimit(userId, 'session_fulfill_response', 60, 60)) return;

         // [AUDIT F-11 remaining] The FULFILLER must also be a participant of the
         // same conversation. Previously only the requester was checked, so a
         // user who knew `conversationId` + `requesterId` could send a key
         // envelope to a conversation that was not theirs. The client verifies
         // the X3DH derivation, but the server need not relay an envelope from a
         // non-participant.
         const fulfillerIsParticipant = await isConversationParticipant(
           ctx.prisma as unknown as ConversationParticipantDb,
           conversationId,
           userId
         ).catch(() => false);
         if (!fulfillerIsParticipant) {
           console.warn('[Security] session:fulfill_response denied — fulfiller is not a conversation participant:', sanitizeForLog(userId));
           return;
         }

         // [AUDIT F-11] Only relay the key to a PEER (someone who actually shares
         // the conversation with the sender). Previously `requesterId` from the
         // payload was forwarded as-is: any user could spray `session:new_key` at
         // an arbitrary id. Key injection was still impossible (the client
         // verifies the initiator's ML-DSA signature against the peer bundle),
         // but this spam/DoS need not be allowed.
         if (requesterId !== userId) {
           // [PASS-2 REG-2] Participant proof is scoped to the payload's
           // `conversationId`: a membership row, a receipt in that conversation,
           // or that device's session key. The old global peer filter was empty
           // for 1:1, so 1:1 session-key recovery was always silently refused.
           const requesterIsParticipant = await isConversationParticipant(
             ctx.prisma as unknown as ConversationParticipantDb,
             conversationId,
             requesterId
           ).catch(() => false);
           if (!requesterIsParticipant) {
             console.warn('[Security] session:fulfill_response denied — requester is not a conversation participant:', sanitizeForLog(userId));
             return;
           }
         }

         const emitPayload = { conversationId, sessionId, encryptedKey, type: 'SESSION_KEY', senderId: userId };
         await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId);
         break;
       }

       // [CLEANUP 2026-10-18] The missing-key request event (session:request_missing)
       // was REMOVED from the handler: no client sends it, and real key requests
       // go through session:request_key (which needs `targetId`, see above).

       case 'messages:distribute_keys': {
         // [T2 FINAL — REMOVED] The legacy group key distribution path is gone
         // (blueprint 26.5: deferred removal now executed — prod was reset, all
         // clients updated, pairwise GROUP_KEY is the only path). The handler
         // becomes a no-op that always refuses: an old client still sending this
         // event gets an explicit error ACK instead of silence.
         if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'distribute_keys removed — use pairwise GROUP_KEY delivery' });
         break;
       }        case 'group:request_key': {
         const { conversationId, targetSenderId, targetDeviceKey } = data as GroupKeyRequestPayload;
         if (!conversationId) return;
         if (!await ctx.checkRateLimit(userId, 'group_request_key', 60, 60)) return;

         // [BUGFIX 2026-10-02 — ROUTING VIA DEVICE KEY] A requester without group
         // metadata cannot resolve a pseudonym → targetSenderId = PSEUDONYM (not
         // a userId) → emitEventToUser to an unknown id → fulfillment NEVER
         // arrives (symptom: a new member could only decrypt the group creator's
         // messages, because the metadata wrapper used a raw userId while the
         // message wrapper used a pseudonym — 3-browser log, 2026-10-02).
         // senderDeviceKey = the sender device's identity key, ALREADY stored in
         // the Device table → the server maps it to a userId itself. The server
         // leaks nothing it did not already know.
         let fulfillerId = targetSenderId;
         if (targetDeviceKey) {
             try {
                 const dev = await ctx.prisma.device.findFirst({
                     where: { pqPublicKey: Buffer.from(targetDeviceKey, 'base64url') },
                     select: { userId: true }
                 });
                 if (dev?.userId) fulfillerId = dev.userId;
             } catch {
                 // fall back to targetSenderId as-is
             }
         }
         if (!fulfillerId) {
             // Opaque Mailbox requires targetSenderId to be provided by client
             return;
         }

         if (fulfillerId) {
             const me = await ctx.prisma.user.findUnique({ where: { id: userId }, include: { devices: { where: { id: deviceId } } } });
             const meDevice = me?.devices[0];

             if (meDevice?.pqPublicKey) {
                 await emitEventToUser(ctx, fulfillerId, 'group:fulfill_key_request', {
                     conversationId,
                     requesterId: userId,
                     requesterPqPublicKey: Buffer.from(meDevice.pqPublicKey).toString('base64url'),
                     requesterDeviceId: deviceId,
                     targetDeviceKey
                 });
             } else {
                 await emitEventToUser(ctx, userId, "group:key_request_failed", { conversationId, reason: "Missing PQ public key" });
             }
         }
         break;
       }

       case 'group:fulfilled_key': {
           const { requesterId, conversationId, encryptedKey, targetDeviceId, senderDeviceKey, senderSigningKeyV2, drHeader, senderPseudonym, adminToken, adminCapabilityToken } = data as KeyFulfillmentPayload & { senderPseudonym?: string; senderSigningKeyV2?: string; adminToken?: boolean; adminCapabilityToken?: string };
           if (!requesterId || !conversationId || !encryptedKey) return;
           if (!await ctx.checkRateLimit(userId, 'group_fulfilled_key', 60, 60)) return;

           // [AUDIT F-02] Before writing SYSTEM rows: the sender must be a member
           // of that group OR hold an admin capability token (the createGroup
           // case, where the creator has no membership row yet). See
           // `utils/groupRealtimeAuth.ts`.
           const groupWriteAuth = await authorizeGroupSystemWrite(
             ctx.prisma as unknown as GroupRealtimeAuthDb,
             { userId, conversationId, adminCapabilityToken }
           ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }));
           if (!groupWriteAuth.ok) {
             console.warn('[Security] group:fulfilled_key denied (', groupWriteAuth.reason, ') by', sanitizeForLog(userId));
             return;
           }

           // [T1] Fulfillment replay uses the original sender pseudonym (when the
           // client includes it) — the requester recognizes the sender through
           // the metadata map.
           // [docs/28 Tier 4] The only place `?? userId` is still used: this
           // IN-FLIGHT payload must carry an identity the recipient can resolve
           // to store group key state (`storeReceivedSessionKey` rejects an empty
           // senderId). The value is never persisted in the DB; clients always
           // send a pseudonym through ensureMyPseudonym, so this branch is only a
           // safety net for a malformed payload.
           const emitPayload: Record<string, unknown> = { conversationId, encryptedKey, type: 'GROUP_KEY', senderId: senderPseudonym ?? userId, senderDeviceKey };
           // [PQ v4 Phase 1.5] The sender's ML-DSA verification key MUST ride the
           // relay: without it the recipient stores receiver state without
           // `signingKeyV2`, and group messages with `sigV:2` fail with "Missing
           // sender signing key v2". The value is a public key (not a secret) and
           // the client still verifies it.
           if (typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2) emitPayload.senderSigningKeyV2 = senderSigningKeyV2;
           if (drHeader) emitPayload.drHeader = drHeader;
           // [26.9 RBAC] The admin capability token envelope is flagged explicitly
           // so the recipient does NOT process it as a GROUP_KEY chain key.
           if (adminToken) emitPayload.adminToken = true;

           // [OFFLINE-KEY PERSIST — FIX 2026-09-27] The key is also persisted as a
           // SYSTEM message (7d TTL, pattern = metadata:updated): a fulfillment
           // that arrives while the requester is OFFLINE must not be lost,
           // otherwise they are stuck in waiting_for_key until the sender is
           // online again. Offline catch-up recognizes content '"type":"GROUP_KEY"'
           // and unseals the envelope.
           // [docs/28 Tier 2 — B1] SYSTEM messages are also sequence participants
           // → they take a seq.
           // [R7 2026-10-15] reserve + create in ONE transaction, like the user
           // message path. Previously `reserveMessageSeq(...).catch(() => 0)` could
           // WRITE seq 0 — the sentinel for "legacy/unbackfilled row" per the
           // schema — so a SYSTEM message jumped to the start of the conversation
           // history, and a failure after the reservation left a permanent seq
           // hole. If the transaction fails, the SYSTEM row is not written; that
           // is more correct than writing it with a fake order.
           // [docs/28 Tier 2 — B3] coarse time + expiresAt derived from it.
           const groupKeyAt = messageTimeBucket();
           await ctx.prisma.$transaction(async (tx) => {
               const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId);
               await tx.message.create({
                 data: {
                   conversationId,
                   senderId: await senderIdForStorage({ isGroup: true, userId, senderPseudonym }),
                   type: 'SYSTEM',
                   seq,
                   createdAt: groupKeyAt,
                   // [docs/28 Tier 4] The target Device.id is stored SEALED; the
                   // server opens it again during relay/catch-up (openMessageForClient).
                   content: encodeMessageContent(await sealSystemContentDeviceKeys(JSON.stringify({ type: 'GROUP_KEY', key: encryptedKey, senderDeviceKey, ...(typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2 ? { senderSigningKeyV2 } : {}), targetDeviceKey: targetDeviceId, ...(typeof (data as { targetDeviceKey?: unknown }).targetDeviceKey === 'string' && (data as { targetDeviceKey?: string }).targetDeviceKey ? { targetIdentityKey: (data as { targetDeviceKey?: string }).targetDeviceKey } : {}), ...(adminToken ? { adminToken: true } : {}) })), 'SYSTEM'),
                   expiresAt: new Date(groupKeyAt.getTime() + 7 * 24 * 60 * 60 * 1000)
                 }
               });
           }).catch((e: unknown) => console.warn('[KeySync] Failed to persist group key envelope:', e));

           await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId);
           break;
         }

        case 'metadata:updated': {
           // [T2 FIX #10 2026-09-29] senderPseudonym from the client — without it
           // the SYSTEM METADATA_UPDATED row is persisted with the userId (leak
           // visible in the local DB audit on 2026-09-29). [docs/28 Tier 4] the
           // value is now sealed.
           const { conversationId, encryptedMetadata, targetRecipients, senderPseudonym, adminCapabilityToken } = data as { conversationId: string; encryptedMetadata: string; targetRecipients: string[]; senderPseudonym?: string; adminCapabilityToken?: string };
           if (!conversationId || !encryptedMetadata || !Array.isArray(targetRecipients)) return;
           if (!await ctx.checkRateLimit(userId, 'metadata_updated', 60, 60)) return;

           // [AUDIT F-02] A group member OR the holder of an admin capability
           // token; notification targets are filtered down to real members (not
           // arbitrary ids).
           const metadataAuth = await authorizeGroupSystemWrite(
             ctx.prisma as unknown as GroupRealtimeAuthDb,
             { userId, conversationId, adminCapabilityToken, targetRecipients }
           ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }));
           if (!metadataAuth.ok) {
             console.warn('[Security] metadata:updated denied (', metadataAuth.reason, ') by', sanitizeForLog(userId));
             return;
           }
           const allowedTargets = metadataAuth.allowedTargets;

           // [docs/28 Tier 4] drop `senderId` (the author's userId) from the
           // metadata v2 wrapper — readers do not use it, so a dump no longer
           // carries the group creator's identity (defense for old clients).
           const safeMetadata = sanitizeGroupMetadataBlob(encryptedMetadata);

           // Persist to DB for offline delivery (like messages:distribute_keys)
           // [docs/28 Tier 2 — B1] SYSTEM messages also take a seq.
           // [R7 2026-10-15] One transaction for reserve + create (see the long
           // note in the GROUP_KEY branch above): never store seq 0.
           // [docs/28 Tier 2 — B3] coarse time + expiresAt derived from it.
           // [docs/28 Tier 2 — B5] explicit ids are NO LONGER time-ordered
           // (`msg_sys_meta_<Date.now()>_…` leaked time) — use a random UUID.
           const metaAt = messageTimeBucket();
           await ctx.prisma.$transaction(async (tx) => {
               const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId);
               await tx.message.create({
                 data: {
                   id: `sys_meta_${crypto.randomUUID()}`,
                   conversationId,
                   senderId: await senderIdForStorage({ isGroup: true, userId, senderPseudonym }),
                   type: 'SYSTEM',
                   seq,
                   createdAt: metaAt,
                   content: encodeMessageContent(JSON.stringify({ type: 'METADATA_UPDATED', encryptedMetadata: safeMetadata }), 'SYSTEM'),
                   isViewOnce: false,
                   expiresAt: new Date(metaAt.getTime() + 7 * 24 * 60 * 60 * 1000)
                 }
               });
           });

           // One multicast frame for the whole roster, not one publish each.
           if (allowedTargets.length > 0) {
               await ctx.broadcastToUsers(allowedTargets, TransportOpCode.KEY_SYNC, {
                   event: 'conversation:updated',
                   data: { id: conversationId, encryptedMetadata: safeMetadata },
               });
           }
           break;
         }

        case 'auth:request_linking_qr': {
         if (!await ctx.checkRateLimit(userId, 'linking_qr', 5, 60)) return;
         const sodium = await getSodium();
         const linkingToken = sodium.to_hex(sodium.randombytes_buf(32));

         // Store in Redis: linkingToken -> { userId, deviceId } SEALED.
         // [docs/28 Tier 1.5 / D14] Redis = an artifact equivalent to a dump; the
         // token is random, but the value carries identity → store ciphertext
         // (openable at redeem time, unreadable from a dump).
         await ctx.redisClient.setEx(
           `linking_token:${linkingToken}`,
           300,
           await sealAtRest(JSON.stringify({ userId, deviceId }))
         );

         await emitEventToUser(ctx, userId, 'auth:linking_qr_ready', { linkingToken }, deviceId);
         break;
       }

        case 'message:unsend': {
          const { messageId, conversationId, targetRecipients, deleteSecret, r2Key } = data as { messageId: string, conversationId: string, targetRecipients?: string[], deleteSecret?: string, r2Key?: string };
          if (!messageId || !conversationId) return;
          // [FIX unsend without a row] A row that is already gone (sweeper/REST
          // first) must NOT become permission. Without a row there is no
          // deleteSecret to check, so anyone who still knows messageId +
          // conversationId (e.g. a former group member) could order every member
          // to mark that message deleted. Notification for that race belongs to
          // `DELETE /api/messages/:id`, which still holds the deleteSecret at the
          // same moment.
          const msg = await ctx.prisma.message.findUnique({ where: { id: messageId }, select: { conversationId: true, senderId: true, deleteSecret: true } });
          if (!msg) return;
          if (msg.conversationId !== conversationId) return;

          // Authorization: the message sender OR the holder of deleteSecret
          // (blind auth) may unsend. 1:1 messages are stored with senderId null
          // (Opaque Mailbox), so proof comes through deleteSecret.
          // [T1] Groups: senderId is now a pseudonym (not the auth userId) — the
          // isSender branch cannot be used for groups; deleteSecret-only
          // (decision 26.7.2).
          // [docs/28 Tier 4] compare against the value already OPENED (the old
          // fallback path stored a sealed userId).
          const openedSenderId = await openSenderId(msg.senderId);
          const isSender = openedSenderId !== null && openedSenderId === userId;
          const hasValidSecret = typeof deleteSecret === 'string' && !!msg.deleteSecret && credentialTokenMatches(msg.deleteSecret, deleteSecret);
          if (!isSender && !hasValidSecret) {
            console.warn('[Security] Unauthorized unsend attempt by', sanitizeForLog(userId), 'for message', sanitizeForLog(messageId));
            return;
          }
          // [T1] deletedBy on the notification = the pseudonym when present.
          // Without a pseudonym (1:1 sealed sender) the value is LEFT empty: it
          // used to fall back to the raw userId, exactly the identity the 1:1
          // schema deliberately does not store.
          const deletedBy = openedSenderId ?? undefined;

          // [AUDIT media purge] Delete the R2 blob through the ledger (server
          // ownership). The REST path `DELETE /api/messages/:id` already does this
          // for online clients; this handler covers an unsend queued offline.
          if (typeof r2Key === 'string' && r2Key.length > 0) {
            const owned = await ctx.prisma.uploadedObject.findFirst({
              where: { objectKey: r2Key, ownerTag: { in: await tagCandidates(userId) } },
              select: { id: true },
            }).catch(() => null);
            if (owned) {
              try {
                await deleteR2File(r2Key);
                // The ledger row is released only after the object is really gone;
                // if R2 fails, account purge can still find this blob.
                await ctx.prisma.uploadedObject.deleteMany({ where: { objectKey: r2Key } }).catch(() => {});
              } catch (e) {
                console.warn('[R2] unsend delete failed:', sanitizeForLog(String(e)));
              }
            }
          }

          // deleteMany: idempotent — REST may already have deleted the row.
          await ctx.prisma.message.deleteMany({ where: { id: messageId } });

         // Notify recipients about the unsend (Opaque Mailbox: explicit targetRecipients from client)
         const requested = Array.isArray(targetRecipients) && targetRecipients.length > 0
           ? targetRecipients
           : (openedSenderId ? [openedSenderId] : []);
         const participants = new Set(
           await filterConversationParticipants(
             ctx.prisma as unknown as ConversationParticipantDb,
             conversationId,
             requested,
           ).catch(() => [] as string[])
         );
         // One multicast frame for every recipient, not one Redis publish each.
         const notified = Array.from(new Set(
           requested.filter((targetId): targetId is string =>
             typeof targetId === 'string' && targetId !== userId && participants.has(targetId))
         ));
         if (notified.length > 0) {
           await ctx.broadcastToUsers(notified, TransportOpCode.KEY_SYNC, {
             event: 'message:deleted_remotely',
             data: { messageId, conversationId, deletedBy },
           });
         }
         break;
       }

       case 'push:subscribe': {
         // [AUDIT push SSRF] The body comes from the client: parse its shape,
         // rate-limit it, then reject endpoints outside the known push providers.
         const parsedSubscription = PushSubscribePayloadSchema.safeParse(data);
         if (!parsedSubscription.success) return;
         const { endpoint, keys } = parsedSubscription.data;
         if (!isAllowedPushEndpoint(endpoint)) return;
         if (!await ctx.checkRateLimit(userId, 'push_subscribe', 5, 60)) return;

         // [docs/28 Tier 1.5 / D10] An FCM/APNs endpoint = device identifier →
         // stored SEALED (deterministic) so uniqueness & upsert keep working, but
         // a dump does not carry the original endpoint.
         // [docs/43 §43.3.3] One ENC2 format with the active key: the endpoint is
         // deterministic, so lookup/upsert uses a single value (not a candidate
         // list from the rotation era).
         const endpointSealed = await sealAtRest(endpoint);
         const existingSubscription = await ctx.prisma.pushSubscription.findFirst({
           where: { endpointSealed },
           select: {
             id: true,
             deviceId: true,
             p256dh: true,
             auth: true,
             verifiedAt: true,
             device: { select: { userId: true } },
           },
         });
         if (existingSubscription) {
           // Never move an endpoint owned by another account to this device.
           if (existingSubscription.device?.userId !== userId) return;
           // [docs/44 G] Verification survives a repeat subscribe from the same
           // device with the same keys (the client re-sends its subscription on
           // every load). A new device or new keys must prove itself again:
           // keeping it would encrypt message payloads to an unproven key.
           const verifiedAt = existingSubscription.deviceId === deviceId
             && existingSubscription.p256dh === keys.p256dh
             && existingSubscription.auth === keys.auth
             ? existingSubscription.verifiedAt
             : null;
           await ctx.prisma.pushSubscription.update({
             where: { id: existingSubscription.id },
             data: { p256dh: keys.p256dh, auth: keys.auth, deviceId, verifiedAt },
           });
           if (verifiedAt) break;
         } else {
           // Per-device cap: drop the oldest subscription so a user who switches
           // browsers can still register without unbounded rows.
           const count = await ctx.prisma.pushSubscription.count({ where: { deviceId } });
           if (count >= PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE) {
             const oldest = await ctx.prisma.pushSubscription.findFirst({
               where: { deviceId },
               orderBy: { createdAt: 'asc' },
               select: { id: true },
             });
             if (oldest) {
               await ctx.prisma.pushSubscription.delete({ where: { id: oldest.id } }).catch(() => {});
             }
           }
           await ctx.prisma.pushSubscription.create({
             data: { endpointSealed, p256dh: keys.p256dh, auth: keys.auth, deviceId },
           });
         }

         // [docs/44 G] Prove the endpoint can receive: send the one-time
         // challenge and wait for `push:verify` over the authenticated socket.
         // No challenge (Redis down) or no VAPID keys leaves the row unverified,
         // so it never receives a message notification.
         const challenge = await createPushChallenge(
           ctx.redisClient as unknown as PushChallengeStore,
           { deviceId, endpointSealed },
         );
         if (challenge) {
           await sendPushVerificationChallenge(
             { endpointSealed, p256dh: keys.p256dh, auth: keys.auth },
             challenge,
           );
         }
         break;
       }

       case 'push:verify': {
         // [docs/44 G] The challenge is bound to the stored endpoint of THIS
         // device, compared in constant time and burned on the first match.
         const parsedVerify = PushVerifyPayloadSchema.safeParse(data);
         if (!parsedVerify.success) return;
         const { endpoint, challenge } = parsedVerify.data;
         if (!isAllowedPushEndpoint(endpoint)) return;
         if (!await ctx.checkRateLimit(userId, 'push_verify', 10, 60)) return;

         const endpointSealed = await sealAtRest(endpoint);
         const subscription = await ctx.prisma.pushSubscription.findFirst({
           where: { endpointSealed, deviceId },
           select: { id: true },
         });
         if (!subscription) return;

         const verified = await consumePushChallenge(
           ctx.redisClient as unknown as PushChallengeStore,
           { deviceId, endpointSealed, challenge },
         );
         if (!verified) return;

         await ctx.prisma.pushSubscription.update({
           where: { id: subscription.id },
           data: { verifiedAt: new Date() },
         });
         break;
       }

       case 'push:unsubscribe': {
         await ctx.prisma.pushSubscription.deleteMany({ where: { deviceId } });
         break;
       }

      // --- BURNER CHAT EVENTS ---
      //
      // [BURNER 2026-10-18] Three rules that were missing and made the session
      // feel "silently dead":
      //   1. A terminated room must NOT answer with silence — the client waits
      //      for an ACK, so without a reply the send button appears to do nothing
      //      until it times out. It is now always ACKed with reason
      //      `ROOM_TERMINATED`.
      //   2. `burner:join` returns the terminated status in the ACK, so a guest
      //      that just arrived knows the room was destroyed without waiting for a
      //      realtime event (which may already have passed).
      //   3. The sender is always re-`sAdd`ed to the room (self-heal). Membership
      //      is lost when the transport drops (`handleDisconnect` sweeps every
      //      `burner:room:*`) — without this, a destroy after one reconnect never
      //      reaches the guest.
      case 'burner:join': {
        // [AUDIT 2026-10-24] Burner events previously had no limit at all, even
        // though `burner:reply` fans out to EVERY room member.
        if (!await ctx.checkRateLimit(userId, 'burner_join', BURNER_EVENT_RATE_LIMIT.limit, BURNER_EVENT_RATE_LIMIT.windowSeconds)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' });
          return;
        }
        const { roomId } = data as { roomId?: string };
        if (!roomId) return;
        const terminated = (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) === 1;
        // [docs/28 Tier 1.5 / D14] member = SEALED userId (must be recoverable
        // for routing, but must not be readable from a Redis dump).
        // [AUDIT 2026-10-24] A per-user index is recorded so disconnect does not
        // have to scan the whole keyspace (`utils/roomMembership.ts`).
        if (!terminated) {
          await joinRoom(ctx.pubClient as unknown as RoomRedisClient, {
            kind: 'burner',
            roomId,
            sealedMember: await sealIdentity(userId),
            memberTag: identityTag(userId),
          });
        }
        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true, terminated });
        break;
      }
      case 'burner:send': {
        if (!await ctx.checkRateLimit(userId, 'burner_message', BURNER_EVENT_RATE_LIMIT.limit, BURNER_EVENT_RATE_LIMIT.windowSeconds)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' });
          return;
        }
        const { roomId, ciphertext } = data as { roomId: string, ciphertext: string };
        if (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_TERMINATED' });
          return;
        }

        // [AUDIT PASS 16] The destination is decided by the SERVER. The payload
        // used to carry `hostUserId` and `targetDeviceId` from the guest, so
        // anyone holding roomId could route ciphertext to any account — and a
        // self-made link could claim to be someone else's host. The host bundle is
        // only written by `POST /api/burner/rooms`, so a room without a bundle
        // (e.g. created by an old client) dies here instead of being forwarded to
        // an arbitrary recipient.
        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)));
        if (!host) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_UNKNOWN' });
          return;
        }

        // Self-heal membership (see the note above) so the next destroy broadcast
        // finds this guest.
        await joinRoom(ctx.pubClient as unknown as RoomRedisClient, {
          kind: 'burner',
          roomId,
          sealedMember: await sealIdentity(userId),
          memberTag: identityTag(userId),
        }).catch(() => {});

        // Only the host device recorded when the room was created. If that device
        // is down, the message is not rerouted to another device — the host can
        // open the same link there.
        await ctx.sendJsonToUser(host.userId, TransportOpCode.KEY_SYNC, { event: 'burner:receive', data: { roomId, ciphertext } }, false, host.deviceId);

        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true });
        break;
      }
      case 'burner:reply': {
        if (!await ctx.checkRateLimit(userId, 'burner_message', BURNER_EVENT_RATE_LIMIT.limit, BURNER_EVENT_RATE_LIMIT.windowSeconds)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' });
          return;
        }
        const { roomId, ciphertext } = data as { roomId: string, ciphertext: string };
        if (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_TERMINATED' });
          return;
        }
        const members = await openIdentityMembers(await ctx.pubClient.sMembers(`burner:room:${roomId}`));
        // One multicast frame instead of one Redis publish per member.
        const recipients = members.filter((memberId) => memberId !== userId);
        if (recipients.length > 0) {
           await ctx.broadcastToUsers(recipients, TransportOpCode.KEY_SYNC, { event: 'burner:receive', data: { roomId, ciphertext } });
        }
        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true, notified: members.length });
        break;
      }
      case 'burner:destroy': {
        const { roomId } = data as { roomId: string };
        if (!roomId) return;

        // [AUDIT PASS 16] Only the room's host (created through the API) may
        // destroy. `hostUserId` from the payload is NOT used: a guest also knows
        // it / could forge it. A missing/expired host row = fail-closed.
        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)));
        if (!host || host.userId !== userId) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'NOT_HOST' });
          return;
        }

        // Set BEFORE broadcasting: a guest who opens the page right after this
        // must see the terminated status, not a live room.
        await ctx.redisClient.set(`burner:terminated:${roomId}`, "1", { EX: BURNER_TERMINATED_TTL_SECONDS });
        const members = await openIdentityMembers(await ctx.pubClient.sMembers(`burner:room:${roomId}`));
        if (members.length > 0) {
           await ctx.broadcastToUsers(members, TransportOpCode.KEY_SYNC, { event: 'burner:terminated', data: { roomId } });
        }
        await ctx.pubClient.del(`burner:room:${roomId}`);
        // Room is done: the host row is no longer needed (the terminated status
        // is still kept for the REST gate).
        await ctx.redisClient.del(burnerHostKey(roomId)).catch(() => {});
        // ACK to the host: `notified` shows how many sessions were actually
        // reached. A 0 is not a destroy failure (the status is still stored for
        // the REST gate), but it helps diagnose a disconnected guest.
        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true, notified: members.length });
        break;
      }

       // [docs/44 A] Receipts are no longer realtime status events. The reader
       // seals one ReceiptBatch with the conversation key and sends it over
       // POST /api/messages/:conversationId/receipts; the server stores the
       // opaque batch and relays `receipt:batch` to the message sender.
       case 'message:deleted': {
         const { conversationId, id: messageId, targetRecipients } = data as { conversationId: string, id: string, targetRecipients?: string[] };
         if (!conversationId || !messageId) return;

       const message = await ctx.prisma.message.findUnique({ where: { id: messageId } });
       // [docs/28 Tier 4] open the sealed senderId before authorization.
       const openedSenderId = await openSenderId(message?.senderId);
       if (!message || openedSenderId !== userId) return;

         await ctx.prisma.message.delete({ where: { id: messageId } });

         // Notify recipients about the deletion (Opaque Mailbox: explicit targetRecipients from client)
         const recipients = Array.isArray(targetRecipients) && targetRecipients.length > 0
           ? targetRecipients
           : (openedSenderId ? [openedSenderId] : []);
         for (const targetId of recipients) {
           if (typeof targetId === 'string' && targetId !== userId) {
             await emitEventToUser(ctx, targetId, 'message:deleted', { conversationId, id: messageId });
           }
         }
         break;
       }

       default:
         console.warn(`[RedisBridge] Unhandled generic event: ${event}`);
     }
   } catch (e) {
     console.error(`[RedisBridge] Error in handleKeySync:`, e);
   }
}

// ===========================================================================
// WEBRTC_SIGNAL (0x03) / WEBRTC_ICE (0x04) — call relay
// ===========================================================================
//
// [PARITY 2026-10-18] This function used to live only in `redisBridge.ts` (the WT
// path), so the WSS fallback had NO call relay path at all: the gateway did not
// register the inbound event, and `OUTGOING_OPCODE_MAP` marked 0x03/0x04 as noop
// (outgoing signals were silently lost). Moved here so both relays use the same
// logic — one place, like the other handlers.
//
// [docs/30 §30.9 WS-E(2)] `to` is a **relay token**, not a userId. An unknown or
// malformed token → drop (fail-closed) and count it as a security block; the
// forwarded envelope carries the SENDER's token, so the relay path, logs and
// pub/sub never see a userId→userId pair.
export async function handleWebRtcRelay(
  ctx: RealtimeContext,
  fromUserId: string,
  fromDeviceId: string | null,
  payload: { to?: string; type?: string; payload?: string },
  opCode: TransportOpCode
): Promise<void> {
  const decision = await relayCallSignal(ctx.redisClient, {
    fromUserId,
    fromDeviceId: fromDeviceId ?? null,
    payload,
  }).catch(() => null);

  if (!decision) {
    incCounter(SECURITY_BLOCKS, { op: opcodeLabel(opCode), reason: 'call_token_unknown' });
    return;
  }

  await ctx.sendJsonToUser(
    decision.target.userId,
    opCode,
    decision.envelope,
    opCode === TransportOpCode.WEBRTC_ICE,
    decision.target.deviceId ?? undefined
  );
}
