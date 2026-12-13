// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
// [docs/44 §44.16] Token auth: no account is resolved on send/fetch/receipts.
import {
  assertConversationMatches,
  authenticateConversationHttpRequest,
  type ConversationTokenDb,
} from '../utils/conversationAuth.js'
import { emitEventToUser, sendJsonToUser } from '../network/redisBridge.js';
import { TransportOpCode, MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared';
import { toRawServerMessage, resolveRepliedToId } from '../utils/mappers.js'
import { encodeMessageContent } from '../utils/messageContent.js'
import { ApiError } from '../utils/errors.js'
import { deleteR2File } from '../utils/r2.js'
import { z } from 'zod'
import { zodValidate } from '../utils/validate.js'
import { sanitizeForLog } from '../utils/logger.js'
import { conversationScopedTag, credentialTokenMatches, hashCredentialToken, sealAtRest } from '../utils/atRestSecrets.js'
// [C9] Key idempotensi di Redis tidak boleh memuat userId mentah.
import { identityTag } from '../utils/redisIdentity.js'
// [docs/28 Tier 4] identitas at-rest: senderId/sessionId/device-key ter-seal.
import { openMessageForClient, senderIdForStorage } from '../utils/senderIdentity.js'
// [AUDIT F-08] key objek R2 valid & kepemilikan dibuktikan token HMAC (T2).
import { verifyObjectKeyToken } from '../utils/uploadLimits.js'
import { env } from '../config.js'
import {
  filterConversationMembers,
  upsertMemberships,
  type ConversationMembershipLookup,
  type MembershipBatchPrisma,
} from '../utils/routingIdentity.js'
// [docs/28 Tier 2 — B1] seq atomik per-conversation + parser kursor.
import { reserveMessageSeq, parseMessageCursor, type SeqPrismaClient } from '../utils/messageSequence.js'
// [docs/28 Tier 2 — B3] bucket waktu pesan (createdAt/expiresAt kasar).
import { messageTimeBucket } from '../utils/temporalBucket.js'
import { applyGroupReleaseJitter } from '../utils/releaseJitter.js'
// [docs/44 C] View-once recipient/open state lives in Redis; Postgres keeps
// only the `isViewOnce` flag on the message row.
import {
  isAddressedViewOnceRecipient,
  markViewOnceOpened,
  openedViewOnceIds,
  recordViewOnceRecipients,
} from '../utils/viewOnceState.js'
// [docs/44 M] Ack-cursor deletion: ciphertext every member already holds is
// erased; the row and its `seq` stay.
import {
  ackPayloads,
  prismaPayloadAckDb,
  type PayloadAckRedisClient,
} from '../utils/payloadAck.js'
// [AUDIT P18-03] Reading messages requires server-side participant proof (UHC/receipt/SessionKey).
import {
  filterConversationParticipants,
  type ConversationParticipantDb,
} from '../utils/conversationParticipants.js'
// [docs/44 A] Encrypted receipt batches replace per-recipient status rows.
import {
  isReceiptCiphertext,
  MAX_RECEIPTS_PAGE,
  receiptExpiry,
} from '../utils/receiptBatches.js'
// [AUDIT message authz] Per-account bucket for the REST path (realtime parity).
import {
  checkRestChatRateLimit,
  consumeRestChatRateLimit,
  REST_RECEIPT_RATE_LIMIT,
} from '../utils/chatRateLimit.js'
// [Fix B] Blocked contacts: the sender's own block list is unknown to the token
// row, so the account is resolved only for the checks that need it.
import {
  blockedPairExists,
  resolveMembershipAccount,
  type BlockedUserDb,
  type MembershipAccountLookup,
} from '../utils/blocking.js'
// [docs/44 §44.23 N4] Accept-before-deliver for a 1:1 first contact.
import { messageRequestState, type MessageRequestDb } from '../utils/messageRequests.js'
// [docs/44 §44.23 N1/N4] Block and request state in one pass over the targets.
import { filterDeliveryRecipients, type DeliveryFilterDb } from '../utils/deliveryRecipients.js'
import { incCounter, VIEW_ONCE_FINALIZE } from '../utils/metrics.js'
import { redisClient } from '../lib/redis.js'
import { sendPushNotifications } from '../utils/sendPushNotification.js'

const router: Router = Router()


// ==========================================
// 1. GET PENDING MESSAGES (Offline Catch-up)
//
// Cursor pagination (keyset, by createdAt): a client more than PAGE_SIZE behind
// repeats the request with ?before=<createdAt of the oldest message it holds>
// until hasMore=false. Without it, messages older than the 250 window were never
// fetched by a client that had been offline for long in an active group.
// Backward compatible: without ?before the response and shape match the old one
// (only the hasMore/nextCursor fields are added to the response object).
// ==========================================
/**
 * [audit] History read budget per membership: 60 pages a minute is far above a
 * human scrolling and far below what a loop needs.
 */
const REST_HISTORY_RATE_LIMIT = { limit: 60, windowSeconds: 60 } as const;
const CATCH_UP_PAGE_SIZE = 250;
const CATCH_UP_MAX_CURSOR_AGE_MS = 14 * 24 * 60 * 60 * 1000;

router.get('/:conversationId', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    // [docs/44 H] The token is the whole authorization: a valid membership row
    // for THIS conversation. No JWT, no account lookup, no canReadConversation.
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
    assertConversationMatches(reader, conversationId)

    // [docs/44 §44.23 N4] Until the recipient accepts, history returns nothing
    // but the state: a held message must not be readable through this route.
    // The account is resolved only for this check (the token stays the whole
    // authorization); a group or the creator has no row and is never gated.
    const readerUserId = await resolveMembershipAccount(
      prisma as unknown as MembershipAccountLookup,
      reader.membershipId,
    ).catch(() => null)
    const requestState = readerUserId
      ? await messageRequestState(
          prisma as unknown as MessageRequestDb,
          conversationId,
          readerUserId,
        )
      : null
    if (requestState === 'PENDING' || requestState === 'DECLINED') {
      return res.json({ items: [], hasMore: false, nextCursor: null, messageRequest: requestState })
    }

    // [audit] History has the same per-membership bucket as the other REST
    // chat reads: reading the whole retention window is a download, and one
    // token must not be able to loop it without a ceiling.
    if (!await consumeRestChatRateLimit(
      redisClient,
      `${reader.tokenHash}:${reader.tokenEpoch}`,
      REST_HISTORY_RATE_LIMIT.limit,
      REST_HISTORY_RATE_LIMIT.windowSeconds,
      'history',
    )) {
      return res.status(429).json({ error: 'RATE_LIMITED: too many history requests' });
    }

    const now = new Date();
    const fourteenDaysAgo = new Date(now.getTime() - CATCH_UP_MAX_CURSOR_AGE_MS);

    // [docs/28 Tier 2 — B1] Kursor = `seq` numerik.
    const cursor = parseMessageCursor(req.query.before);
    const beforeSeq = cursor.kind === 'seq' ? cursor.seq : null;
    // Page size: digits only, then clamped to the page maximum. Same strict
    // parsing as the cursor, so `limit=1e9` or `limit=250abc` never reaches the
    // query builder.
    const limitRaw = typeof req.query.limit === 'string' && /^\d+$/.test(req.query.limit)
      ? Number(req.query.limit)
      : NaN;
    const take = Number.isSafeInteger(limitRaw) && limitRaw > 0
      ? Math.min(limitRaw, CATCH_UP_PAGE_SIZE)
      : CATCH_UP_PAGE_SIZE;

    // Window retensi (createdAt) tetap membatasi umur; kursor seq menambah
    // filter `seq < beforeSeq`.
    const retentionWindow = { gt: fourteenDaysAgo };
    const seqWindow = beforeSeq !== null ? { lt: beforeSeq } : undefined;

    const messageWhere = {
      conversationId,
      // [docs/44 M] A payload erased after every member acknowledged it is not
      // returned; the row (and its `seq`) still exists for ordering.
      content: { not: null },
      createdAt: retentionWindow,
      ...(seqWindow ? { seq: seqWindow } : {}),
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } }
      ]
    };

    // Fetch the pending message page plus one extra row as the hasMore marker
    // (no extra count() — cheaper query on a 1-core VPS).
    const messages = await prisma.message.findMany({
      where: messageWhere,
      take: take + 1,
      // [docs/28 Tier 2 — B1] urutan = seq (unik per conversation).
      orderBy: [{ seq: 'desc' }],
      // [C4] Receipts live in their own opaque batches and never enter
      // `RawServerMessage`, so history has no per-recipient join.
    })

    const hasMore = messages.length > take;
    const page = hasMore ? messages.slice(0, take) : messages;

    // FETCH EVERY SYSTEM MESSAGE FOR THIS CONVERSATION (control messages must
    // appear on every page — group key decryption must not be left behind).
    const systemMessagesDesc = await prisma.message.findMany({
      where: {
        conversationId,
        type: 'SYSTEM',
        // [docs/44 M] Erased control messages are skipped like any other row.
        content: { not: null },
        createdAt: retentionWindow,
        ...(seqWindow ? { seq: seqWindow } : {}),
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: now } }
        ]
      },
      orderBy: [{ seq: 'desc' }],
      take: 50,
      // [C4] SYSTEM messages never carry receipt data.
    })

    // FETCH THE FIRST SYSTEM MESSAGE — only when the 50-message window above may be
    // cut off. A group with fewer than 50 system messages already includes the
    // earliest in `systemMessagesDesc`, so this third query rarely runs.
    const firstSystemMessage = systemMessagesDesc.length >= 50
      ? await prisma.message.findFirst({
          where: {
            conversationId,
            type: 'SYSTEM',
            // A system row with no body is invisible to every client, so it
            // must not be the anchor for "show the container before its first
            // message" (audit F5).
            content: { not: null },
            createdAt: retentionWindow,
            ...(seqWindow ? { seq: seqWindow } : {}),
            OR: [
              { expiresAt: null },
              { expiresAt: { gt: now } }
            ]
          },
          orderBy: [{ seq: 'asc' }, { createdAt: 'asc' }],
        })
      : null

    // Merge normal and system messages (without duplicates)
    const allMessagesMap = new Map();
    [...page, ...systemMessagesDesc].forEach(msg => allMessagesMap.set(msg.id, msg));
    if (firstSystemMessage) allMessagesMap.set(firstSystemMessage.id, firstSystemMessage);
    
    // [docs/28 Tier 2 — B1] urut utama seq desc (seq unik per conversation).
    const mergedMessages = Array.from(allMessagesMap.values()).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));

    // FIX 1: inject null for repliedToId so TS does not error
    // [docs/28 Tier 2 — 2.2] the repliedToId column is SEALED → open per message
    // before sending (the mapper deliberately blanks it so no sealed value leaks).
    // [AUDIT PASS 2 residual — group view-once] A view-once message the caller
    // already opened must not be sent again. The row used to be deleted by the
    // first recipient, so the other members lost the message; the row now
    // survives (see `POST /:conversationId/view-once-opened`) and its content is
    // blanked ONLY for readers that already opened it. The reader tag is a
    // per-conversation HMAC, so the server stores no userId in this table.
    const viewOnceIds = mergedMessages
      .filter((msg) => msg.isViewOnce === true)
      .map((msg) => msg.id);
    // [docs/44 C] Opened state is read from Redis (per-conversation HMAC tag) for
    // this viewer only. A Redis failure hides nothing: the content is just not
    // blanked until the client applies its own local `isViewed`.
    const openedViewOnce = await openedViewOnceIds(redisClient, {
      conversationId,
      readerTag: reader.readerTag,
      messageIds: viewOnceIds,
    }).catch(() => new Set<string>());

    const safeMessages = await Promise.all(mergedMessages.map(async (msg) => {
      // [docs/28 Tier 4] open the sealed senderId/sessionId/device key before relaying.
      const opened = await openMessageForClient(msg);
      const mapped = toRawServerMessage(opened);
      const realReply = await resolveRepliedToId(msg.repliedToId);
      if (realReply) mapped.repliedToId = realReply;
      if (openedViewOnce.has(msg.id)) {
        mapped.content = null;
        // `isViewed` is not part of the shared `RawServerMessage` contract, so it
        // is attached as an extra field; clients treat `content: null` as the
        // primary signal that the payload is no longer available.
        (mapped as unknown as { isViewed?: boolean }).isViewed = true;
      }
      return mapped;
    }));
    
    // Reverse biar di frontend urutannya bener (Oldest -> Newest)
    const items = safeMessages.reverse();

    // The next cursor = the oldest USER message on this page (not system, which is
    // included in full on every page so it never has a gap).
    // [docs/28 Tier 2 — B1] Kursor = seq.
    const oldestUserMessage = page.length > 0 ? page[page.length - 1] : null;
    // [AUDIT F-07] `seq` 0 is a VALID value for a legacy row — using
    // truthiness membuat backfill berhenti prematur (`nextCursor` null padahal
    // `hasMore`). Periksa tipenya, bukan "truthy".
    const nextCursor = hasMore && oldestUserMessage && typeof oldestUserMessage.seq === 'number'
      ? String(oldestUserMessage.seq)
      : null;

    res.json({ items, hasMore, nextCursor })
  } catch (error) {
    next(error)
  }
})

