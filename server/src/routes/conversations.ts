import { Router } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { ApiError } from '../utils/errors.js'
import { zodValidate } from '../utils/validate.js'
import { emitEventToUsers, emitEventToUser } from '../network/redisBridge.js'
import { redisClient } from '../lib/redis.js'
import { hoistConvoKeys, toConversation, asConversationId, asUserId, type RawConversationData, type HoistedConversation } from '../utils/mappers.js'
import { hashCredentialToken } from '../utils/atRestSecrets.js'
// [docs/37 §37.3.1] Epoch + TTL token grup; rotasi memakai helper yang sama
// dengan `POST /api/groups/:id/epoch` supaya semantiknya tidak bercabang.
import { groupTokenExpiry, newOpaqueToken, rotateGroupToken, type GroupTokenDb } from '../utils/groupTokens.js'
import {
  authorizeMemberMutation, authorizeMemberRemoval, authorizeMemberLeave, authorizeDetailsWrite,
  authorizeKeyRotation, authorizeGroupPurge, type GroupAccessDb,
} from '../utils/groupAccess.js'
// [docs/28 Tier 4] identitas at-rest: key Redis ber-tag + metadata grup tanpa userId penulis.
import { identityTag } from '../utils/redisIdentity.js'
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import {
  upsertMemberships, deleteMembership, removeMembershipAndNotify,
  type MembershipPrisma, type MembershipBatchPrisma
} from '../utils/routingIdentity.js'
import type { Conversation } from '@nyx/shared'
// [BUGFIX 2026-10-16] Skema body pembuatan percakapan dipindah ke
// `utils/conversationSchemas.ts`: `zodValidate` mengganti `req.body` dengan
// hasil parse, dan skema lokal (non-passthrough) di sini dulu membuang
// `adminSecretHash` sebelum handler membacanya → SETIAP pembuatan grup 400.
import {
  addParticipantsBodySchema,
  createConversationBodySchema,
  missingDeliveryTokens,
  removeParticipantBodySchema,
  updateConversationDetailsBodySchema,
} from '../utils/conversationSchemas.js'
// [AUDIT PASS 4 — N4-01] Jalur pembuatan satu-satunya penulis anchor
// `issuedByServer`, jadi `initialSession` divalidasi dengan aturan guard ratchet
// (cap, base64, dan pemilik perangkat harus peserta).
import {
  authorizeInitialSessionKeys,
  type SessionKeyRelayGuardDb,
} from '../utils/sessionKeyRelayGuard.js'
// [AUDIT P18-03] Baca metadata/pesan memakai bukti peserta server, bukan UUID.
import {
  canReadConversation,
  filterReadableConversations,
  type ReadableConversationDb,
  type ReadableConversationsDb,
} from '../utils/conversationParticipants.js'

const router: Router = Router()
router.use(requireAuth)

// [docs/30 WS-G(4) sisa] Jalur grup (anggota/leave/details/rotasi/purge) juga
// dipindah ke `utils/groupAccess.ts` — tes perilakunya di
// `tests/groupAccess.test.ts` mengunci urutan gate & kode status, bukan teks.
const groupDb = prisma as unknown as GroupAccessDb

// [AUDIT F-09] Batas jumlah id pada `GET /sync?ids=`.
// Tanpa cap, satu request bisa memaksa `IN` berisi puluhan ribu id; bentuk id
// juga divalidasi supaya nilai sampah tidak ikut ke query. Nilai di atas cap
// diabaikan (bukan error) — klien yang sah mengirim puluhan id, bukan ribuan.
export const MAX_SYNC_CONVERSATION_IDS = 200;
const CONVERSATION_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** Parse + validasi + cap daftar id `?ids=a,b,c`. Pure, dipakaiunit test. */
export function parseSyncConversationIds(raw: unknown): string[] {
  const value = typeof raw === 'string' ? raw : '';
  if (!value) return [];
  const seen = new Set<string>();
  for (const part of value.split(',')) {
    const id = part.trim();
    if (!CONVERSATION_ID_SHAPE.test(id)) continue;
    seen.add(id);
    if (seen.size >= MAX_SYNC_CONVERSATION_IDS) break;
  }
  return Array.from(seen);
}

