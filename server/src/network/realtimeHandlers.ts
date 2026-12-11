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
// [docs/28 Tier 2 — B3] bucket waktu pesan (createdAt/expiresAt kasar).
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
// [AUDIT 2026-10-31 — F-02/F-11] Otorisasi tulis baris SYSTEM lewat realtime.
import { authorizeGroupSystemWrite, type GroupRealtimeAuthDb } from '../utils/groupRealtimeAuth.js';
// [AUDIT PASS 2 — REG-2/N-02] Bukti peserta di-scope PER percakapan (bukan
// union peer global, yang kosong untuk 1:1 dan untuk pembuat grup).
import {
  filterConversationParticipants,
  isConversationParticipant,
  type ConversationParticipantDb,
} from '../utils/conversationParticipants.js';
// [AUDIT media purge] Unsend juga memusnahkan blob R2, bukan hanya baris DB.
import { deleteR2File } from '../utils/r2.js';
// [docs/28 Tier 4] identitas pengirim at-rest: pseudonym klien dipakai apa
// adanya, selain itu userId disimpan TER-SEAL dan dibuka lagi di jalur baca.
import {
  openSenderId,
  sealSystemContentDeviceKeys,
  senderIdForStorage,
} from '../utils/senderIdentity.js';
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js';
// [docs/30 §30.9 WS-E(2)] Relay panggilan dialamatkan lewat token relay buram.
import { relayCallSignal } from '../utils/callRelayTokens.js';
// [docs/30 WS-G] Metrik event-only: label = opcode pendek, tidak pernah userId.
import { incCounter, SECURITY_BLOCKS } from '../utils/metrics.js';
// [AUDIT 2026-10-24] Batas khusus GUEST (identitas burner bisa dibuat berulang)
// dan index room per-user supaya pembersihan disconnect tidak memindai keyspace.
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