// ==========================================
// 2. POST MESSAGE (Opaque Mailbox Store-and-Forward)
// ==========================================
// [C9] REST idempotency for failover retries. The client sends a random
// `idempotencyKey` and REPEATS the same value on retry; the key is stored as a
// hash (never raw) and binds exactly one conversation. The realtime path has
// its own dedupe (deviceId+tempId) in `realtimeHandlers.ts`.
const REST_SEND_DEDUPE_TTL_SECONDS = 24 * 60 * 60
// The `pending` slot may only hold a retry while the original request can still
// be alive. A 24 h TTL would make an API that died after reserving reject a
// replacement retry for a day — exactly the failover case C9 closes.
const REST_SEND_DEDUPE_PENDING_TTL_SECONDS = 60

function restSendDedupeKey (conversationId: string, senderId: string, key: string): string {
  return `nyx:rest_send:${conversationId}:${identityTag(senderId)}:${hashCredentialToken(key)}`
}

/**
 * Claim the dedupe slot. `SET NX` returns null when the key ALREADY EXISTS,
 * not only when Redis failed — the two must not be conflated, or every retry
 * would read as a Redis failure and create a second message.
 */
async function claimRestSendSlot (key: string): Promise<'reserved' | 'exists' | 'unavailable'> {
  try {
    const result = await redisClient.set(key, 'pending', {
      NX: true,
      EX: REST_SEND_DEDUPE_PENDING_TTL_SECONDS,
    })
    return result === 'OK' ? 'reserved' : 'exists'
  } catch {
    return 'unavailable'
  }
}