// GET conversations by IDs (Inbox sync for Opaque Mailbox)
// For new users with no local IDs, discovers conversations from UserHiddenConversation
// [docs/37 §37.3.3] Discovery token-first sudah PINDAH ke `POST /api/groups/sync`
// (anonim: token di body, tanpa JWT). Endpoint ini sekarang hanya mengembalikan
// percakapan berdasarkan **id eksplisit dari klien** (1:1/metadata) dan
// backfill SessionKey; header `X-Delivery-Tokens` dihapus total (hard cut)
// supaya tidak ada dua jalur discovery dengan jaminan privasi berbeda.
router.get('/sync', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    
    // [AUDIT F-09] cap + validasi bentuk id (lihat `parseSyncConversationIds`).
    const conversationIds = parseSyncConversationIds(req.query.ids);

    // [T3b TOKEN-FIRST] userId join DIHAPUS — membership tidak didiscovery
    // dari identitas akun. Backfill SessionKey (per-device, client-derived)
    // dipertahankan sebagai jalur pemulihan 1:1.
    let backfillIds: string[] = [];
    if (conversationIds.length === 0) {
      try {
        const userDevices = await prisma.device.findMany({
          where: { userId: req.user.id },
          select: { id: true }
        });
        const deviceIds = userDevices.map(d => d.id);
        if (deviceIds.length > 0) {
          const sessionKeys = await prisma.sessionKey.findMany({
            where: { deviceId: { in: deviceIds } },
            select: { conversationId: true },
            distinct: ['conversationId']
          });
          backfillIds = sessionKeys.map(sk => sk.conversationId);
        }
      } catch (e) {
        console.warn('[Sync] SessionKey backfill failed:', e);
      }
    }
    
    // Merge known IDs with discovered IDs + backfill, deduplicate
    const allIds = [...new Set([...conversationIds, ...backfillIds])];
    
    if (allIds.length === 0) return res.json([]);

    // [AUDIT P18-03] `/sync?ids=` tidak boleh menjadi bypass gate baca. Satu
    // saringan 4-query untuk seluruh daftar (bukan 3 query per id).
    const readable = await filterReadableConversations(
      prisma as unknown as ReadableConversationsDb,
      req.user.id,
      allIds,
    )
    const visibleIds = allIds.filter((id) => readable.includes(id))
    if (visibleIds.length === 0) return res.json([])

    const conversations = await prisma.conversation.findMany({
      where: {
        id: { in: visibleIds }
      },
      // [AUDIT F-09] `take` eksplisit — jangan biarkan IN besar tanpa batas hasil.
      take: MAX_SYNC_CONVERSATION_IDS,
      // [docs/28 Tier 2 — B3] `lastMessageAt` kini di-bucket (15 menit) → tie-break
      // deterministik supaya urutan daftar chat tidak flip saat seri bucket.
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }]
    })

    const safeConversations = conversations.map(c => {
       const conv = toConversation(hoistConvoKeys(c as RawConversationData));
       conv.participants = []; // Participants are stored locally in Opaque Mailbox
       return conv;
    });

    res.json(safeConversations.map(c => ({...c, unreadCount: 0})))
  } catch (error) {
    next(error)
  }
})