/** Label opcode yang aman untuk metrik (`0x3`) — nilai terbatas, tanpa identitas. */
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
             // [AUDIT session:request_key] `targetId` datang dari payload; tanpa
             // bukti peserta event permintaan kunci bisa dikirim ke id sembarang
             // (spam + membocorkan aktivitas ke orang yang tidak berhubungan).
             // Requester juga harus peserta percakapan yang disebut.
             const participantDb = ctx.prisma as unknown as ConversationParticipantDb;
             const [requesterIsParticipant, targetIsParticipant] = await Promise.all([
               isConversationParticipant(participantDb, conversationId, userId).catch(() => false),
               isConversationParticipant(participantDb, conversationId, targetId).catch(() => false),
             ]);
             if (!requesterIsParticipant || !targetIsParticipant) {
               console.warn('[Security] session:request_key ditolak — requester/target bukan peserta:', sanitizeForLog(userId));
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

         // [AUDIT F-11 sisa] FULFILLER juga harus peserta percakapan yang sama.
         // Sebelumnya hanya requester yang diperiksa, sehingga user yang tahu
         // `conversationId` + `requesterId` bisa mengirim amplop kunci ke
         // percakapan yang bukan miliknya. Klien memverifikasi turunan X3DH,
         // tetapi server tidak perlu meneruskan amplop dari non-peserta.
         const fulfillerIsParticipant = await isConversationParticipant(
           ctx.prisma as unknown as ConversationParticipantDb,
           conversationId,
           userId
         ).catch(() => false);
         if (!fulfillerIsParticipant) {
           console.warn('[Security] session:fulfill_response ditolak — fulfiller bukan peserta percakapan:', sanitizeForLog(userId));
           return;
         }

         // [AUDIT F-11] Hanya relay kunci ke PEER (orang yang benar-benar berbagi
         // percakapan dengan pengirim). Sebelumnya `requesterId` dari payload
         // diteruskan apa adanya: user mana pun bisa menyemprotkan
         // `session:new_key` ke id sembarang. Injeksi kunci tetap tidak mungkin
         // (klien memverifikasi tanda tangan ML-DSA inisiator terhadap bundle
         // peer), tetapi spam/DoS ini tidak perlu dibiarkan.
         if (requesterId !== userId) {
           // [PASS-2 REG-2] Bukti peserta di-scope ke `conversationId` payload:
           // baris keanggotaan, receipt di percakapan itu, atau session key
           // perangkatnya. Filter peer global sebelumnya kosong di 1:1, jadi
           // pemulihan kunci sesi 1:1 selalu ditolak dengan hening.
           const requesterIsParticipant = await isConversationParticipant(
             ctx.prisma as unknown as ConversationParticipantDb,
             conversationId,
             requesterId
           ).catch(() => false);
           if (!requesterIsParticipant) {
             console.warn('[Security] session:fulfill_response ditolak — requester bukan peserta percakapan:', sanitizeForLog(userId));
             return;
           }
         }

         const emitPayload = { conversationId, sessionId, encryptedKey, type: 'SESSION_KEY', senderId: userId };
         await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId);
         break;
       }

       // [CLEANUP 2026-10-18] Event permintaan-kunci-hilang (session:request_missing)
       // DIHAPUS dari handler: tidak ada klien yang mengirimnya, dan permintaan
       // kunci yang nyata lewat session:request_key (butuh `targetId`, lihat di atas).

       case 'messages:distribute_keys': {
         // [T2 FINAL — REMOVED] Jalur legacy distribusi kunci grup dihapus
         // (blueprint 26.5: deferred removal kini dieksekusi — prod di-reset,
         // semua klien ter-update, pairwise GROUP_KEY adalah satu-satunya jalur).
         // Handler menjadi no-op yang selalu menolak: klien lama yang masih
         // mengirim event ini mendapat ACK error eksplisit, bukan hening.
         if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'distribute_keys removed — use pairwise GROUP_KEY delivery' });
         break;
       }        case 'group:request_key': {
         const { conversationId, targetSenderId, targetDeviceKey } = data as GroupKeyRequestPayload;
         if (!conversationId) return;
         if (!await ctx.checkRateLimit(userId, 'group_request_key', 60, 60)) return;

         // [BUGFIX 2026-10-02 — ROUTING VIA DEVICE KEY] Peminta yang belum punya
         // metadata grup tidak bisa me-resolve pseudonym → targetSenderId =
         // PSEUDONYM (bukan userId) → emitEventToUser ke id tak dikenal →
         // fulfillment TIDAK PERNAH sampai (gejala: anggota baru hanya bisa
         // dekripsi pesan pembuat grup, karena wrapper metadata memakai userId
         // mentah sedangkan wrapper pesan memakai pseudonym — log 3-browser
         // 2026-10-02). senderDeviceKey = identity key device pengirim yang
         // SUDAH tersimpan di tabel Device → server map sendiri ke userId.
         // Server tidak membocorkan apa pun yang belum dia ketahui.
         let fulfillerId = targetSenderId;
         if (targetDeviceKey) {
             try {
                 const dev = await ctx.prisma.device.findFirst({
                     where: { pqPublicKey: Buffer.from(targetDeviceKey, 'base64url') },
                     select: { userId: true }
                 });
                 if (dev?.userId) fulfillerId = dev.userId;
             } catch {
                 // fallback ke targetSenderId apa adanya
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

           // [AUDIT F-02] Sebelum menulis baris SYSTEM: pengirim harus anggota
           // grup itu ATAU memegang admin capability token (kasus createGroup,
           // di mana pembuat belum punya baris keanggotaan). Lihat
           // `utils/groupRealtimeAuth.ts`.
           const groupWriteAuth = await authorizeGroupSystemWrite(
             ctx.prisma as unknown as GroupRealtimeAuthDb,
             { userId, conversationId, adminCapabilityToken }
           ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }));
           if (!groupWriteAuth.ok) {
             console.warn('[Security] group:fulfilled_key ditolak (', groupWriteAuth.reason, ') oleh', sanitizeForLog(userId));
             return;
           }

           // [T1] Fulfillment replay pakai pseudonym pengirim asli (bila klien
           // menyertakan) — requester mengenali sender via peta metadata.
           // [docs/28 Tier 4] Satu-satunya tempat `?? userId` masih dipakai:
           // payload IN-FLIGHT ini harus memuat identitas yang bisa di-resolve
           // penerima untuk menyimpan state kunci grup (`storeReceivedSessionKey`
           // menolak senderId kosong). Nilainya tidak pernah persist di DB; klien
           // selalu mengirim pseudonym lewat ensureMyPseudonym, jadi cabang ini
           // hanya jaring pengaman bila payload cacat.
           const emitPayload: Record<string, unknown> = { conversationId, encryptedKey, type: 'GROUP_KEY', senderId: senderPseudonym ?? userId, senderDeviceKey };
           // [PQ v4 Fase 1.5] Kunci verifikasi ML-DSA pengirim WAJIB ikut relay:
           // tanpa ini penerima menyimpan receiver state tanpa `signingKeyV2`,
           // lalu pesan grup `sigV:2` gagal "Missing sender signing key v2".
           // Nilainya kunci publik (bukan rahasia) dan tetap diverifikasi klien.
           if (typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2) emitPayload.senderSigningKeyV2 = senderSigningKeyV2;
           if (drHeader) emitPayload.drHeader = drHeader;
           // [26.9 RBAC] Amplop admin capability token ditandai eksplisit agar
           // penerima TIDAK memprosesnya sebagai chain key GROUP_KEY.
           if (adminToken) emitPayload.adminToken = true;

           // [OFFLINE-KEY PERSIST — FIX 2026-09-27] Kunci juga dipersist sebagai
           // SYSTEM message (TTL 7d, pola = metadata:updated): fulfillment yang
           // datang saat requester OFFLINE tidak boleh hilang, kalau tidak dia
           // terjebak waiting_for_key sampai pengirim online lagi. Offline catch-up
           // mengenali content '"type":"GROUP_KEY"' dan meng-unseal envelope-nya.
           // [docs/28 Tier 2 — B1] pesan SYSTEM juga partisipan urutan → ikut seq.
           // [R7 2026-10-15] reserve + create dalam SATU transaksi, sama seperti
           // jalur pesan pengguna. Sebelumnya `reserveMessageSeq(...).catch(() => 0)`
           // bisa MENULIS seq 0 — sentinel "baris legacy/belum di-backfill" menurut
           // schema — sehingga pesan SYSTEM melompat ke awal riwayat percakapan,
           // dan kegagalan setelah reservasi meninggalkan lubang seq permanen.
           // Kalau transaksinya gagal, baris SYSTEM-nya memang tidak tertulis;
           // itu lebih benar daripada menulisnya dengan urutan bohong.
           // [docs/28 Tier 2 — B3] waktu kasar + expiresAt diturunkan darinya.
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
                   // [docs/28 Tier 4] Device.id target disimpan TER-SEAL; server
                   // membukanya kembali saat relay/catch-up (openMessageForClient).
                   content: encodeMessageContent(await sealSystemContentDeviceKeys(JSON.stringify({ type: 'GROUP_KEY', key: encryptedKey, senderDeviceKey, ...(typeof senderSigningKeyV2 === 'string' && senderSigningKeyV2 ? { senderSigningKeyV2 } : {}), targetDeviceKey: targetDeviceId, ...(typeof (data as { targetDeviceKey?: unknown }).targetDeviceKey === 'string' && (data as { targetDeviceKey?: string }).targetDeviceKey ? { targetIdentityKey: (data as { targetDeviceKey?: string }).targetDeviceKey } : {}), ...(adminToken ? { adminToken: true } : {}) })), 'SYSTEM'),
                   expiresAt: new Date(groupKeyAt.getTime() + 7 * 24 * 60 * 60 * 1000)
                 }
               });
           }).catch((e: unknown) => console.warn('[KeySync] Failed to persist group key envelope:', e));

           await emitEventToUser(ctx, requesterId, 'session:new_key', emitPayload, targetDeviceId);
           break;
         }

        case 'metadata:updated': {
           // [T2 FIX #10 2026-09-29] senderPseudonym dari klien — tanpa ini baris
           // SYSTEM METADATA_UPDATED dipersist dengan userId (leak terlihat di
           // audit DB lokal 2026-09-29). [docs/28 Tier 4] nilainya kini ter-seal.
           const { conversationId, encryptedMetadata, targetRecipients, senderPseudonym, adminCapabilityToken } = data as { conversationId: string; encryptedMetadata: string; targetRecipients: string[]; senderPseudonym?: string; adminCapabilityToken?: string };
           if (!conversationId || !encryptedMetadata || !Array.isArray(targetRecipients)) return;
           if (!await ctx.checkRateLimit(userId, 'metadata_updated', 60, 60)) return;

           // [AUDIT F-02] Anggota grup ATAU pemegang admin capability token;
           // target notifikasi disaring ke anggota asli (bukan id sembarang).
           const metadataAuth = await authorizeGroupSystemWrite(
             ctx.prisma as unknown as GroupRealtimeAuthDb,
             { userId, conversationId, adminCapabilityToken, targetRecipients }
           ).catch(() => ({ ok: false as const, reason: 'unauthorized' as const }));
           if (!metadataAuth.ok) {
             console.warn('[Security] metadata:updated ditolak (', metadataAuth.reason, ') oleh', sanitizeForLog(userId));
             return;
           }
           const allowedTargets = metadataAuth.allowedTargets;

           // [docs/28 Tier 4] buang `senderId` (userId penulis) dari wrapper
           // metadata v2 — reader tidak memakainya, jadi dump tidak lagi
           // memuat identitas pembuat grup (pertahanan untuk klien lama).
           const safeMetadata = sanitizeGroupMetadataBlob(encryptedMetadata);

           // Persist to DB for offline delivery (like messages:distribute_keys)
           // [docs/28 Tier 2 — B1] pesan SYSTEM juga ikut urutan seq.
           // [R7 2026-10-15] Satu transaksi untuk reserve + create (lihat catatan
           // panjang di cabang GROUP_KEY di atas): jangan pernah menyimpan seq 0.
           // [docs/28 Tier 2 — B3] waktu kasar + expiresAt diturunkan darinya.
           // [docs/28 Tier 2 — B5] id eksplisit TIDAK lagi time-ordered
           // (`msg_sys_meta_<Date.now()>_…` membocorkan waktu) — pakai UUID acak.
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

           for (const targetId of allowedTargets) {
               await emitEventToUser(ctx, targetId, 'conversation:updated', { id: conversationId, encryptedMetadata: safeMetadata });
           }
           break;
         }

        case 'auth:request_linking_qr': {
         if (!await ctx.checkRateLimit(userId, 'linking_qr', 5, 60)) return;
         const sodium = await getSodium();
         const linkingToken = sodium.to_hex(sodium.randombytes_buf(32));

         // Simpan di Redis: linkingToken -> { userId, deviceId } TER-SEAL.
         // [docs/28 Tier 1.5 / D14] Redis = artefak setara dump; tokennya acak,
         // tetapi nilainya memuat identitas → simpan ciphertext (bisa dibuka
         // saat redeem, tak terbaca dari dump).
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
          // [FIX unsend tanpa baris] Baris yang sudah hilang (sweeper/REST lebih
          // dulu) TIDAK boleh menjadi izin. Tanpa baris tidak ada deleteSecret
          // yang bisa diperiksa, sehingga siapa pun yang masih tahu messageId +
          // conversationId (mis. mantan anggota grup) bisa memerintahkan semua
          // anggota menandai pesan itu terhapus. Notifikasi untuk kasus balapan
          // itu milik `DELETE /api/messages/:id`, yang masih memegang
          // deleteSecret pada saat yang sama.
          const msg = await ctx.prisma.message.findUnique({ where: { id: messageId }, select: { conversationId: true, senderId: true, deleteSecret: true } });
          if (!msg) return;
          if (msg.conversationId !== conversationId) return;

          // Authorization: pengirim pesan ATAU pemegang deleteSecret (blind auth) yang boleh unsend.
          // Pesan 1:1 disimpan dengan senderId null (Opaque Mailbox), jadi proof via deleteSecret.
          // [T1] Grup: senderId sekarang pseudonym (bukan userId auth) — cabang
          // isSender tidak bisa dipakai untuk grup; deleteSecret-only (keputusan 26.7.2).
          // [docs/28 Tier 4] bandingkan dengan nilai yang sudah DIBUKA (jalur
          // fallback lama menyimpan userId ter-seal).
          const openedSenderId = await openSenderId(msg.senderId);
          const isSender = openedSenderId !== null && openedSenderId === userId;
          const hasValidSecret = typeof deleteSecret === 'string' && !!msg.deleteSecret && credentialTokenMatches(msg.deleteSecret, deleteSecret);
          if (!isSender && !hasValidSecret) {
            console.warn('[Security] Unauthorized unsend attempt by', sanitizeForLog(userId), 'for message', sanitizeForLog(messageId));
            return;
          }
          // [T1] deletedBy pada notifikasi = pseudonym bila ada. Tanpa pseudonym
          // (1:1 sealed sender) nilainya DIBIARKAN kosong: dulu jatuh ke userId
          // asli, tepat identitas yang sengaja tidak disimpan skema 1:1.
          const deletedBy = openedSenderId ?? undefined;

          // [AUDIT media purge] Hapus blob R2 lewat ledger (kepemilikan server).
          // Jalur REST `DELETE /api/messages/:id` sudah melakukan ini untuk
          // klien online; handler ini menutup unsend yang diantrekan offline.
          if (typeof r2Key === 'string' && r2Key.length > 0) {
            const owned = await ctx.prisma.uploadedObject.findFirst({
              where: { objectKey: r2Key, ownerTag: { in: await tagCandidates(userId) } },
              select: { id: true },
            }).catch(() => null);
            if (owned) {
              try {
                await deleteR2File(r2Key);
                // Baris ledger hanya dilepas setelah objek benar-benar hilang;
                // kalau R2 gagal, purge akun masih bisa menemukan blob ini.
                await ctx.prisma.uploadedObject.deleteMany({ where: { objectKey: r2Key } }).catch(() => {});
              } catch (e) {
                console.warn('[R2] unsend delete failed:', sanitizeForLog(String(e)));
              }
            }
          }

          // deleteMany: idempoten — REST bisa sudah lebih dulu menghapus baris.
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
         for (const targetId of requested) {
           if (typeof targetId === 'string' && targetId !== userId && participants.has(targetId)) {
             await emitEventToUser(ctx, targetId, 'message:deleted_remotely', { messageId, conversationId, deletedBy });
           }
         }
         break;
       }

       case 'push:subscribe': {
         // [AUDIT push SSRF] Body berasal dari klien: parse bentuknya, batasi
         // frekuensinya, lalu tolak endpoint di luar provider push yang dikenal.
         const parsedSubscription = PushSubscribePayloadSchema.safeParse(data);
         if (!parsedSubscription.success) return;
         const { endpoint, keys } = parsedSubscription.data;
         if (!isAllowedPushEndpoint(endpoint)) return;
         if (!await ctx.checkRateLimit(userId, 'push_subscribe', 5, 60)) return;

         // [docs/28 Tier 1.5 / D10] endpoint FCM/APNs = identifier perangkat →
         // disimpan TER-SEAL (deterministik) supaya uniqueness & upsert tetap
         // bekerja, tetapi dump tidak memuat endpoint aslinya.
         // [docs/43 §43.3.3] Satu format ENC2 dengan kunci aktif: endpoint
         // deterministik, jadi lookup/upsert memakai satu nilai (bukan daftar
         // kandidat era rotasi).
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
      // [BURNER 2026-10-18] Tiga aturan yang sebelumnya hilang dan membuat
      // sesi terasa "mati diam-diam":
      //   1. Room yang sudah terminated TIDAK boleh menjawab dengan hening —
      //      klien menunggu ACK, jadi tanpa balasan tombol kirim tampak tidak
      //      melakukan apa pun sampai timeout. Sekarang selalu di-ACK dengan
      //      alasan `ROOM_TERMINATED`.
      //   2. `burner:join` mengembalikan status terminated lewat ACK, sehingga
      //      guest yang baru masuk tahu room sudah dihancurkan tanpa perlu
      //      menunggu event realtime (yang bisa saja sudah lewat).
      //   3. Pengirim selalu di-`sAdd` ulang ke room (self-heal). Membership
      //      hilang saat transport putus (`handleDisconnect` menyapu semua
      //      `burner:room:*`) — tanpa ini, destroy setelah satu reconnect tidak
      //      pernah sampai ke guest.
      case 'burner:join': {
        // [AUDIT 2026-10-24] Event burner dulu tanpa batas sama sekali, padahal
        // `burner:reply` mem-fan-out ke SEMUA anggota room.
        if (!await ctx.checkRateLimit(userId, 'burner_join', BURNER_EVENT_RATE_LIMIT.limit, BURNER_EVENT_RATE_LIMIT.windowSeconds)) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'RATE_LIMITED' });
          return;
        }
        const { roomId } = data as { roomId?: string };
        if (!roomId) return;
        const terminated = (await ctx.redisClient.exists(`burner:terminated:${roomId}`)) === 1;
        // [docs/28 Tier 1.5 / D14] member = userId TER-SEAL (harus bisa dipulihkan
        // untuk routing, tapi tidak boleh terbaca dari dump Redis).
        // [AUDIT 2026-10-24] Index per-user dicatat agar disconnect tidak perlu
        // memindai seluruh keyspace (`utils/roomMembership.ts`).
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

        // [AUDIT PASS 16] Tujuan ditentukan SERVER. Dulu payload memuat
        // `hostUserId` dan `targetDeviceId` yang dikirim guest, jadi siapa pun
        // yang memegang roomId bisa mengarahkan ciphertext ke akun mana pun —
        // dan link buatan sendiri bisa mengaku host orang lain. Bundle host
        // hanya ditulis `POST /api/burner/rooms`, jadi room tanpa bundle
        // (mis. dibuat klien lama) mati di sini, bukan diteruskan ke sembarang
        // penerima.
        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)));
        if (!host) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'ROOM_UNKNOWN' });
          return;
        }

        // Self-heal membership (lihat catatan di atas) supaya broadcast destroy
        // berikutnya menemukan guest ini.
        await joinRoom(ctx.pubClient as unknown as RoomRedisClient, {
          kind: 'burner',
          roomId,
          sealedMember: await sealIdentity(userId),
          memberTag: identityTag(userId),
        }).catch(() => {});

        // Hanya perangkat host yang tercatat saat room dibuat. Bila perangkat
        // itu sedang mati, pesan tidak dialihkan ke perangkat lain — host bisa
        // membuka link yang sama di sana.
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
        for (const memberId of members) {
           if (memberId !== userId) await ctx.sendJsonToUser(memberId, TransportOpCode.KEY_SYNC, { event: 'burner:receive', data: { roomId, ciphertext } });
        }
        if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: true, notified: members.length });
        break;
      }
      case 'burner:destroy': {
        const { roomId } = data as { roomId: string };
        if (!roomId) return;

        // [AUDIT PASS 16] Hanya host pemilik room (dibuat lewat API) yang boleh
        // destroy. `hostUserId` dari payload TIDAK dipakai: guest juga tahu /
        // bisa memalsukannya. Baris host hilang/kedaluwarsa = fail-closed.
        const host = await decodeBurnerHost(await ctx.redisClient.get(burnerHostKey(roomId)));
        if (!host || host.userId !== userId) {
          if (msgId) await sendAck(ctx, userId, deviceId, msgId, { ok: false, error: 'NOT_HOST' });
          return;
        }

        // Set SEBELUM menyiarkan: guest yang membuka halaman tepat setelah ini
        // harus melihat status terminated, bukan room hidup.
        await ctx.redisClient.set(`burner:terminated:${roomId}`, "1", { EX: BURNER_TERMINATED_TTL_SECONDS });
        const members = await openIdentityMembers(await ctx.pubClient.sMembers(`burner:room:${roomId}`));
        for (const memberId of members) {
           await ctx.sendJsonToUser(memberId, TransportOpCode.KEY_SYNC, { event: 'burner:terminated', data: { roomId } });
        }
        await ctx.pubClient.del(`burner:room:${roomId}`);
        // Room selesai: baris host tidak diperlukan lagi (status terminated
        // tetap disimpan untuk gerbang REST).
        await ctx.redisClient.del(burnerHostKey(roomId)).catch(() => {});
        // ACK ke host: `notified` memperlihatkan berapa sesi yang benar-benar
        // dijangkau. Angka 0 bukan kegagalan destroy (status tetap tersimpan
        // untuk gerbang REST), tapi berguna saat mendiagnosis guest yang putus.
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
       // [docs/28 Tier 4] buka senderId ter-seal sebelum otorisasi.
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
// WEBRTC_SIGNAL (0x03) / WEBRTC_ICE (0x04) — relay panggilan
// ===========================================================================
//
// [PARITY 2026-10-18] Fungsi ini dulu hanya hidup di `redisBridge.ts` (jalur WT),
// sehingga fallback WSS TIDAK punya jalur relay panggilan sama sekali: gateway
// tidak mendaftarkan event masuk, dan `OUTGOING_OPCODE_MAP` menandai 0x03/0x04
// sebagai noop (sinyal keluar hilang diam-diam). Dipindahkan ke sini supaya kedua
// relay memakai logika yang sama — satu tempat, seperti handler lain.
//
// [docs/30 §30.9 WS-E(2)] `to` adalah **token relay**, bukan userId. Token tak
// dikenal / bentuknya salah → drop (fail-closed) dan dihitung sebagai blokir
// keamanan; envelope yang diteruskan memuat token PENGIRIM, jadi jalur relay,
// log, dan pub/sub tidak pernah melihat pasangan userId→userId.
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