router.post('/', zodValidate({
  body: z.object({
    conversationId: z.string().min(1),
    content: z.string().max(20000).optional().nullable(),
    sessionId: z.string().optional().nullable(),
    tempId: z.union([z.string(), z.number()]).optional(),
    // [AUDIT TTL] 14 days at most — the store-and-forward default.
    // Extreme/NaN values are rejected here (400), not turned into Invalid Date/500.
    expiresIn: z.number().int().positive().max(MAX_MESSAGE_TTL_SECONDS).optional().nullable(),
    isViewOnce: z.boolean().optional(),
    // [AUDIT F-03] The blind-delete token MUST ride the REST path too so a
    // message sent here can still be unsent/deleted (parity with the WT path,
    // where `realtimeHandlers.ts` stores its hash).
    deleteSecret: z.string().min(32).max(128).optional(),
    // [AUDIT F-03] Field parity with the WT path: the reply edge (stored
    // sealed) and the group sender pseudonym (opaque, no userId).
    repliedToId: z.string().min(1).max(128).optional(),
    senderPseudonym: z.string().min(1).max(128).optional(),
    // Same cap and ID shape as the WebTransport path: prevents relay
    // amplification and junk strings from reaching the query.
    targetRecipients: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(500).optional(),
    // [T3b] Delivery tokens (dual-write on invite relay) — REST fallback path.
    // [T3b] Key = userId, value = token (Zod 4: the first z.record argument is the KEY schema).
    targetDeliveryTokens: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional(),
    // [docs/44 H] Push stays end-to-end encrypted: the client seals one payload
    // per recipient device, the server only routes it to that device's row.
    pushPayloads: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().max(8192)).optional(),
    // [C9] Optional: a retry with the same key returns the message that is
    // ALREADY stored, not a duplicate. 128 bits is enough to avoid a random collision.
    idempotencyKey: z.string().min(16).max(128).optional()
  }).refine(data => data.content, { message: "Message must contain content" })
}), async (req, res, next) => {
  // [C9] Declared outside `try` so a failure after reservation can release the
  // dedupe slot (the next retry is not stuck for 24 h).
  let dedupeKey: string | null = null
  let dedupeReserved = false
  try {
    // [docs/44 H] Token-only submit: the request proves membership, never an
    // account. The body carries the conversation, so the route checks it against
    // the token after the signature has already covered the exact body bytes.
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
    const { conversationId, content, sessionId, tempId, expiresIn, isViewOnce, deleteSecret, repliedToId, senderPseudonym, pushPayloads } = req.body
    assertConversationMatches(reader, conversationId)

    // [docs/44 §44.16.2 rule 5] Rate-limit bucket is tokenHash + epoch, not an
    // account. A rotated token starts a fresh bucket; a kicked token has none.
    const rateVerdict = await checkRestChatRateLimit(redisClient, `${reader.tokenHash}:${reader.tokenEpoch}`)
    if (rateVerdict === 'limited') {
      return res.status(429).json({ error: 'CHAT_RATE_LIMIT' })
    }
    // [Fix B1/B3] The account behind the token row, resolved once and reused by
    // the block drop and the fail-closed limiter. Null when the row carries no
    // usable identity, which never grants an unverified account a pass.
    const senderUserId = await resolveMembershipAccount(
      prisma as unknown as MembershipAccountLookup,
      reader.membershipId,
    ).catch(() => null)
    if (rateVerdict === 'unavailable') {
      // [Fix B3] Redis down is not a licence to flood: verified accounts keep the
      // historical availability-first behaviour, unverified ones fail closed.
      const verified = senderUserId
        ? await prisma.user.findUnique({ where: { id: senderUserId }, select: { isVerified: true } })
          .then((account) => account?.isVerified === true)
          .catch(() => false)
        : false
      if (!verified) {
        return res.status(503).set('Retry-After', '5').json({ error: 'CHAT_RATE_LIMIT_UNAVAILABLE' })
      }
    }

    // [C9] Reserve slot dedupe before touching the DB. Redis failure = fail-open
    // (same as realtime); key is scoped to this membership, never an account.
    dedupeKey = typeof req.body.idempotencyKey === 'string'
      ? restSendDedupeKey(conversationId, reader.membershipId, req.body.idempotencyKey)
      : null
    if (dedupeKey) {
      const claim = await claimRestSendSlot(dedupeKey)
      if (claim === 'reserved') {
        dedupeReserved = true
      } else if (claim === 'unavailable') {
        dedupeKey = null
      } else {
        // Another request holds the slot. One short wait covers the normal race
        // (the first request is about to publish its message id); anything
        // longer is answered 503 and the client retries. The old loop polled
        // Redis ten times (up to 1.5 s) while this request held a DB connection
        // and a body in memory.
        await new Promise((resolve) => setTimeout(resolve, 200))
        const storedId = await redisClient.get(dedupeKey).catch(() => null)
        if (storedId && storedId !== 'pending') {
          const existing = await prisma.message.findUnique({ where: { id: storedId } })
          if (existing) {
            const safe = toRawServerMessage(await openMessageForClient(existing))
            safe.repliedToId = (await resolveRepliedToId(existing.repliedToId)) ?? undefined
            if (tempId !== undefined) {
              safe.tempId = typeof tempId === 'string' ? parseInt(tempId, 10) : tempId
            }
            return res.status(201).json(safe)
          }
          // The sweeper deleted the message: the slot is stale. Reclaim it with
          // NX — two racing retries must not both pass.
          const reclaimed = await claimRestSendSlot(dedupeKey)
          if (reclaimed === 'reserved') {
            dedupeReserved = true
          } else if (reclaimed === 'unavailable') {
            dedupeKey = null // Redis failed: fail-open, no dedupe.
          }
          // `exists`: another retry holds the slot — leave it to the 503 below.
        }
        if (!dedupeReserved && dedupeKey) {
          return res.status(503).set('Retry-After', '1').json({ error: 'SEND_IN_PROGRESS' })
        }
      }
    }

    // COMPUTE THE TTL (message lifetime on the server)
    // Without expiresIn, destroy it automatically after 14 days (store-and-forward).
    // [docs/28 Tier 2 — B3] createdAt dikasar (15 mnt); expiresAt diturunkan dari
    // the SAME coarse time so precision does not leak through expiresAt − TTL.
    const messageAt = messageTimeBucket();
    const ttlMs = (expiresIn && typeof expiresIn === 'number' && expiresIn > 0)
        ? expiresIn * 1000
        : 14 * 24 * 60 * 60 * 1000;
    const finalExpiresAt = new Date(messageAt.getTime() + ttlMs);

    // [AUDIT 2026-10-24] Reject early with 404 when the room does not exist.
    // Previously `reserveMessageSeq` (UPDATE Conversation) threw P2025 for an
    // unknown id and the generic error answered 500 — clients read that as
    // "server broken" and retried. The realtime path has been 404-style all along.
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      // [docs/37 §37.4 P8] The group state row is needed for the release jitter
      // and for the epoch that keeps new membership rows fresh.
      select: { id: true, groupState: { select: { groupEpoch: true } } }
    })
    if (!conversation) {
      throw new ApiError(404, 'Conversation not found')
    }

    // [docs/44 §44.23 N4] A recipient cannot write in a chat it has not
    // accepted. The creator has no row, so a normal 1:1 send is unaffected.
    // The per-token bucket above already counted this request: holding adds no
    // second limit.
    if (conversation.groupState == null && senderUserId) {
      const senderRequestState = await messageRequestState(
        prisma as unknown as MessageRequestDb,
        conversationId,
        senderUserId,
      )
      if (senderRequestState === 'PENDING' || senderRequestState === 'DECLINED') {
        return res.status(403).json({ error: 'MESSAGE_REQUEST_REQUIRED' })
      }
    }

    // [docs/44 H] A token holder has no account to derive a guest cap from. The
    // schema caps `targetRecipients` at MAX_RECIPIENTS and the target filter
    // below proves every recipient, so a sender cannot fan out past the roster.
    const requestedRecipients = req.body.targetRecipients as string[] | undefined
    const targetDeliveryTokens = req.body.targetDeliveryTokens as Record<string, string> | undefined

    // [Fix B1] A 1:1 conversation is one shared timeline: the row cannot be
    // withheld from one side, so a block must refuse the send instead of
    // storing it. History would otherwise hand the message to the blocker on
    // the next sync, which is the delivery the block is meant to stop. Groups
    // keep the row (one timeline, many readers) and drop relay and push below.
    if (conversation.groupState == null && senderUserId && Array.isArray(requestedRecipients)) {
      if (await blockedPairExists(prisma as unknown as BlockedUserDb, senderUserId, requestedRecipients)) {
        // One generic code: telling a sender it was blocked is a privacy leak.
        return res.status(403).json({ error: 'SEND_REJECTED' })
      }
    }

    // [AUDIT hot path] One roster query for all requested recipients. The token
    // already proved the sender's own membership, so it is not in this lookup.
    // Only rows the target itself proved count; invite-created rows do not.
    const roster = Array.isArray(requestedRecipients) && requestedRecipients.length > 0
      ? new Set(await filterConversationMembers(
          prisma as unknown as ConversationMembershipLookup,
          conversationId,
          requestedRecipients,
          { verifiedOnly: true },
        ))
      : undefined

    // [AUDIT membership-first] Token delivery from the client is an invitation,
    // so membership rows are written BEFORE the recipient filter. The filter
    // used to run first, so token-first invitees — whose rows were created in
    // the relay loop — were dropped by it: the message answered 201 without a
    // relay or a membership row.
    // [C3] One `upsertMemberships` for all targets (max 500), not two queries
    // per target. Token-first semantics stay: `createOnly` never overwrites an
    // existing member token.
    if (Array.isArray(requestedRecipients)) {
      const membershipInputs: Array<{ userId: string; token: string; tokenEpoch: number }> = []
      for (const targetId of requestedRecipients) {
        const targetToken = targetDeliveryTokens?.[targetId]
        if (!targetToken) continue;
        membershipInputs.push({
          userId: targetId,
          token: targetToken,
          tokenEpoch: conversation.groupState?.groupEpoch ?? 0,
        })
      }
      if (membershipInputs.length > 0) {
        try {
          await upsertMemberships(
            prisma as unknown as MembershipBatchPrisma,
            conversationId,
            membershipInputs,
            { createOnly: true },
          )
        } catch (e) {
          // Without this row the recipient could never read the message;
          // answer a failure (503) instead of a 201 without delivery.
          console.error('[OpaqueMailbox] failed to write recipient membership:', e)
          throw new ApiError(503, 'CONVERSATION_MEMBERSHIP_UNAVAILABLE')
        }
        // Deliberately NOT added to `roster`: the sender wrote these rows, so
        // they prove nothing until the target authenticates with its token.
      }
    }

    // [AUDIT message authz] Relay only to participants the server can prove.
    // A client-supplied list must not be usable to spray arbitrary ids.
    const targetRecipients = Array.isArray(requestedRecipients)
      ? (await filterConversationParticipants(
          prisma as unknown as ConversationParticipantDb,
          conversationId,
          requestedRecipients,
          roster,
        )).filter((targetId) =>
          // [docs/44 H] Exclude the sender without an account lookup: the token
          // row carries the same conversation-scoped tag the recipient list
          // would derive. Without this a normal client's full participant list
          // relays the message back to its sender and counts them as a
          // view-once recipient.
          conversationScopedTag(conversationId, targetId) !== reader.readerTag,
        )
      : undefined

    // [Fix B1] In a group, the row belongs to the shared timeline, so the block
    // withholds relay, push and view-once recipients. Both directions count — a
    // blocker must not receive from a blocked sender, and the sender's own block
    // list must not be bypassed by naming the blocked account directly. When the
    // token row carries no usable account there is nothing to compare, so the
    // list is left unchanged.
    // [docs/44 §44.23] A blocked pair and a pending/declined request are both
    // delivery filters. One pass seals each target once; the request lookup is
    // skipped for a group because creation writes no request row there.
    const deliverableRecipients = targetRecipients && senderUserId
      ? await filterDeliveryRecipients(
          prisma as unknown as DeliveryFilterDb,
          {
            conversationId,
            senderUserId,
            targetUserIds: targetRecipients,
            checkPendingRequests: conversation.groupState == null,
          },
        )
      : targetRecipients
    // [docs/44 §44.23 N4] Tell the sender when this send reached nobody new,
    // so the client can say the message waits for acceptance instead of
    // showing a normal "sent" state.
    // Only a 1:1 has the accept-before-deliver flow; a group drop would be a
    // block or a stale member, and "waiting for accept" would be wrong there.
    const heldForRecipients = conversation.groupState == null &&
      Array.isArray(targetRecipients) && targetRecipients.length > 0 &&
      (!Array.isArray(deliverableRecipients) || deliverableRecipients.length < targetRecipients.length)

    // STORE IN THE MAILBOX TEMPORARILY
    // [docs/28 Tier 2 — B1] seq atomik per-conversation (urutan tak lagi dari
    // createdAt). Ambil seq + create dalam satu transaksi.
    const newMessageRaw = await prisma.$transaction(async (tx) => {
      const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId);
      const created = await tx.message.create({
        data: {
          conversationId,
          // [AUDIT F-03] WT-path parity: groups use the client pseudonym /
          // sealed userId, 1:1 keeps the sealed sender (null).
          senderId: await senderIdForStorage({
            isGroup: conversation.groupState != null,
            // Token-only path: never resolve the account behind the membership.
            senderPseudonym,
          }),
          content: encodeMessageContent(content, 'USER'),
          // [docs/28 Tier 4] sessionId (device↔conversation relation) is stored SEALED.
          sessionId: sessionId ? await sealAtRest(sessionId) : null,
          // [docs/28 Tier 2 — 2.2] the reply edge is stored SEALED.
          repliedToId: repliedToId ? await sealAtRest(repliedToId) : null,
          seq,
          createdAt: messageAt,
          expiresAt: finalExpiresAt,
          isViewOnce: isViewOnce === true,
          // [AUDIT F-03] without it `DELETE /:id` always answers 403 BLIND_AUTH_REQUIRED.
          deleteSecret: deleteSecret ? hashCredentialToken(deleteSecret) : null
        },
      });
      return created;
    })

    // [C9] Store the message id in the dedupe slot BEFORE the response; a retry
    // after failover reads this id and returns the same message.
    if (dedupeKey) {
      await redisClient.set(dedupeKey, newMessageRaw.id, { EX: REST_SEND_DEDUPE_TTL_SECONDS })
        .catch((e: unknown) => console.warn('[Dedupe] failed to store the REST slot:', e))
      // The message is stored: a failure AFTER this point must not release the
      // slot (a retry would create a duplicate).
      dedupeReserved = false
    }

    const safeMessage = toRawServerMessage(await openMessageForClient(newMessageRaw));
    // [docs/28 Tier 2 — 2.2] send the REAL reply id, not the sealed value.
    if (repliedToId) safeMessage.repliedToId = repliedToId;

    // Inject tempId (Optimistic UI)
    if (tempId !== undefined) {
          if (typeof tempId === 'number') {
              safeMessage.tempId = tempId;
          } else if (typeof tempId === 'string') {
              safeMessage.tempId = /^\d+$/.test(tempId) ? parseInt(tempId, 10) : tempId;
          }
    }

    res.status(201).json({ ...safeMessage, held: heldForRecipients })

    // [docs/44 C] Record the relay targets of a view-once message as per-
    // conversation HMAC tags in Redis, so the row can be deleted on the last
    // open. Non-fatal: the 201 is already sent; without the set the message
    // simply lives until `expiresAt`.
    if (isViewOnce === true && Array.isArray(deliverableRecipients) && deliverableRecipients.length > 0) {
      await recordViewOnceRecipients(
        redisClient,
        prisma as unknown as ConversationParticipantDb,
        {
          conversationId,
          messageId: newMessageRaw.id,
          senderTag: reader.readerTag,
          recipients: deliverableRecipients,
          expiresAt: finalExpiresAt,
        }
      ).catch((e: unknown) => console.warn('[ViewOnce] failed to record recipients:', e))
    }

    // EMIT & PUSH NOTIFICATION (Opaque Mailbox: explicit targetRecipients from client)
    if (Array.isArray(deliverableRecipients) && deliverableRecipients.length > 0) {
        // [docs/37 §37.4 P8] Group release jitter — after the response has reached
        // the sender, only the relay to recipients is delayed. Off by default.
        await applyGroupReleaseJitter(conversation.groupState != null)
        // PARALLEL: relay to every recipient at once (was sequential)
        await Promise.all(deliverableRecipients.map(async (targetIdRaw) => {
            const targetId = String(targetIdRaw);
            // [AUDIT P18-03] Write the read proof FIRST, then relay: the group
            // read gate uses the membership row, and a recipient client can
            // fetch immediately after the event arrives. The upsert used to be
            // fire-and-forget, so the first fetch could answer 404.
            // [T3b TOKEN-FIRST] The membership row keys the token; userId is
            // routing-only. The row is written BEFORE the recipient filter (see
            // the upsert block above) so token-first invites are not dropped.
            // [AUDIT 2026-12-06] The 201 was already sent before this block; a
            // failed publish used to reach the outer `catch` -> `next(error)`
            // after the headers went out ("Cannot set headers after they are
            // sent") and the sender never learned the relay failed. Relay is
            // best-effort now.
            await sendJsonToUser(targetId, TransportOpCode.CHAT_MESSAGE, safeMessage)
                .catch((e: unknown) => console.warn('[OpaqueMailbox] recipient relay failed:', e));
        }));
    }

    // [docs/44 H] Push parity with the retired account socket: the recipients
    // are already proven, and the push map is client-sealed per device, so the
    // server routes it without learning the sender.
    // [audit] Do NOT await: every push is an HTTPS round trip to FCM/APNs, so a
    // 500-member group would hold this request open for seconds after the
    // message is already stored and relayed. Push is best-effort everywhere
    // else; a lost push is recovered by the client's next sync.
    if (Array.isArray(deliverableRecipients) && deliverableRecipients.length > 0) {
      void (async () => {
        // [Fix B2] First contact must not ring a stranger's phone. The server
        // never records who sent what in a 1:1 conversation (`Message.senderId`
        // is null there by design), so "the recipient already engaged" is the
        // only signal available without a new table: a membership row it
        // enrolled itself (`verifiedByTarget`, set when it first opens the chat).
        // Groups keep pushing to every proven recipient.
        const pushRecipients = conversation.groupState == null
          ? await filterConversationMembers(
              prisma as unknown as ConversationMembershipLookup,
              conversationId,
              deliverableRecipients,
              { verifiedOnly: true },
            )
          : deliverableRecipients
        if (pushRecipients.length === 0) return
        await sendPushNotifications(pushRecipients, {
          type: pushPayloads ? 'ENCRYPTED_MESSAGE' : 'GENERIC_MESSAGE',
          conversationId,
          data: { pushPayloadMap: pushPayloads },
        })
      })().catch((e: unknown) => {
        console.error('[OpaqueMailbox] failed to send push notifications:', e)
      })
    }
  } catch (error) {
    if (dedupeKey && dedupeReserved) {
      await redisClient.del(dedupeKey).catch(() => {})
    }
    next(error)
  }
})