// CREATE a new conversation (Opaque Mailbox)
router.post('/', zodValidate({ body: createConversationBodySchema }), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const creatorId = req.user.id
    const { userIds, isGroup, encryptedMetadata, initialSession, deliveryTokens } = req.body as {
      userIds: string[]; isGroup?: boolean; encryptedMetadata?: string | null;
      initialSession?: { sessionId: string; initialKeysPerDevice: Record<string, string>; initiatorCiphertextsPerDevice: Record<string, string> };
      deliveryTokens?: Record<string, string>;
    }

    // Setiap peserta (termasuk pembuat) harus punya token; tanpa baris token,
    // penerima melihat grup tetapi tidak bisa membaca/sync (phantom member).
    const allUserIds = Array.from(new Set([...userIds, creatorId]))
    if (missingDeliveryTokens(allUserIds, deliveryTokens).length > 0) {
      return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' });
    }
    const deliveryTokenMap = deliveryTokens ?? {};

    // [AUDIT group quota] Validasi murah HARUS mendahului INCR: percobaan grup
    // yang cacat (mis. klien lupa adminSecretHash) tidak boleh memakan jatah
    // harian user yang belum terverifikasi.
    const rawAdminSecretHash = req.body.adminSecretHash;
    if (isGroup === true && typeof rawAdminSecretHash !== 'string') {
      return res.status(400).json({ error: 'adminSecretHash required for groups' });
    }
    const adminSecretHash = typeof rawAdminSecretHash === 'string' && isGroup === true
      ? rawAdminSecretHash
      : null;
    if (adminSecretHash !== null && !/^[a-f0-9]{64}$/.test(adminSecretHash)) {
      return res.status(400).json({ error: 'Invalid adminSecretHash format' });
    }

    const today = new Date().toISOString().split('T')[0];
    // INCR+EXPIRE atomik (Lua) — mencegah key hidup selamanya bila proses mati di antaranya
    const sandboxCount = Number(await redisClient.eval(`
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`, { keys: [`sandbox:newchat:${identityTag(creatorId)}:${today}`], arguments: ['86400'] }));

    const creator = await prisma.user.findUnique({ where: { id: creatorId }, select: { isVerified: true } });
    if (!creator?.isVerified && sandboxCount > 3) {
      return res.status(403).json({ error: 'SANDBOX_LIMIT: Unverified users can only create 3 new chats per day.' });
    }

    // [docs/28 Tier 0 — D3] Token grup tetap dibuat & dikirim ke pembuat (dia
    // menyimpannya di encryptedMetadata), tapi server HANYA menyimpan hash-nya
    // (pola adminSecretHash) — dump DB tidak bisa lagi dipakai untuk ikut bicara
    // di grup. Bandingkan lewat credentialTokenMatches (hash-only).
    const authSecret = newOpaqueToken();
    
    let newConversation;
    try {
      newConversation = await prisma.$transaction(async (tx) => {
        const convo = await tx.conversation.create({
          data: {
            isGroup: isGroup === true,
            // [docs/28 Tier 4] buang `senderId` (userId penulis) dari wrapper
            // metadata v2 — reader tidak memakainya.
            encryptedMetadata: isGroup ? sanitizeGroupMetadataBlob(encryptedMetadata) : null,
            authSecret: hashCredentialToken(authSecret),
            // [docs/37 §37.3.1] Era awal + TTL token grup. Grup lama tidak ada
            // (hard cut 2026-10-24) — tidak ada backfill yang perlu ditebak.
            groupEpoch: 0,
            groupTokenExpiresAt: isGroup === true ? groupTokenExpiry() : null,
            epochRotatedAt: isGroup === true ? new Date() : null,
            adminSecretHash,
            // [docs/28 Tier 4 / B3] createdAt grup dipotong 15 menit: presisi
            // penuh memberi urutan/tebakan kapan grup dibuat.
            createdAt: messageTimeBucket()
          }
        });

        if (initialSession) {
          // [AUDIT PASS 3 — N3-01] Baris ini ditulis SERVER di transaksi
          // pembuatan, dan ditandai `issuedByServer: true`: itulah bukti peserta
          // yang sah untuk ratchet client-driven.
          //
          // [AUDIT PASS 4 — N4-01] Karena itu jalur ini TIDAK boleh menerima
          // `deviceId` mentah dari klien: tanpa validasi, siapa pun bisa
          // mendaftarkan perangkat nyata milik orang lain ke percakapan yang ia
          // buat (tanpa notifikasi) dan menjadikannya "peserta terbukti".
          // Validator-nya sama dengan guard ratchet: cap 500, base64 ≤8 KB,
          // duplikat digabung, dan pemilik setiap perangkat harus ada di
          // `allUserIds` (userIds ∪ pembuat).
          const { sessionId, initialKeysPerDevice, initiatorCiphertextsPerDevice } = initialSession;
          const authorized = await authorizeInitialSessionKeys(
            tx as unknown as SessionKeyRelayGuardDb,
            {
              allowedUserIds: allUserIds,
              initialKeysPerDevice,
              initiatorCiphertextsPerDevice,
            },
          )
          if (!authorized.ok) {
            throw new ApiError(authorized.status, authorized.error)
          }
          await tx.sessionKey.createMany({
            data: authorized.entries.map((entry) => ({
              conversationId: convo.id,
              deviceId: entry.deviceId,
              sessionId,
              encryptedKey: Buffer.from(entry.encryptedKey, 'base64'),
              initiatorCiphertexts: entry.initiatorCiphertexts
                ? Buffer.from(entry.initiatorCiphertexts, 'base64')
                : null,
              issuedByServer: true,
            })),
          });
        }

        // [T3b TOKEN-FIRST] Baris keanggotaan ditulis di transaksi yang sama
        // dengan conversation. Kegagalan tulis = seluruh pembuatan gagal; jangan
        // pernah mengembalikan 201 untuk anggota yang tidak bisa membaca grup.
        // Batch (findMany + createMany) supaya 500 anggota tidak menembus timeout
        // transaksi interaktif Prisma.
        await upsertMemberships(
          tx as unknown as MembershipBatchPrisma,
          convo.id,
          allUserIds.map((uid) => ({
            userId: uid,
            token: deliveryTokenMap[uid]!,
            tokenEpoch: convo.groupEpoch ?? 0,
          })),
        )
        return convo;
      });
    } catch (dbError) {
      if (!creator?.isVerified) {
        try { await redisClient.decr(`sandbox:newchat:${identityTag(creatorId)}:${today}`); } catch (_e) { }
      }
      throw dbError;
    }

    const safeConversation = toConversation(hoistConvoKeys(newConversation as RawConversationData)) as Conversation;
    safeConversation.participants = []; 
    safeConversation.authSecret = authSecret; // Sharing with creator so they can put it in encryptedMetadata

    // PUSH creation event to userIds passed in the body
    await emitEventToUsers(allUserIds.filter(uid => uid !== creatorId), 'conversation:new', safeConversation);

    res.status(201).json({ ...safeConversation, unreadCount: 0 })
  } catch (error) {
    next(error)
  }
})

