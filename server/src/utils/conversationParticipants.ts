// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT PASS 2 — REG-2/N-01/N-02] Bukti "orang ini peserta percakapan ITU",
 * diturunkan server, per percakapan.
 *
 * Percakapan 1:1 di NYX tidak punya roster apa pun di server: `Conversation`
 * tidak menyimpan peserta, `Message.senderId` NULL (sealed sender), dan baris
 * `UserHiddenConversation` hanya ditulis untuk penerima yang mengirim delivery
 * token — padahal klien TIDAK mengirim `targetDeliveryTokens` untuk 1:1
 * (`web/src/store/message.ts` hanya mengisinya untuk grup). Gate F-05/F-11 yang
 * memakai daftar peer global (`collectPresencePeers`) karena itu selalu kosong
 * untuk 1:1 dan untuk pembuat grup: typing mati dan pemulihan session key 1:1
 * ditolak dengan hening.
 *
 * Bukti yang BENAR-BENAR dipegang server per percakapan, berurutan dari yang
 * paling murah:
 *
 *   1. baris keanggotaan `UserHiddenConversation` (userId ter-seal) — anggota
 *      grup era token-first, juga penerima pesan grup yang membawa token;
 *   2. a `ReceiptBatch` row (docs/44 A) — `readerTag` is the server-derived
 *      opaque tag (`conversationScopedTag(conversationId, userId)`), so
 *      membership can be checked without storing a raw userId:
 *      `where: { conversationId, readerTag }`;
 *   3. `SessionKey` milik perangkat user itu pada percakapan tersebut
 *      (`where: { conversationId, device: { userId } }`) — ini yang membuat
 *      pemulihan kunci 1:1 bekerja walau penerima belum pernah mengirim receipt
 *      (kasus "B mengirim pesan pertama, A belum bisa dekripsi").
 *
 * Tidak satu pun berasal dari deklarasi klien, dan semuanya ter-scope ke
 * `conversationId` — sehingga event realtime tidak bisa dipakai menyemprot id
 * sembarang atau percakapan lain (N-02).
 *
 * CATATAN batas jujur: ini bukti keanggotaan, bukan bukti "pesan ini dikirim ke
 * dia". Untuk pesan view-once, daftar penerima kini dicatat di Redis
 * (docs/44 §44.7), jadi peserta yang tidak ada di daftar itu ditolak; pesan
 * yang daftarnya hilang (restart Redis) kembali ke bukti keanggotaan saja.
 */

import { conversationScopedTag } from './atRestSecrets.js'
import {
  filterConversationMembers,
  type ConversationMembershipLookup,
} from './routingIdentity.js'

/** Bentuk minimal klien Prisma untuk satu pencarian kepemilikan baris. */
export interface ParticipantRowLookup {
  findFirst(args: {
    where: Record<string, unknown>
    select: { id?: boolean }
  }): Promise<{ id?: string } | null>
}

export interface ConversationParticipantDb extends ConversationMembershipLookup {
  receiptBatch: ParticipantRowLookup
  sessionKey: ParticipantRowLookup
}

/** Klien Prisma minimal untuk gate baca satu percakapan. */
export interface ReadableConversationDb extends ConversationParticipantDb {
  conversation: {
    findUnique(args: {
      where: { id: string }
      select: { groupState?: { select: { conversationId: true } } }
    }): Promise<{ groupState?: { conversationId: string } | null } | null>
  }
}


/**
 * Batas pemeriksaan per-kandidat (2 query tiap kandidat). Target yang sudah
 * lolos lewat baris keanggotaan tidak terkena batas ini; sisanya hampir selalu
 * 1 id (typing 1:1, `requesterId` pada fulfill_response).
 */
export const MAX_PARTICIPANT_FALLBACK_CHECKS = 8

function isCandidate(userId: unknown): userId is string {
  return typeof userId === 'string' && userId.length > 0 && userId.length <= 64
}

/**
 * Bukti keanggotaan TANPA menelan galat DB.
 *
 * Dipakai saringan penerima jalur tulis: galat di sini harus MENGGAGALKAN
 * kirim. Dulu setiap galat runtuh menjadi `[]`, jadi pesan tetap tersimpan dan
 * dijawab sukses padahal nol penerima direlay — tidak ada jejak untuk debug.
 */