// ==========================================
// 3b. VIEW-ONCE OPENED (token-only)
//
// The opener is the token membership, never an account. The route does the same
// finalize the retired account socket event did: verify the message/view-once
// shape, require the opener to be one of the recorded recipients, notify the
// sender, and delete a 1:1 row on first open / a group row only after every
// recorded recipient opened. Old clients that still emit the socket event are
// harmless: the gateway/WebTransport dispatch no longer routes it.
// ==========================================
router.post('/:conversationId/view-once-opened', zodValidate({
  body: z.object({
    messageId: z.string().min(1).max(128),
    targetRecipient: z.string().min(1).max(64).optional(),
  }).strict(),
}), async (req, res, next) => {
  try {
    const { conversationId } = req.params as { conversationId: string }
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
    assertConversationMatches(reader, conversationId)
    const { messageId, targetRecipient } = req.body as { messageId: string; targetRecipient?: string }

    if (!await consumeRestChatRateLimit(
      redisClient,
      `${reader.tokenHash}:${reader.tokenEpoch}`,
      120,
      60,
      'view_once',
    )) {
      throw new ApiError(429, 'CHAT_RATE_LIMIT')
    }

    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      select: {
        conversationId: true,
        isViewOnce: true,
        expiresAt: true,
        conversation: { select: { groupState: { select: { conversationId: true } } } },
      },
    })
    if (!msg || msg.conversationId !== conversationId || msg.isViewOnce !== true) {
      return res.status(404).json({ error: 'VIEW_ONCE_NOT_FOUND' })
    }

    // A member that was never a recorded relay target cannot consume somebody
    // else's view-once message, even with a valid conversation token. A missing
    // recipients key (Redis flush or TTL) fails closed for groups: any member
    // could otherwise open it after a cache incident. A 1:1 has exactly one
    // non-sender member, so that member is the addressee by construction.
    const addressed = await isAddressedViewOnceRecipient(redisClient, {
      messageId,
      conversationId,
      readerTag: reader.readerTag,
    }).catch(() => null)
    const isGroup = msg.conversation?.groupState != null
    if (addressed === false || (addressed === null && isGroup)) {
      return res.status(403).json({ error: 'NOT_ADDRESSED' })
    }

    const viewOnceState = isGroup
      ? await markViewOnceOpened(redisClient, {
          messageId,
          conversationId,
          readerTag: reader.readerTag,
          expiresAt: msg.expiresAt,
        }).catch(() => null)
      : null

    if (!isGroup) {
      await prisma.message.delete({ where: { id: messageId } }).catch(() => {})
    } else if (viewOnceState?.allOpened) {
      await prisma.message.delete({ where: { id: messageId } }).catch(() => {})
    }
    incCounter(VIEW_ONCE_FINALIZE, {
      result: !isGroup ? 'direct' : viewOnceState?.allOpened ? 'completed' : 'pending',
    })

    // The sender is still identified by the sealed sender column when present;
    // 1:1 stores it null, so the client-supplied peer id is accepted only after
    // the server proves that peer is a participant of this conversation.
    if (targetRecipient) {
      const [target] = await filterConversationParticipants(
        prisma as unknown as ConversationParticipantDb,
        conversationId,
        [targetRecipient],
      )
      if (target) {
        await emitEventToUser(target, 'message:viewed', { messageId, conversationId })
          .catch((e: unknown) => console.warn('[ViewOnce] viewed relay failed:', e))
      }
    }

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

// ==========================================
// 4. DELETE MESSAGE (FILE CLEANUP ONLY)
// ==========================================
router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const userId = req.user.id
    const messageId = String(req.params.id)
    const r2Key = req.query.r2Key ? String(req.query.r2Key) : undefined
    const r2KeyToken = req.query.r2KeyToken ? String(req.query.r2KeyToken) : undefined
    const deleteToken = req.headers['x-delete-token']

    // OPAQUE MAILBOX: Blind authorization check
    const message = await prisma.message.findUnique({
        where: { id: messageId },
        select: { deleteSecret: true }
    }) as { deleteSecret: string | null } | null;

    if (!message) {
        return res.status(404).json({ error: 'Message not found' });
    }
    if (!message.deleteSecret) {
        return res.status(403).json({ error: 'BLIND_AUTH_REQUIRED: Message cannot be deleted (no delete secret)' });
    }
    // [docs/28 Tier 0 — D3] deleteSecret is stored as a hash; dual-mode so old
    // messages (plaintext) can still be deleted.
    if (!credentialTokenMatches(message.deleteSecret, typeof deleteToken === 'string' ? deleteToken : '')) {
        return res.status(403).json({ error: 'BLIND_AUTH_REQUIRED: Invalid X-Delete-Token' });
    }

    // [AUDIT P17-02] The file is verified and deleted BEFORE the message row.
    // The row used to be deleted first, then a wrong file token answered 403 — the
    // client saw "failed" while the message was already gone for recipients.
    // DeleteObject is idempotent, so a missing object is not a failure.
    if (r2Key) {
       // [AUDIT F-08 + docs/43 T2] The random key carries no userId, so ownership is
       // proved by the HMAC token issued at presign time.
       if (!verifyObjectKeyToken(userId, r2Key, r2KeyToken, env.jwtSecret)) {
          console.warn('[Security] User', sanitizeForLog(userId), 'attempted to delete unauthorized/invalid file:', sanitizeForLog(String(r2Key).slice(0, 120)));
          return res.status(403).json({ error: 'Unauthorized file deletion' });
       } else {
          const safeR2Key = r2Key;
          console.log('[R2] Deleting blind attachment:', sanitizeForLog(safeR2Key));
          try {
             await deleteR2File(safeR2Key);
             // [AUDIT media purge] The object is gone; so is its ledger row.
             await prisma.uploadedObject.deleteMany({ where: { objectKey: safeR2Key } });
          } catch (err) {
             const errorMessage = err instanceof Error ? err.message : String(err);
             console.error('[R2] Failed to delete blind file:', sanitizeForLog(safeR2Key), ':', sanitizeForLog(errorMessage));
             // [AUDIT P18-02] The ciphertext row is deliberately NOT deleted here:
// answering 500 while deleting the message is invisible data loss. The ledger
// row is deliberately NOT released either (above), so account purge / the
// sweeper can still find the blob this delete failed on; do not rely on a
// bucket lifecycle rule.
             return res.status(500).json({ error: 'Failed to delete file from storage' });
          }
       }
    }

    // The message row is deleted after the file succeeds (or when there is no
    // file). If the sweeper already removed the row (P2025), answer success: the
    // ciphertext is genuinely gone and the file is clean.
    try {
      await prisma.message.delete({ where: { id: messageId } });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2025') {
        console.error('[Messages] Failed to delete message:', e);
        return res.status(500).json({ error: 'Failed to delete message' });
      }
    }

    // Report success regardless of whether the message is in the server DB
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