// GET a single conversation by ID
router.get('/:id', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')

    // [AUDIT P18-03] Bukti peserta sebelum metadata dikirim; 404 agar
    // non-peserta tidak mendapat oracle keberadaan.
    const canRead = await canReadConversation(
      prisma as unknown as ReadableConversationDb,
      req.params.id,
      req.user.id,
    )
    if (!canRead) return res.status(404).json({ error: 'Conversation not found' })

    const conversation = await prisma.conversation.findUnique({
      where: { id: req.params.id }
    })

    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    const safeConversation = toConversation(hoistConvoKeys(conversation as RawConversationData));
    safeConversation.participants = [];
    res.json(safeConversation)
  } catch (error) {
    next(error)
  }
})

// UPDATE group conversation details (Opaque)
router.put('/:id/details', zodValidate({ body: updateConversationDetailsBodySchema }), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params as { id: string }
    const { encryptedMetadata } = req.body

    // [docs/30 WS-G(4)] Gate token grup + capability admin (urutan & kode status
    // sama seperti sebelumnya; lihat `authorizeDetailsWrite`).
    const accessGate = await authorizeDetailsWrite(groupDb, id, req.headers as Record<string, unknown>)
    if (!accessGate.ok) return res.status(accessGate.status).json({ error: accessGate.error })

    // [docs/28 Tier 4] sanitasi SEBELUM simpan supaya blob (dan event relay) bebas userId penulis.
    const sanitizedMetadata = sanitizeGroupMetadataBlob(encryptedMetadata)
    const updatedConversation = await prisma.conversation.update({ where: { id }, data: { encryptedMetadata: sanitizedMetadata } })
    // Opaque Mailbox: notify explicit targetRecipients passed from client
    const targetRecipients = req.body?.targetRecipients as string[] | undefined;
    if (Array.isArray(targetRecipients) && targetRecipients.length > 0) {
      await emitEventToUsers(targetRecipients, 'conversation:updated', { id: asConversationId(id), encryptedMetadata: updatedConversation.encryptedMetadata ?? undefined });
    }
    // [AUDIT 2026-12-08] Reply with the client shape, not the raw row: the
    // Prisma record also carries `authSecret` and `adminSecretHash` (the group
    // token / admin capability hashes the server promises to only ever store)
    // plus internal rotation columns. Same mapper as the other conversation
    // routes; no participant roster is exposed here.
    const safeConversation = toConversation(hoistConvoKeys(updatedConversation as RawConversationData));
    safeConversation.participants = [];
    res.json(safeConversation)
  } catch (error) {
    next(error)
  }
})

