// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { Router, type Request } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
// [docs/44 §44.16] Token auth: no account is resolved on send/fetch/receipts.
import {
  assertConversationMatches,
  authenticateConversationRequest,
  bodyDigestOf,
  type ConversationAuthContext,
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
// [AUDIT P18-03] Baca pesan wajib bukti peserta server (UHC/receipt/SessionKey).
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
// [AUDIT message authz] Bucket per akun untuk jalur REST (paritas realtime).
import { consumeRestChatRateLimit, REST_RECEIPT_RATE_LIMIT } from '../utils/chatRateLimit.js'
import { incCounter, VIEW_ONCE_FINALIZE } from '../utils/metrics.js'
import { redisClient } from '../lib/redis.js'
import { sendPushNotifications } from '../utils/sendPushNotification.js'

const router: Router = Router()

/**
 * Authenticate one conversation request by the token it carries. The proof
 * binds method, path, body and time; the server never reads `req.user` here.
 */
async function requireConversationToken (req: Request): Promise<ConversationAuthContext> {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody
  const path = req.baseUrl + (req.path === '/' ? '' : req.path)
  return authenticateConversationRequest(prisma as unknown as ConversationTokenDb, {
    headers: req.headers as Record<string, unknown>,
    method: req.method,
    path,
    bodyDigest: bodyDigestOf(rawBody),
  })
}


// ==========================================
// 1. GET PENDING MESSAGES (Offline Catch-up)
//
// Cursor pagination (keyset, by createdAt): klien yang tertinggal > PAGE_SIZE
// mengulang permintaan dengan ?before=<createdAt pesan tertua yang sudah
// dimiliki> hingga hasMore=false. Tanpa ini, pesan lebih tua dari window
// 250 tidak pernah ter-fetch oleh client yang offline lama di grup aktif.
// Backward compatible: tanpa ?before, respons & bentuk sama seperti sebelumnya
// (hanya bertambah field hasMore/nextCursor pada objek respons).
// ==========================================
const CATCH_UP_PAGE_SIZE = 250;
const CATCH_UP_MAX_CURSOR_AGE_MS = 14 * 24 * 60 * 60 * 1000;

router.get('/:conversationId', async (req, res, next) => {
  try {
    const { conversationId } = req.params
    // [docs/44 H] The token is the whole authorization: a valid membership row
    // for THIS conversation. No JWT, no account lookup, no canReadConversation.
    const reader = await requireConversationToken(req)
    assertConversationMatches(reader, conversationId)

    const now = new Date();
    const fourteenDaysAgo = new Date(now.getTime() - CATCH_UP_MAX_CURSOR_AGE_MS);

    // [docs/28 Tier 2 — B1] Kursor = `seq` numerik.
    const cursor = parseMessageCursor(req.query.before);
    const beforeSeq = cursor.kind === 'seq' ? cursor.seq : null;
    // Clamp jumlah (limit di-cap ke ukuran halaman).
    const limitRaw = parseInt(String(req.query.limit ?? ''), 10);
    const take = Math.min(!isNaN(limitRaw) && limitRaw > 0 ? limitRaw : CATCH_UP_PAGE_SIZE, CATCH_UP_PAGE_SIZE);

    // Window retensi (createdAt) tetap membatasi umur; kursor seq menambah
    // filter `seq < beforeSeq`.
    const retentionWindow = { gt: fourteenDaysAgo };
    const seqWindow = beforeSeq !== null ? { lt: beforeSeq } : undefined;

    const messageWhere = {
      conversationId,
      createdAt: retentionWindow,
      ...(seqWindow ? { seq: seqWindow } : {}),
      OR: [
        { expiresAt: null },
        { expiresAt: { gt: now } }
      ]
    };

    // Ambil halaman pesan tertunda + satu pesan ekstra sebagai penanda hasMore
    // (tanpa count() tambahan — query lebih murah di VPS 1-core).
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

    // AMBIL SEMUA PESAN SYSTEM UNTUK CONVERSATION INI (control messages wajib
    // ikut di setiap halaman — decrypt kunci grup tidak boleh ketinggalan).
    const systemMessagesDesc = await prisma.message.findMany({
      where: {
        conversationId,
        type: 'SYSTEM',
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

    // AMBIL PESAN SYSTEM PERTAMA — hanya bila jendela 50 pesan di atas mungkin
    // terpotong. Kelompok dengan < 50 pesan system sudah memuat yang paling awal
    // di `systemMessagesDesc`, jadi query ketiga ini jarang berjalan.
    const firstSystemMessage = systemMessagesDesc.length >= 50
      ? await prisma.message.findFirst({
          where: {
            conversationId,
            type: 'SYSTEM',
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

    // Gabungkan pesan normal dan pesan system (tanpa duplikasi)
    const allMessagesMap = new Map();
    [...page, ...systemMessagesDesc].forEach(msg => allMessagesMap.set(msg.id, msg));
    if (firstSystemMessage) allMessagesMap.set(firstSystemMessage.id, firstSystemMessage);
    
    // [docs/28 Tier 2 — B1] urut utama seq desc (seq unik per conversation).
    const mergedMessages = Array.from(allMessagesMap.values()).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));

    // FIX 1: Suntikkan null untuk repliedToId agar TS tidak error
    // [docs/28 Tier 2 — 2.2] kolom repliedToId TER-SEAL → buka per-pesan sebelum
    // dikirim (mapper sengaja mengosongkannya agar nilai ter-seal tak bocor).
    // [AUDIT PASS 2 residual — view-once grup] Pesan view-once yang SUDAH dibuka
    // oleh pemanggil tidak boleh dikirim lagi isinya. Sebelumnya barisnya dihapus
    // oleh penerima pertama, sehingga anggota lain kehilangan pesan; sekarang
    // baris bertahan (lihat `POST /:conversationId/view-once-opened`) dan
    // kontennya dikosongkan HANYA untuk yang sudah membuka. Tag pembaca = HMAC
    // per percakapan, jadi server tidak menyimpan userId di tabel ini.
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

    // Cursor berikutnya = pesan USER tertua di halaman ini (bukan system, yang
    // di-include penuh tiap halaman agar tidak pernah bolong).
    // [docs/28 Tier 2 — B1] Kursor = seq.
    const oldestUserMessage = page.length > 0 ? page[page.length - 1] : null;
    // [AUDIT F-07] `seq` 0 adalah nilai SAH untuk baris legacy — memakai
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
// [C9] Idempotensi REST untuk retry saat failover. Klien mengirim
// `idempotencyKey` acak dan MENGULANG nilai yang sama saat retry; kunci disimpan
// sebagai hash (bukan nilai mentah) dan hanya mengikat satu percakapan. Jalur
// realtime sudah punya dedupe (deviceId+tempId) di `realtimeHandlers.ts`.
const REST_SEND_DEDUPE_TTL_SECONDS = 24 * 60 * 60
// Slot `pending` hanya boleh menahan retry selama request aslinya mungkin masih
// hidup. TTL 24 jam membuat API yang mati setelah reservasi menolak retry
// pengganti selama sehari — justru skenario failover yang ingin ditutup C9.
const REST_SEND_DEDUPE_PENDING_TTL_SECONDS = 60

function restSendDedupeKey (conversationId: string, senderId: string, key: string): string {
  return `nyx:rest_send:${conversationId}:${identityTag(senderId)}:${hashCredentialToken(key)}`
}

/**
 * Klaim slot dedupe. `SET NX` mengembalikan null saat key SUDAH ADA, bukan
 * hanya saat Redis gagal — dua kondisi itu tidak boleh disamakan, atau retry
 * selalu dianggap kegagalan Redis dan membuat pesan kedua.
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
    // [AUDIT TTL] Maksimum 14 hari — sama dengan default store-and-forward.
    // Nilai ekstrem/NaN ditolak di sini (400), bukan menjadi Invalid Date/500.
    expiresIn: z.number().int().positive().max(MAX_MESSAGE_TTL_SECONDS).optional().nullable(),
    isViewOnce: z.boolean().optional(),
    // [AUDIT F-03] Blind-delete token WAJIB ikut jalur REST supaya pesan yang
    // dikirim lewat sini tetap bisa di-unsend/dihapus (paritas dengan jalur WT,
    // `realtimeHandlers.ts` menyimpan hash-nya).
    deleteSecret: z.string().min(32).max(128).optional(),
    // [AUDIT F-03] Paritas bidang dengan jalur WT: edge balasan (disimpan
    // ter-seal) dan pseudonym pengirim grup (opaque, tanpa userId).
    repliedToId: z.string().min(1).max(128).optional(),
    senderPseudonym: z.string().min(1).max(128).optional(),
    // Cap + bentuk ID sama dengan jalur WebTransport: mencegah amplifikasi
    // relay dan string sampah yang lolos ke query.
    targetRecipients: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(500).optional(),
    // [T3b] Delivery tokens (dual-write saat invite relay) — jalur REST fallback
    // [T3b] Key = userId, value = token (Zod 4: argumen pertama z.record = schema KEY).
    targetDeliveryTokens: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional(),
    // [docs/44 H] Push stays end-to-end encrypted: the client seals one payload
    // per recipient device, the server only routes it to that device's row.
    pushPayloads: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().max(8192)).optional(),
    // [C9] Opsional: retry dengan kunci yang sama mengembalikan pesan yang SUDAH
    // tersimpan, bukan duplikat. 128 bit cukup untuk mencegah tabrakan acak.
    idempotencyKey: z.string().min(16).max(128).optional()
  }).refine(data => data.content, { message: "Message must contain content" })
}), async (req, res, next) => {
  // [C9] Deklarasi di luar `try` supaya kegagalan setelah reservasi bisa
  // melepas slot dedupe (retry berikutnya tidak tertahan 24 jam).
  let dedupeKey: string | null = null
  let dedupeReserved = false
  try {
    // [docs/44 H] Token-only submit: the request proves membership, never an
    // account. The body carries the conversation, so the route checks it against
    // the token after the signature has already covered the exact body bytes.
    const reader = await requireConversationToken(req)
    const { conversationId, content, sessionId, tempId, expiresIn, isViewOnce, deleteSecret, repliedToId, senderPseudonym, pushPayloads } = req.body
    assertConversationMatches(reader, conversationId)

    // [docs/44 §44.16.2 rule 5] Rate-limit bucket is tokenHash + epoch, not an
    // account. A rotated token starts a fresh bucket; a kicked token has none.
    if (!await consumeRestChatRateLimit(redisClient, `${reader.tokenHash}:${reader.tokenEpoch}`)) {
      return res.status(429).json({ error: 'CHAT_RATE_LIMIT' })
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
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 150))
          const storedId = await redisClient.get(dedupeKey).catch(() => null)
          if (!storedId || storedId === 'pending') continue
          const existing = await prisma.message.findUnique({ where: { id: storedId } })
          if (existing) {
            const safe = toRawServerMessage(await openMessageForClient(existing))
            safe.repliedToId = (await resolveRepliedToId(existing.repliedToId)) ?? undefined
            if (tempId !== undefined) {
              safe.tempId = typeof tempId === 'string' ? parseInt(tempId, 10) : tempId
            }
            return res.status(201).json(safe)
          }
          // Pesan sudah dihapus sweeper: slot basi. Klaim ulang dengan NX —
          // dua retry yang balapan tidak boleh sama-sama lolos.
          const reclaimed = await claimRestSendSlot(dedupeKey)
          if (reclaimed === 'reserved') {
            dedupeReserved = true
          } else if (reclaimed === 'unavailable') {
            dedupeKey = null // Redis gagal: fail-open, tanpa dedupe.
          }
          // `exists`: retry lain memegang slot — biarkan 503 di bawah.
          break
        }
        if (!dedupeReserved && dedupeKey) {
          return res.status(503).set('Retry-After', '1').json({ error: 'SEND_IN_PROGRESS' })
        }
      }
    }

    // HITUNG TTL (Umur Pesan di Server)
    // Jika tidak ada expiresIn, set otomatis dihancurkan dalam 14 Hari (Store-and-Forward rules).
    // [docs/28 Tier 2 — B3] createdAt dikasar (15 mnt); expiresAt diturunkan dari
    // waktu kasar yang SAMA supaya presisi tidak bocor lewat expiresAt − TTL.
    const messageAt = messageTimeBucket();
    const ttlMs = (expiresIn && typeof expiresIn === 'number' && expiresIn > 0)
        ? expiresIn * 1000
        : 14 * 24 * 60 * 60 * 1000;
    const finalExpiresAt = new Date(messageAt.getTime() + ttlMs);

    // [AUDIT 2026-10-24] Tolak lebih awal dengan 404 bila room tidak ada.
    // Sebelumnya `reserveMessageSeq` (UPDATE Conversation) melempar P2025 untuk
    // id tak dikenal dan error generik menjawab 500 — klien membacanya sebagai
    // "server rusak" lalu me-retry. Jalur realtime sudah 404-style sejak awal.
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      // [docs/37 §37.4 P8] `isGroup` dibutuhkan untuk jitter rilis grup.
      // `groupEpoch` menjaga baris keanggotaan baru tidak langsung basi.
      select: { id: true, isGroup: true, groupEpoch: true }
    })
    if (!conversation) {
      throw new ApiError(404, 'Conversation not found')
    }

    // [docs/44 H] No account to derive a guest cap from. The schema-bound
    // recipient cap (500) and the token rate limit are the only limits; the
    // target filter below still proves each recipient.
    const requestedRecipients = req.body.targetRecipients as string[] | undefined
    const targetDeliveryTokens = req.body.targetDeliveryTokens as Record<string, string> | undefined

    // [AUDIT hot path] One roster query for all requested recipients. The token
    // already proved the sender's own membership, so it is not in this lookup.
    const roster = Array.isArray(requestedRecipients) && requestedRecipients.length > 0
      ? new Set(await filterConversationMembers(
          prisma as unknown as ConversationMembershipLookup,
          conversationId,
          requestedRecipients,
        ))
      : undefined

    // [AUDIT membership-first] Token delivery dari klien adalah undangan, jadi
    // baris keanggotaan ditulis SEBELUM saringan penerima. Dulu filter berjalan
    // lebih dulu sehingga penerima undangan token-first — yang barisnya baru
    // dibuat di loop relay — dibuang filter: pesan dijawab 201 tanpa relay dan
    // tanpa baris keanggotaan.
    // [C3] Satu `upsertMemberships` untuk seluruh target (maks 500), bukan dua
    // query per target. Semantik token-first tetap: `createOnly` tidak menimpa
    // token anggota yang sudah ada.
    if (Array.isArray(requestedRecipients)) {
      const membershipInputs: Array<{ userId: string; token: string; tokenEpoch: number }> = []
      for (const targetId of requestedRecipients) {
        const targetToken = targetDeliveryTokens?.[targetId]
        if (!targetToken) continue;
        membershipInputs.push({
          userId: targetId,
          token: targetToken,
          tokenEpoch: conversation.groupEpoch ?? 0,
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
          // Tanpa baris ini penerima tidak akan pernah bisa membaca pesannya;
          // jawab gagal (503) daripada 201 tanpa delivery.
          console.error('[OpaqueMailbox] gagal menulis keanggotaan penerima:', e)
          throw new ApiError(503, 'CONVERSATION_MEMBERSHIP_UNAVAILABLE')
        }
        for (const input of membershipInputs) roster?.add(input.userId)
      }
    }

    // [AUDIT message authz] Hanya relay ke peserta yang bisa dibuktikan server.
    // Daftar dari klien tidak boleh dipakai untuk menyemprot id sembarang.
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

    // SIMPAN KE "KANTOR POS" SEMENTARA
    // [docs/28 Tier 2 — B1] seq atomik per-conversation (urutan tak lagi dari
    // createdAt). Ambil seq + create dalam satu transaksi.
    const newMessageRaw = await prisma.$transaction(async (tx) => {
      const seq = await reserveMessageSeq(tx as unknown as SeqPrismaClient, conversationId);
      const created = await tx.message.create({
        data: {
          conversationId,
          // [AUDIT F-03] Paritas jalur WT: grup memakai pseudonym klien / userId
          // ter-seal, 1:1 tetap sealed-sender (null).
          senderId: await senderIdForStorage({
            isGroup: conversation.isGroup === true,
            // Token-only path: never resolve the account behind the membership.
            senderPseudonym,
          }),
          content: encodeMessageContent(content, 'USER'),
          // [docs/28 Tier 4] sessionId (relasi device↔percakapan) disimpan TER-SEAL.
          sessionId: sessionId ? await sealAtRest(sessionId) : null,
          // [docs/28 Tier 2 — 2.2] edge balasan disimpan TER-SEAL.
          repliedToId: repliedToId ? await sealAtRest(repliedToId) : null,
          seq,
          createdAt: messageAt,
          expiresAt: finalExpiresAt,
          isViewOnce: isViewOnce === true,
          // [AUDIT F-03] tanpanya `DELETE /:id` selalu 403 BLIND_AUTH_REQUIRED.
          deleteSecret: deleteSecret ? hashCredentialToken(deleteSecret) : null
        },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        // [docs/28 Tier 2 — B3] lastMessageAt dari waktu kasar yang sama.
        data: { lastMessageAt: messageAt }
      });
      return created;
    })

    // [C9] Simpan id pesan di slot dedupe SEBELUM respons; retry setelah
    // failover membaca id ini dan mengembalikan pesan yang sama.
    if (dedupeKey) {
      await redisClient.set(dedupeKey, newMessageRaw.id, { EX: REST_SEND_DEDUPE_TTL_SECONDS })
        .catch((e: unknown) => console.warn('[Dedupe] gagal menyimpan slot REST:', e))
      // Pesan sudah tersimpan: kegagalan SETELAH titik ini tidak boleh
      // menghapus slot (retry akan membuat duplikat).
      dedupeReserved = false
    }

    const safeMessage = toRawServerMessage(await openMessageForClient(newMessageRaw));
    // [docs/28 Tier 2 — 2.2] kirim id balasan ASLI, bukan nilai ter-seal.
    if (repliedToId) safeMessage.repliedToId = repliedToId;

    // Inject tempId (Optimistic UI)
    if (tempId !== undefined) {
          if (typeof tempId === 'number') {
              safeMessage.tempId = tempId;
          } else if (typeof tempId === 'string') {
              safeMessage.tempId = /^\d+$/.test(tempId) ? parseInt(tempId, 10) : tempId;
          }
    }

    res.status(201).json(safeMessage)

    // [docs/44 C] Record the relay targets of a view-once message as per-
    // conversation HMAC tags in Redis, so the row can be deleted on the last
    // open. Non-fatal: the 201 is already sent; without the set the message
    // simply lives until `expiresAt`.
    if (isViewOnce === true && Array.isArray(targetRecipients) && targetRecipients.length > 0) {
      await recordViewOnceRecipients(
        redisClient,
        prisma as unknown as ConversationParticipantDb,
        {
          conversationId,
          messageId: newMessageRaw.id,
          senderTag: reader.readerTag,
          recipients: targetRecipients,
          expiresAt: finalExpiresAt,
        }
      ).catch((e: unknown) => console.warn('[ViewOnce] failed to record recipients:', e))
    }

    // EMIT & PUSH NOTIFICATION (Opaque Mailbox: explicit targetRecipients from client)
    if (Array.isArray(targetRecipients) && targetRecipients.length > 0) {
        // [docs/37 §37.4 P8] Group release jitter — after the response has reached
        // the sender, only the relay to recipients is delayed. Off by default.
        await applyGroupReleaseJitter(conversation.isGroup === true)
        // PARALEL: relay ke semua penerima sekaligus (sebelumnya sequential)
        await Promise.all(targetRecipients.map(async (targetIdRaw) => {
            const targetId = String(targetIdRaw);
            // [AUDIT P18-03] Tulis bukti baca LEBIH DULU, baru relay: gate
            // baca grup memakai baris keanggotaan, dan klien penerima bisa
            // langsung fetch setelah event tiba. Dulu upsert fire-and-forget
            // sehingga fetch pertama bisa 404.
            // [T3b TOKEN-FIRST] Membership row kunci token; userId routing-only.
            // Baris sudah ditulis SEBELUM saringan penerima (lihat blok upsert
            // di atas) supaya undangan token-first tidak dibuang filter.
            // [AUDIT 2026-12-06] 201 sudah terkirim sebelum blok ini; publish
            // yang gagal dulu dilempar ke `catch` luar → `next(error)` setelah
            // header terkirim ("Cannot set headers after they are sent") dan
            // pengirim tidak pernah tahu relay gagal. Relay kini best-effort.
            await sendJsonToUser(targetId, TransportOpCode.CHAT_MESSAGE, safeMessage)
                .catch((e: unknown) => console.warn('[OpaqueMailbox] relay penerima gagal:', e));
        }));
    }

    // [docs/44 H] Push parity with the retired account socket: the recipients
    // are already proven, and the push map is client-sealed per device, so the
    // server routes it without learning the sender.
    if (Array.isArray(targetRecipients) && targetRecipients.length > 0) {
      await sendPushNotifications(targetRecipients, {
        type: pushPayloads ? 'ENCRYPTED_MESSAGE' : 'GENERIC_MESSAGE',
        conversationId,
        data: { pushPayloadMap: pushPayloads },
      }).catch((e: unknown) => {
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
    const reader = await requireConversationToken(req)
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
        conversation: { select: { isGroup: true } },
      },
    })
    if (!msg || msg.conversationId !== conversationId || msg.isViewOnce !== true) {
      return res.status(404).json({ error: 'VIEW_ONCE_NOT_FOUND' })
    }

    // A member that was never a recorded relay target cannot consume somebody
    // else's view-once message, even with a valid conversation token.
    const addressed = await isAddressedViewOnceRecipient(redisClient, {
      messageId,
      conversationId,
      readerTag: reader.readerTag,
    }).catch(() => null)
    if (addressed === false) {
      return res.status(403).json({ error: 'NOT_ADDRESSED' })
    }

    const isGroup = msg.conversation?.isGroup === true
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
          .catch((e: unknown) => console.warn('[ViewOnce] viewed relay gagal:', e))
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
    // [docs/28 Tier 0 — D3] deleteSecret tersimpan sebagai hash; dual-mode agar
    // pesan lama (plaintext) tetap bisa dihapus.
    if (!credentialTokenMatches(message.deleteSecret, typeof deleteToken === 'string' ? deleteToken : '')) {
        return res.status(403).json({ error: 'BLIND_AUTH_REQUIRED: Invalid X-Delete-Token' });
    }

    // [AUDIT P17-02] File diverifikasi & dihapus SEBELUM baris pesan.
    // Sebelumnya baris dihapus lebih dulu, lalu token file yang salah menjawab
    // 403 — klien melihat "gagal" padahal pesan sudah hilang untuk penerima.
    // DeleteObject idempoten, jadi objek yang sudah tidak ada bukan kegagalan.
    if (r2Key) {
       // [AUDIT F-08 + docs/43 T2] Key acak tidak memuat userId, jadi
       // kepemilikan dibuktikan token HMAC yang diterbitkan saat presign.
       if (!verifyObjectKeyToken(userId, r2Key, r2KeyToken, env.jwtSecret)) {
          console.warn('[Security] User', sanitizeForLog(userId), 'attempted to delete unauthorized/invalid file:', sanitizeForLog(String(r2Key).slice(0, 120)));
          return res.status(403).json({ error: 'Unauthorized file deletion' });
       } else {
          const safeR2Key = r2Key;
          console.log('[R2] Deleting blind attachment:', sanitizeForLog(safeR2Key));
          try {
             await deleteR2File(safeR2Key);
             // [AUDIT media purge] Objek sudah hilang; baris ledger-nya juga.
             await prisma.uploadedObject.deleteMany({ where: { objectKey: safeR2Key } });
          } catch (err) {
             const errorMessage = err instanceof Error ? err.message : String(err);
             console.error('[R2] Failed to delete blind file:', sanitizeForLog(safeR2Key), ':', sanitizeForLog(errorMessage));
             // [AUDIT P18-02] Baris ciphertext sengaja TIDAK dihapus di sini:
             // melaporkan 500 sambil menghapus pesan adalah kehilangan data yang
             // tak terlihat. Baris ledger sengaja juga TIDAK dilepas (di atas),
             // jadi purge akun / sweeper masih bisa menemukan blob yang gagal
             // dihapus ini; jangan mengandalkan lifecycle rule bucket.
             return res.status(500).json({ error: 'Failed to delete file from storage' });
          }
       }
    }

    // Baris pesan dihapus setelah file berhasil (atau tidak ada file). Jika
    // baris sudah hilang karena sweeper (P2025), jawab sukses: ciphertext-nya
    // memang sudah tidak ada dan file sudah bersih.
    try {
      await prisma.message.delete({ where: { id: messageId } });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2025') {
        console.error('[Messages] Failed to delete message:', e);
        return res.status(500).json({ error: 'Failed to delete message' });
      }
    }

    // Beritahu sukses, tidak peduli apakah pesan ada di DB server atau tidak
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
    const reader = await requireConversationToken(req)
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
    const reader = await requireConversationToken(req)
    assertConversationMatches(reader, conversationId)

    // Cursor = `seq`, a monotonic column. `createdAt` is bucketed (15 min) and
    // `id` is a random uuid, so a (createdAt, id) cursor could skip a batch that
    // landed in the same bucket with a smaller id. A `gte` on the bucket is not
    // the answer either: a bucket with more than one page would stall.
    const afterRaw = typeof req.query.after === 'string' ? req.query.after : ''
    const after = /^\d+$/.test(afterRaw) ? BigInt(afterRaw) : null
    const cursor = after === null ? {} : { seq: { gt: after } }

    // A cold read (no cursor) starts at the NEWEST page. Cursor pages run
    // ascending, so starting from the oldest row of a busy group filled every
    // page with two-week-old receipts and never reached today's message.
    // Receipts older than the newest page are not fetched: a tick for a
    // long-gone message is worth less than the traffic it would cost, and the
    // next sync continues forward from the cursor.
    const newestFirst = after === null
    const batches = await prisma.receiptBatch.findMany({
      where: {
        conversationId,
        expiresAt: { gt: new Date() },
        ...cursor,
      },
      orderBy: { seq: newestFirst ? 'desc' : 'asc' },
      take: MAX_RECEIPTS_PAGE,
      select: { id: true, seq: true, ciphertext: true, createdAt: true },
    })
    // The client expects ascending order and applies the last row as its cursor.
    if (newestFirst) batches.reverse()

    const last = batches[batches.length - 1]
    res.json({
      batches: batches.map((batch) => ({
        id: batch.id,
        seq: batch.seq.toString(),
        ciphertext: batch.ciphertext,
        createdAt: batch.createdAt.toISOString(),
      })),
      nextCursor: !newestFirst && batches.length === MAX_RECEIPTS_PAGE && last
        ? { after: last.seq.toString() }
        : null,
    })
  } catch (error) {
    next(error)
  }
})

export default router