// ==========================================
// 5. RECEIPTS (docs/44 A)
//
// The reader seals `{ reader, status, readAt, messageIds }` with the
// conversation key and posts one batch. The server stores the opaque batch
// (plus a peppered per-conversation reader tag used only as participant proof)
// and relays it to the message sender. Neither the stored row nor the relay
// reveals which messages were acknowledged.
// ==========================================
router.post('/:conversationId/receipts', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
    assertConversationMatches(reader, conversationId)
    const body = (req.body ?? {}) as { ciphertext?: unknown; targetRecipient?: unknown }

    if (!isReceiptCiphertext(body.ciphertext)) {
      throw new ApiError(400, 'INVALID_RECEIPT: ciphertext must be base64url up to 16 KB')
    }
    if (typeof body.targetRecipient !== 'string' || body.targetRecipient.length === 0 || body.targetRecipient.length > 64) {
      throw new ApiError(400, 'INVALID_RECEIPT_TARGET: targetRecipient required')
    }
    if (!await consumeRestChatRateLimit(
      redisClient,
      `${reader.tokenHash}:${reader.tokenEpoch}`,
      REST_RECEIPT_RATE_LIMIT.limit,
      REST_RECEIPT_RATE_LIMIT.windowSeconds,
      'receipt',
    )) {
      throw new ApiError(429, 'Too many receipts, slow down.')
    }

    const db = prisma as unknown as ConversationParticipantDb
    // The token itself is the fail-closed membership proof; a kicked member's
    // row stops resolving. No account lookup and no canReadConversation.
    // The relay target must also be a proven participant of this conversation.
    const [target] = await filterConversationParticipants(db, conversationId, [body.targetRecipient])
    if (!target) {
      return res.status(403).json({ error: 'TARGET_NOT_PARTICIPANT' })
    }

    const createdAt = messageTimeBucket()
    const batch = await prisma.receiptBatch.create({
      data: {
        conversationId,
        readerTag: reader.readerTag,
        ciphertext: body.ciphertext,
        createdAt,
        expiresAt: receiptExpiry(createdAt),
      },
      select: { id: true, createdAt: true },
    })

    res.status(201).json({ id: batch.id, createdAt: batch.createdAt.toISOString() })

    // Best-effort live relay; an offline sender fetches the same batch through
    // GET /:conversationId/receipts. No identity travels in this payload.
    await sendJsonToUser(target, TransportOpCode.KEY_SYNC, {
      event: 'receipt:batch',
      msgId: '',
      data: {
        conversationId,
        id: batch.id,
        ciphertext: body.ciphertext,
        createdAt: batch.createdAt.toISOString(),
      },
    }).catch((e: unknown) => console.warn('[Receipt] relay gagal:', e))
  } catch (error) {
    next(error)
  }
})