async function proveParticipant(
  db: ConversationParticipantDb,
  conversationId: string,
  userId: string
): Promise<boolean> {
  // 1. Baris keanggotaan (sealed userId, kandidat key ring).
  const membership = await filterConversationMembers(db, conversationId, [userId])
  if (membership.length > 0) return true

  // 2. A receipt batch from this user in this conversation (opaque server tag).
  const tag = conversationScopedTag(conversationId, userId)
  const receipt = await db.receiptBatch
    .findFirst({ where: { conversationId, readerTag: tag }, select: { id: true } })
  if (receipt !== null) return true

  // 3. Session key perangkat user ini pada percakapan tersebut.
  const sessionKey = await db.sessionKey
    .findFirst({ where: { conversationId, device: { userId } }, select: { id: true } })
  return sessionKey !== null
}

/**
 * Bukti keanggotaan untuk SATU user pada SATU percakapan.
 * Dipakai langsung oleh gate yang hanya punya satu kandidat
 * (`session:fulfill_response`, target notifikasi view-once).
 * Fail-closed: galat DB berarti "bukan peserta".
 */
export async function isConversationParticipant(
  db: ConversationParticipantDb,
  conversationId: string,
  userId: unknown
): Promise<boolean> {
  if (!isCandidate(userId) || !conversationId) return false
  return proveParticipant(db, conversationId, userId).catch(() => false)
}

/**
 * Saring daftar target ke peserta percakapan yang disebut payload.
 * Satu query untuk semua target yang punya baris keanggotaan (atau roster yang
 * sudah dibaca pemanggil), lalu fallback per-kandidat (dibatasi
 * `MAX_PARTICIPANT_FALLBACK_CHECKS`) untuk sisanya.
 *
 * Galat DB DIBIARKAN naik — lihat `proveParticipant`.
 */
export async function filterConversationParticipants(
  db: ConversationParticipantDb,
  conversationId: string,
  userIds: unknown[],
  provenMembers?: ReadonlySet<string>
): Promise<string[]> {
  const wanted = Array.from(new Set(userIds.filter(isCandidate)))
  if (wanted.length === 0 || !conversationId) return []

  const members = provenMembers
    ? new Set(wanted.filter((userId) => provenMembers.has(userId)))
    : new Set(await filterConversationMembers(db, conversationId, wanted))

  const remaining = wanted.filter((userId) => !members.has(userId))
  const checked = remaining.slice(0, MAX_PARTICIPANT_FALLBACK_CHECKS)
  if (checked.length < remaining.length) {
    // Dulu pemotongan ini HENING: penerima di luar batas dibuang tanpa jejak.
    // Sekarang terlihat di log (jumlah saja, tanpa identitas).
    console.warn(
      '[Authz] fallback peserta dipotong:',
      remaining.length - checked.length,
      'kandidat tidak diperiksa'
    )
  }

  const fallback = new Set<string>()
  await Promise.all(checked.map(async (userId) => {
    if (await proveParticipant(db, conversationId, userId)) fallback.add(userId)
  }))

  return wanted.filter((userId) => members.has(userId) || fallback.has(userId))
}

/**
 * Gate baca SATU percakapan.
 *
 * Grup wajib punya baris keanggotaan `UserHiddenConversation`: kick/leave
 * menghapus baris itu, sedangkan `SessionKey`/receipt TIDAK ikut terhapus —
 * kalau bukti fallback dipakai untuk grup, anggota yang sudah di-kick tetap
 * bisa membaca pesan baru. 1:1 tetap memakai tiga bukti
 * (`isConversationParticipant`) karena memang tidak punya roster.
 */
/** Petunjuk yang sudah dibaca pemanggil, untuk menghindari query yang sama dua kali. */
export interface ConversationAccessHints {
  /** `isGroup` yang sudah dibaca pemanggil (gate tidak perlu membaca Conversation lagi). */
  isGroup?: boolean
  /**
   * Roster yang sudah dibaca pemanggil untuk percakapan ini. Untuk grup, gate
   * memakainya langsung; untuk 1:1 tidak dipakai (bukti fallback tetap dicoba
   * karena 1:1 memang tidak punya roster).
   */
  members?: ReadonlySet<string>
}

export async function canReadConversation(
  db: ReadableConversationDb,
  conversationId: string,
  userId: unknown,
  hints: ConversationAccessHints = {}
): Promise<boolean> {
  if (!isCandidate(userId) || !conversationId) return false
  let isGroup = hints.isGroup
  if (isGroup === undefined) {
    const conversation = await db.conversation
      .findUnique({ where: { id: conversationId }, select: { groupState: { select: { conversationId: true } } } })
      .catch(() => null)
    if (!conversation) return false
    isGroup = conversation.groupState != null
  }
  if (isGroup === true) {
    if (hints.members) return hints.members.has(userId)
    const members = await filterConversationMembers(db, conversationId, [userId]).catch(() => [] as string[])
    return members.length > 0
  }
  return isConversationParticipant(db, conversationId, userId)
}