// OPAQUE MAILBOX: Member management is handled P2P by clients via encrypted messages.
// These endpoints now just broadcast the intent to the room.

router.post('/:id/participants', zodValidate({ body: addParticipantsBodySchema }), async (req, res, next) => {
  const { id: conversationId } = req.params as { id: string };
  const { userIds, deliveryTokens } = req.body as {
    userIds: string[];
    deliveryTokens?: Record<string, string>;
  };
  const requestedUserIds = Array.from(new Set(userIds));

  // [docs/30 WS-G(4)] 404 conversation hilang → 403 tanpa/salah X-Group-Token.
  const memberGate = await authorizeMemberMutation(groupDb, conversationId, req.headers as Record<string, unknown>);
  if (!memberGate.ok) return res.status(memberGate.status).json({ error: memberGate.error });

  // Jangan 201 + event untuk user yang tidak punya baris token: klien akan
  // menampilkan anggota yang tidak bisa membaca/sync grup.
  if (missingDeliveryTokens(requestedUserIds, deliveryTokens).length > 0) {
    return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' });
  }
  const deliveryTokenMap = deliveryTokens!;
  // [BUGFIX 2026-10-01] JANGAN pass record parsial (select: authSecret saja) ke
  // toConversation — Date.toISOString(undefined) meledak "Invalid time value"
  // → 500 saat add participant. Broadcast pakai payload minimal (Opaque
  // Mailbox: klien mengisi roster dari metadata terenkripsi) + sertakan
  // encryptedMetadata TERKINI agar anggota baru langsung bisa decrypt tanpa
  // fetch ulang (dulu kosong → "Unknown Group" sampai offline sync).
  const currentConv = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { encryptedMetadata: true, groupEpoch: true } });
  const safeConv = toConversation({ id: conversationId, isGroup: true, encryptedMetadata: currentConv?.encryptedMetadata ?? undefined, createdAt: new Date(), updatedAt: new Date() } as unknown as HoistedConversation);
  safeConv.participants = [];

  // [T3b TOKEN-FIRST] Membership rows for the NEW members: token-keyed
  // (inviter-issued), userId routing-only. Same contract as POST /conversations.
  // [AUDIT token overwrite] `createOnly` WAJIB: token yang dikirim ke endpoint
  // invite hanya boleh membuat baris baru, bukan mengganti token anggota yang
  // sudah ada. Tanpa ini satu anggota bisa memutus sync/mailbox anggota lain.
  // Transaksi membuat semua baris baru commit bersama; kegagalan = 503, bukan
  // 201 yang menyembunyikan anggota tanpa akses. Batch memakai satu findMany +
  // satu createMany, bukan dua query per anggota (timeout 500 anggota).
  try {
    await prisma.$transaction(async (tx) => {
      await upsertMemberships(
        tx as unknown as MembershipBatchPrisma,
        conversationId,
        requestedUserIds.map((uid) => ({
          userId: uid,
          token: deliveryTokenMap[uid]!,
          tokenEpoch: currentConv?.groupEpoch ?? 0,
        })),
        { createOnly: true },
      );
    });
  } catch (error) {
    console.error('[OpaqueMailbox] Failed to write participant memberships:', error);
    throw new ApiError(503, 'PARTICIPANT_MEMBERSHIP_UNAVAILABLE');
  }

  for (const uid of requestedUserIds) {
      await emitEventToUser(uid, 'conversation:new', safeConv);
  }
  
  // Opaque Mailbox: notify explicit targetRecipients passed from client
  const addRecipients = req.body?.targetRecipients as string[] | undefined;
  if (Array.isArray(addRecipients) && addRecipients.length > 0) {
    await emitEventToUsers(addRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
  }
  res.status(201).json([]);
});