router.get('/:conversationId/receipts', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
    assertConversationMatches(reader, conversationId)

    // Cursor = `seq`, a monotonic column. `createdAt` is bucketed (15 min) and
    // `id` is a random uuid, so a (createdAt, id) cursor could skip a batch that
    // landed in the same bucket with a smaller id. A `gte` on the bucket is not
    // the answer either: a bucket with more than one page would stall.
    const afterRaw = typeof req.query.after === 'string' ? req.query.after : ''
    const after = /^\d+$/.test(afterRaw) ? BigInt(afterRaw) : null
    const cursor = after === null ? {} : { seq: { gt: after } }

    // Always ascending, including a cold read (no cursor). Returning only the
    // newest page on a cold read lost every older batch for a device that was
    // offline while more than one page accumulated. Ascending from the oldest
    // live batch means the existing forward cursor reaches all of them.
    const batches = await prisma.receiptBatch.findMany({
      where: {
        conversationId,
        expiresAt: { gt: new Date() },
        ...cursor,
      },
      orderBy: { seq: 'asc' },
      take: MAX_RECEIPTS_PAGE,
      select: { id: true, seq: true, ciphertext: true, createdAt: true },
    })

    const last = batches[batches.length - 1]
    res.json({
      batches: batches.map((batch) => ({
        id: batch.id,
        seq: batch.seq.toString(),
        ciphertext: batch.ciphertext,
        createdAt: batch.createdAt.toISOString(),
      })),
      nextCursor: batches.length === MAX_RECEIPTS_PAGE && last
        ? { after: last.seq.toString() }
        : null,
    })
  } catch (error) {
    next(error)
  }
})