router.delete('/:id/participants/:userId', zodValidate({ body: removeParticipantBodySchema }), async (req, res, next) => {
  const { id: conversationId, userId } = req.params as { id: string; userId: string };

  // [docs/30 WS-G(4)] Kick = pencabutan akses, bukan sekadar mutasi anggota:
  // hanya capability admin, dan token grup dirotasi agar anggota yang dikeluarkan
  // tidak bisa memakai token lama untuk add/kick/mutasi.
  const kickGate = await authorizeMemberRemoval(groupDb, conversationId, req.headers as Record<string, unknown>);
  if (!kickGate.ok) return res.status(kickGate.status).json({ error: kickGate.error });

  // Opaque Mailbox: notify explicit targetRecipients passed from client
  // [E2E groupLifecycle 2026-11-05] DELETE tanpa body membuat `req.body`
  // undefined; akses properti langsung = TypeError → 500 pada kick yang sah.
  const removeRecipients = req.body?.targetRecipients as string[] | undefined;
  // [T3b + docs/37 §37.3.4] Revocation dua lapis dalam SATU transaksi:
  // (1) baris member token target dihapus → sync/routing langsung mati;
  // (2) epoch grup naik + token grup dirotasi → token era lama tidak sah lagi
  // untuk mutasi, tanpa perlu menyentuh baris anggota lain.
  const rotated = await prisma.$transaction(async (tx) => {
    const next = await rotateGroupToken(tx as unknown as GroupTokenDb, conversationId);
    await deleteMembership(tx as unknown as MembershipPrisma, { userId, conversationId });
    return next;
  });
  // Event removal baru setelah baris benar-benar terhapus + token dirotasi;
  // kalau transaksi gagal, klien tidak boleh melihat "removed" palsu.
  if (Array.isArray(removeRecipients) && removeRecipients.length > 0) {
    await emitEventToUsers(removeRecipients, 'conversation:participant_removed', { conversationId: asConversationId(conversationId), userId: asUserId(userId) });
    await emitEventToUsers(removeRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
  }
  // [BUGFIX 2026-10-18] Kick ≠ hapus permanen. `reason: 'removed'` memberi tahu
  // klien bahwa riwayat lokal (pesan + kunci era) HARUS dipertahankan: klien
  // lama mengabaikan field ini (perilaku lama), klien baru menyembunyikan chat
  // tetapi menyimpan riwayatnya supaya bisa dibaca lagi setelah di-add ulang.
  await emitEventToUser(userId, 'conversation:deleted', {
    id: asConversationId(conversationId),
    reason: 'removed',
  });
  // Caller (admin) must put this into re-encrypted metadata; clients that ignore
  // it cannot mutate with the old token (`authSecret` = token mentah baru).
  res.json({ authSecret: rotated.token, epoch: rotated.epoch, expiresAt: rotated.expiresAt.toISOString() });
});

router.delete('/:id/leave', async (req, res, next) => {
  const { id: conversationId } = req.params;
  const userId = req.user!.id;

  // [BUGFIX 2026-10-02 — LEAVE TANPA METADATA, dipertahankan] Anggota yang
  // metadata-nya belum ter-decrypt tidak punya authSecret (authSecret hidup di
  // dalam metadata) → sebelumnya leave SELALU 403. Jalur kedua: baris
  // delivery-token milik user sendiri (lihat `authorizeMemberLeave`).
  const leaveGate = await authorizeMemberLeave(groupDb, conversationId, req.headers as Record<string, unknown>, userId);
  if (!leaveGate.ok) return res.status(leaveGate.status).json({ error: leaveGate.error });

  // Opaque Mailbox: notify explicit targetRecipients passed from client. Event
  // dikirim SETELAH baris terhapus — kegagalan delete tidak boleh terlihat
  // seperti leave yang sukses di klien lain.
  const leaveRecipients = req.body?.targetRecipients as string[] | undefined;
  // [T3b] Leave = revoke own delivery token.
  // [BUG 2026-11-10] Dulu fire-and-forget: 204 dikirim sebelum baris keanggotaan
  // benar-benar terhapus. Pemanggil (klien, dan E2E groupLifecycle) langsung
  // memanggil purge, yang menghitung baris `userHiddenConversation` — masih ada
  // → 409 MEMBERS_REMAIN padahal semua anggota sudah keluar (run 42784148182).
  // 204 sekarang berarti baris sudah benar-benar hilang.
  await removeMembershipAndNotify(
    prisma as unknown as MembershipPrisma,
    { userId, conversationId },
    async () => {
      if (Array.isArray(leaveRecipients) && leaveRecipients.length > 0) {
        await emitEventToUsers(leaveRecipients, 'conversation:participant_removed', { conversationId: asConversationId(conversationId), userId: asUserId(userId) });
        await emitEventToUsers(leaveRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
      }
    },
  );
  res.status(204).end();
});

// [26.9 SOLO-LEAVE] DELETE grup PERMANEN — hanya diizinkan bila TIDAK ADA
// anggota tersisa (guard: nol delivery token). Client memanggil ini SETELAH
// /leave sukses (leave menghapus row token milik sendiri). Anggota lain yang
// masih punya delivery token membuat endpoint ini menolak (409) — grup tidak
// bisa dihancurkan di belakang punggung anggota aktif. Sisanya cascade
// (messages, sessionKeys, hiddenBy).
router.delete('/:id/group', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    // [26.9 RBAC] Purge grup permanen = operasi admin; urutan gate (404 → 400 →
    // 403 token → admin → 409 MEMBERS_REMAIN) diuji di `tests/groupAccess.test.ts`.
    const purgeGate = await authorizeGroupPurge(groupDb, id, req.headers as Record<string, unknown>)
    if (!purgeGate.ok) return res.status(purgeGate.status).json({ error: purgeGate.error })

    await prisma.conversation.delete({ where: { id } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

// DELETE a conversation (Hidden locally)
router.delete('/:id', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params
    const userId = req.user.id
    
    // [BUGFIX 2026-10-18] Hapus lokal (hide) = pengguna memang membuang chat;
    // client boleh membersihkan riwayat + kuncinya.
    await emitEventToUser(userId, 'conversation:deleted', {
      id: asConversationId(id),
      reason: 'hidden',
    });
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

// PIN conversation (Handled locally in Opaque Mailbox)
router.post('/:id/pin', async (req, res, next) => {
    res.json({ isPinned: true }); 
})

// ROTATE group key (Update updatedAt)
router.post('/:id/key-rotation', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    // [26.9 RBAC] Rotasi kunci = operasi admin (non-admin tetap bisa lazy-rotate
    // lokal via ensureGroupSession saat kirim pesan — endpoint ini hanya untuk
    // rotasi AKTIF oleh pengelola grup).
    const rotateGate = await authorizeKeyRotation(groupDb, id, req.headers as Record<string, unknown>)
    if (!rotateGate.ok) return res.status(rotateGate.status).json({ error: rotateGate.error })

    const updatedConversation = await prisma.conversation.update({
      where: { id },
      data: { updatedAt: new Date() }
    })

    const safeConv = toConversation(hoistConvoKeys(updatedConversation as RawConversationData));
    safeConv.participants = [];
    res.json({ 
        success: true, 
        message: 'Key rotation recorded successfully', 
        conversation: safeConv 
    })
  } catch (error) { next(error) }
})

export default router