// ==========================================
// 6. PAYLOAD ACK (docs/44 M)
//
// The reader declares "I persisted every message up to `ackedSeq`". Once every
// member has declared the same, the server erases the ciphertext below the
// floor; the row and its `seq` stay, so history ordering, receipts and
// catch-up keep working. The conversation token is the whole authorization,
// and a Redis failure records nothing, so nothing is erased on a guess.
// ==========================================
router.post(
  '/:conversationId/ack',
  zodValidate({ body: z.object({ ackedSeq: z.number().int().nonnegative() }) }),
  async (req, res, next) => {
    try {
      const conversationId = req.params.conversationId as string
      const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    )
      assertConversationMatches(reader, conversationId)
      if (!await consumeRestChatRateLimit(
        redisClient,
        `${reader.tokenHash}:${reader.tokenEpoch}`,
        REST_RECEIPT_RATE_LIMIT.limit,
        REST_RECEIPT_RATE_LIMIT.windowSeconds,
        'ack',
      )) {
        throw new ApiError(429, 'Too many acks, slow down.')
      }

      const result = await ackPayloads(
        redisClient as unknown as PayloadAckRedisClient,
        prismaPayloadAckDb(prisma),
        {
          conversationId,
          readerTag: reader.readerTag,
          ackedSeq: (req.body as { ackedSeq: number }).ackedSeq,
        },
      )
      res.json({ ackedSeq: result.clamped, floor: result.floor, deleted: result.deleted })
    } catch (error) {
      next(error)
    }
  },
)

export default router