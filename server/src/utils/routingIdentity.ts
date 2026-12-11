// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 Tier 1.2 — D2 lanjutan] Routing identity untuk `UserHiddenConversation`.
 *
 * Kolom `UserHiddenConversation.userId` menyimpan **userId asli** setiap anggota
 * yang mengirim delivery token. Server memang hanya memakainya untuk routing
 * (push, sweeper, broadcast profil, kick/leave) — bukan untuk discovery — tetapi
 * di dalam DUMP ia adalah daftar keanggotaan: siapa ada di grup mana, kapan.
 *
 * Perbaikan: nilainya di-**seal** (AEAD deterministik dengan kunci dari
 * `NYX_AT_REST_PEPPER`). Konsekuensi:
 *   - server tetap bisa membacanya kembali (routing jalan seperti sebelumnya),
 *   - dump DB saja tidak membuka keanggotaan (butuh pepper),
 *   - deterministik → lookup/upsert tetap bisa memakai indeks `[userId, conversationId]`,
 *   - berbeda antar nilai → tidak ada hash yang bisa dibalik/dienumerasi.
 *
 * Semua penulisan wajib lewat `upsertMembership`/`deleteMembership` di file ini
 * supaya sealing konsisten.
 */

import { conversationScopedTag, openAtRest, sealAtRest } from './atRestSecrets.js'
import { evaluateMemberToken, hashGroupToken, memberTokenExpiry } from './groupTokens.js'

/** Nilai kanonik untuk kolom routing (deterministik, kunci seal aktif). */
export function routingIdentity(userId: string): Promise<string> {
  return sealAtRest(userId)
}

/**
 * Nilai lookup kanonik — SATU nilai (kunci aktif), bukan daftar kandidat.
 *
 * [docs/43 §43.3.3] Sejak format at-rest tunggal, tidak ada lagi baris dengan
 * kunci lama yang perlu dicari. Array dipertahankan hanya karena pemanggil
 * memakai bentuk query `{ in: … }`; isinya selalu satu nilai.
 */
export async function routingCandidates(userId: string): Promise<string[]> {
  return [await routingIdentity(userId)]
}

/**
 * Terima nilai ter-seal dan kembalikan userId asli. Null bila kosong/rusak.
 * [2026-10 legacy purge] Fallback plaintext dibuang.
 */
export async function resolveRoutingUser(stored: string | null | undefined): Promise<string | null> {
  if (!stored) return null
  return openAtRest(stored)
}

/**
 * Bentuk minimal klien Prisma (metode bergaya `method()`, jadi bivarian →
 * PrismaClient asli tetap assignable lewat cast di call site).
 */
/**
 * Opaque per-membership tag (docs/44 §44.16.3). It is the same peppered
 * conversation-scoped tag the receipt/view-once readers already derive, so a
 * token request and an account request for the same member name one value.
 * Never sent to a client.
 */
function readerTagFor(conversationId: string, userId: string): string {
  return conversationScopedTag(conversationId, userId);
}

export interface MembershipPrisma extends MembershipLookup {
  userHiddenConversation: MembershipLookup['userHiddenConversation'] & {
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
    create(args: {
      data: {
        userId: string
        conversationId: string
        tokenHash: string
        tokenEpoch: number
        readerTag: string
        expiresAt: Date
      };
    }): Promise<unknown>;
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  };
}

/**
 * Bagian minimal yang dibutuhkan pembacaan keanggotaan (tanpa tulis).
 * Dipisah supaya jalur otorisasi (`utils/groupAccess.ts`) bisa memakai helper
 * yang sama tanpa harus menerima kontrak tulis — satu implementasi pencarian
 * nilai routing ter-seal untuk semua pemanggil.
 */
export interface MembershipLookup {
  userHiddenConversation: {
    findFirst(args: {
      where: Record<string, unknown>;
      select: { id?: boolean; tokenHash?: boolean; tokenEpoch?: boolean; expiresAt?: boolean };
    }): Promise<{ id?: string; tokenHash?: string; tokenEpoch?: number; expiresAt?: Date } | null>;
  };
}

/** Prisma minimal untuk penulisan keanggotaan batch (satu findMany + bulk writes). */
export interface MembershipBatchPrisma extends MembershipPrisma {
  userHiddenConversation: MembershipPrisma['userHiddenConversation'] & {
    findMany(args: {
      where: Record<string, unknown>;
      select: { id: true; userId: true; tokenHash: true };
    }): Promise<Array<{ id: string; userId: string | null; tokenHash: string }>>;
    createMany(args: {
      data: Array<{
        userId: string;
        conversationId: string;
        tokenHash: string;
        tokenEpoch: number;
        readerTag: string;
        expiresAt: Date;
      }>;
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
    updateMany(args: {
      where: { id: { in: string[] } };
      data: { expiresAt: Date };
    }): Promise<{ count: number }>;
  };
}

/**
 * [docs/44 §44.16] A member registers a token it minted itself.
 *
 * Groups keep creator-issued tokens (they travel inside the encrypted
 * metadata), but a 1:1 conversation has no metadata channel, so each side
 * mints its own token and enrolls the hash here once. The call is
 * account-authenticated, which is the only point where the server learns the
 * (account, conversation) pair — the same pair it already learns when the
 * conversation is created.
 *
 * The epoch is left untouched: a group client that enrolled itself would
 * otherwise diverge from the epoch inside its metadata. Returns `null` when
 * the caller holds no membership row, so the route can answer 404.
 */
export interface MembershipTokenEnrollDb {
  userHiddenConversation: {
    findFirst(args: {
      where: { conversationId: string; userId: { in: string[] } }
      select: {
        id: true
        tokenEpoch: true
        conversation?: { select: { groupState: { select: { conversationId: true } } } }
      }
    }): Promise<{
      id: string
      tokenEpoch: number
      conversation?: { groupState: { conversationId: string } | null } | null
    } | null>
    update(args: {
      where: { id: string }
      data: { tokenHash: string; expiresAt: Date }
    }): Promise<unknown>
  }
}

/** Current epoch of the caller's membership; used by the client to sign. */
export async function membershipTokenEpoch(
  prisma: MembershipTokenEnrollDb,
  input: { userId: string; conversationId: string },
): Promise<{ tokenEpoch: number } | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenEpoch: true },
  })
  return existing ? { tokenEpoch: existing.tokenEpoch } : null
}

export async function enrollMembershipToken(
  prisma: MembershipTokenEnrollDb,
  input: { userId: string; conversationId: string; token: string },
): Promise<{ tokenEpoch: number; isGroup: boolean } | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenEpoch: true, conversation: { select: { groupState: { select: { conversationId: true } } } } },
  })
  if (!existing?.id) return null
  const isGroup = existing.conversation?.groupState != null

  // A group token is creator-issued inside the encrypted metadata. Replacing
  // the row hash with a self-minted token would make the member's own metadata
  // token stop resolving, so the route must reject it (the caller returns 409).
  if (isGroup) return { tokenEpoch: existing.tokenEpoch, isGroup: true }

  await prisma.userHiddenConversation.update({
    where: { id: existing.id },
    data: { tokenHash: hashGroupToken(input.token), expiresAt: memberTokenExpiry() },
  })
  return { tokenEpoch: existing.tokenEpoch, isGroup: false }
}

/**
 * [review 2026-12-11] Revoke every conversation token of an account.
 *
 * `logout-all` cannot reach a REST request that carries no account credential,
 * so it bumps the epoch of every membership row instead. A device that still
 * holds a sealed token now answers `TOKEN_EPOCH_STALE` and can only recover
 * through the account-authenticated epoch lookup; a revoked device has no JWT
 * and stays locked out. Devices that are still signed in re-sync on their next
 * request.
 */
export interface MembershipRevokeDb {
  userHiddenConversation: {
    updateMany(args: {
      where: { userId: { in: string[] } };
      data: { tokenEpoch: { increment: number } };
    }): Promise<{ count: number }>;
  };
}

export async function revokeConversationTokens(
  prisma: MembershipRevokeDb,
  userId: string,
): Promise<number> {
  const candidates = await routingCandidates(userId)
  const result = await prisma.userHiddenConversation.updateMany({
    where: { userId: { in: candidates } },
    data: { tokenEpoch: { increment: 1 } },
  })
  return result.count
}

/**
 * Upsert baris keanggotaan (conversation + member token) untuk seorang user.
 *
 * [docs/37 §37.3.1] Token mentah TIDAK disimpan: yang ditulis hanya
 * `tokenHash` (SHA-256) + epoch + expiry. Pemanggil tetap mengirim token mentah
 * karena token itu dipegang klien, tapi nilai DB tidak bisa dipakai ulang
 * untuk ikut sync (dump DB saja tidak cukup).
 *
 * Memakai findFirst + nilai kanonik (bukan upsert compound-unique) supaya baris
 * yang sudah ada ter-upgrade di tempat, bukan bikin duplikat — `tokenHash`
 * unik, jadi duplikat akan gagal tanpa jejak yang jelas.
 *
 * `createOnly` dipakai jalur pesan: `targetDeliveryTokens` dari klien adalah
 * undangan untuk anggota baru, **bukan** otoritas rotasi token. Tanpa flag ini
 * pengirim mana pun (atau klien dengan state epoch lama) bisa menimpa token
 * anggota lain dan mengeluarkannya dari sync/mailbox grup.
 */
export async function upsertMembership(
  prisma: MembershipPrisma,
  input: {
    userId: string
    conversationId: string
    token: string
    tokenEpoch?: number
    expiresAt?: Date
    createOnly?: boolean
  }
): Promise<void> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenHash: true },
  })

  const tokenHash = hashGroupToken(input.token)
  const tokenEpoch = input.tokenEpoch ?? 0
  const expiresAt = input.expiresAt ?? memberTokenExpiry()

  if (existing?.id) {
    if (input.createOnly) {
      // Token pesan tidak boleh mengganti token anggota. Tetapi token yang
      // SAMA tetap harus memperpanjang expiry, kalau tidak anggota yang lama
      // offline kehilangan grup walau grupnya aktif (sliding member token).
      if (existing.tokenHash === tokenHash) {
        await prisma.userHiddenConversation.update({
          where: { id: existing.id },
          data: { expiresAt, readerTag: readerTagFor(input.conversationId, input.userId) },
        })
      }
      return
    }
    await prisma.userHiddenConversation.update({
      where: { id: existing.id },
      data: {
        tokenHash,
        tokenEpoch,
        expiresAt,
        readerTag: readerTagFor(input.conversationId, input.userId),
      },
    })
    return
  }

  await prisma.userHiddenConversation.create({
    data: {
      userId: candidates[0]!,
      conversationId: input.conversationId,
      tokenHash,
      tokenEpoch,
      readerTag: readerTagFor(input.conversationId, input.userId),
      expiresAt,
    },
  })
}

/**
 * Tulis banyak baris keanggotaan dengan beberapa query, bukan dua query per
 * anggota. Dipakai jalur create/invite supaya grup 500 anggota tidak menghabiskan
 * timeout transaksi interaktif Prisma (default 5 detik).
 *
 * Semantik `createOnly` sama dengan `upsertMembership`: token berbeda tidak
 * menimpa baris lama, token sama memperpanjang expiry; tanpa `createOnly` baris
 * lama dirotasi.
 */
export async function upsertMemberships(
  prisma: MembershipBatchPrisma,
  conversationId: string,
  inputs: Array<{ userId: string; token: string; tokenEpoch?: number }>,
  options: { createOnly?: boolean; expiresAt?: Date } = {}
): Promise<{ created: number; extended: number; updated: number; skipped: number }> {
  const expiresAt = options.expiresAt ?? memberTokenExpiry()
  const unique = new Map(inputs.map((input) => [input.userId, input]))
  const prepared = await Promise.all(Array.from(unique.values()).map(async (input) => ({
    ...input,
    candidates: await routingCandidates(input.userId),
    tokenHash: hashGroupToken(input.token),
  })))
  if (prepared.length === 0) return { created: 0, extended: 0, updated: 0, skipped: 0 }

  const existing = await prisma.userHiddenConversation.findMany({
    where: {
      conversationId,
      userId: { in: prepared.flatMap((item) => item.candidates) },
    },
    select: { id: true, userId: true, tokenHash: true },
  })
  const byRoutingId = new Map<string, { id: string; tokenHash: string }>()
  for (const row of existing) {
    if (row.userId) byRoutingId.set(row.userId, { id: row.id, tokenHash: row.tokenHash })
  }

  const toCreate: Array<{
    userId: string; conversationId: string; tokenHash: string; tokenEpoch: number;
    readerTag: string; expiresAt: Date;
  }> = []
  const extendIds: string[] = []
  const toRotate: Array<{ id: string; tokenHash: string; tokenEpoch: number; readerTag: string }> = []
  let skipped = 0

  for (const item of prepared) {
    const row = item.candidates.map((candidate) => byRoutingId.get(candidate)).find(Boolean)
    if (!row) {
      toCreate.push({
        userId: item.candidates[0]!,
        conversationId,
        tokenHash: item.tokenHash,
        tokenEpoch: item.tokenEpoch ?? 0,
        readerTag: readerTagFor(conversationId, item.userId),
        expiresAt,
      })
      continue
    }
    if (options.createOnly) {
      if (row.tokenHash === item.tokenHash) extendIds.push(row.id)
      else skipped += 1
      continue
    }
    toRotate.push({
      id: row.id,
      tokenHash: item.tokenHash,
      tokenEpoch: item.tokenEpoch ?? 0,
      readerTag: readerTagFor(conversationId, item.userId),
    })
  }

  if (toCreate.length > 0) {
    // Dua request paralel dapat sama-sama melihat "belum ada baris" lalu
    // mencoba membuat baris yang sama. Tanpa `skipDuplicates`, satu konflik
    // unik menggagalkan seluruh batch; dengan itu paritasnya kembali ke
    // `upsert` per anggota (yang juga idempoten).
    await prisma.userHiddenConversation.createMany({ data: toCreate, skipDuplicates: true })
  }
  if (extendIds.length > 0) {
    await prisma.userHiddenConversation.updateMany({
      where: { id: { in: extendIds } },
      data: { expiresAt },
    })
  }
  for (const row of toRotate) {
    await prisma.userHiddenConversation.update({
      where: { id: row.id },
      data: {
        tokenHash: row.tokenHash,
        tokenEpoch: row.tokenEpoch,
        expiresAt,
        readerTag: row.readerTag,
      },
    })
  }

  return { created: toCreate.length, extended: extendIds.length, updated: toRotate.length, skipped }
}

/**
 * [AUDIT 2026-10-31 — F-02] Saring daftar userId ke mereka yang benar-benar
 * punya baris keanggotaan pada conversation tersebut.
 *
 * Dipakai jalur realtime (`group:fulfilled_key` / `metadata:updated`) supaya
 * target notifikasi tidak bisa ditentukan bebas oleh klien. Satu query untuk
 * semua kandidat (bukan N query): nilai kolom ter-seal, jadi kandidat dihitung
 * dulu per user lalu diiris dengan baris yang dikembalikan.
 */
export interface ConversationMembershipLookup {
  userHiddenConversation: {
    findMany(args: {
      where: Record<string, unknown>;
      select: { userId?: boolean };
    }): Promise<Array<{ userId?: string | null }>>;
  };
}

export async function filterConversationMembers(
  prisma: ConversationMembershipLookup,
  conversationId: string,
  userIds: unknown[]
): Promise<string[]> {
  const wanted = Array.from(new Set(
    userIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64)
  ));
  if (wanted.length === 0) return [];

  const candidateToUser = new Map<string, string>();
  for (const userId of wanted) {
    for (const candidate of await routingCandidates(userId)) {
      candidateToUser.set(candidate, userId);
    }
  }
  if (candidateToUser.size === 0) return [];

  const rows = await prisma.userHiddenConversation.findMany({
    where: { conversationId, userId: { in: Array.from(candidateToUser.keys()) } },
    select: { userId: true },
  });

  const allowed = new Set<string>();
  for (const row of rows) {
    if (typeof row.userId !== 'string') continue;
    const userId = candidateToUser.get(row.userId) ?? await resolveRoutingUser(row.userId);
    if (userId && wanted.includes(userId)) allowed.add(userId);
  }
  return wanted.filter((userId) => allowed.has(userId));
}

/**
 * Cek kepemilikan baris keanggotaan (leave tanpa group token).
 *
 * [AUDIT PASS 2 — N-03] `requireFresh` menolak baris yang tokennya sudah mati:
 * epoch tidak cocok (kick/rotasi) atau kedaluwarsa melewati grace — aturan yang
 * sama dengan `/api/groups/*` (`evaluateMemberToken`). Dipakai gate tulis baris
 * SYSTEM supaya anggota lama yang barisnya belum di-GC tidak bisa menyisipkan
 * envelope kunci ke grup. Pembacaan "apakah baris ada" (leave) tetap memakai
 * mode lama supaya user dengan token basi masih bisa keluar.
 */
export async function findMembership(
  prisma: MembershipLookup,
  input: { userId: string; conversationId: string },
  options?: { requireFresh?: boolean; groupEpoch?: number }
): Promise<boolean> {
  const candidates = await routingCandidates(input.userId)
  const row = await prisma.userHiddenConversation.findFirst({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
    select: options?.requireFresh
      ? { id: true, tokenEpoch: true, expiresAt: true }
      : { id: true },
  })
  if (row === null) return false
  if (!options?.requireFresh) return true

  const tokenEpoch = row.tokenEpoch
  const expiresAt = row.expiresAt
  if (typeof tokenEpoch !== 'number' || !expiresAt) return false
  return evaluateMemberToken({ tokenEpoch, expiresAt }, options.groupEpoch ?? 0) !== 'stale'
}

/**
 * [docs/28 D8] Tag penulis `Story` — aliasi yang sama dengan routingIdentity
 * supaya niatnya terbaca di call site (seal deterministik, bisa dibalik server).
 */
export const storyAuthorTag = routingIdentity

/**
 * [docs/43 §43.3.3] Kandidat tag untuk `Story.authorTag` dan `BlockedUser`:
 * satu nilai deterministik dengan kunci aktif, sama seperti routing identity.
 */
export const tagCandidates = routingCandidates

/** [docs/28 D9] Tag identitas untuk kolom `blockerTag`/`blockedTag`. */
export const blockedUserTag = routingIdentity

/**
 * [docs/28 D2/D8/D9] Pembersihan eksplisit milik user pada tabel yang TIDAK
 * punya FK ke User (UserHiddenConversation, Story, BlockedUser). Dipakai saat
 * akun dihapus / dead man's switch — dulu bergantung pada `onDelete: Cascade`,
 * yang kini tidak ada (nilai kolomnya ter-seal, jadi FK tidak mungkin dipenuhi).
 */
export interface SealedOwnedRowsPrisma {
  userHiddenConversation: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  story: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  blockedUser: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
  // [AUDIT laporan] Reporter/reported tersimpan ter-seal (tanpa FK).
  report: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> };
}

export async function purgeSealedUserRows(
  prisma: SealedOwnedRowsPrisma,
  userId: string
): Promise<void> {
  // Satu daftar kandidat dipakai untuk semua kolom ter-seal (semua memakai
  // kunci seal yang sama), jadi rotasi key ring tidak meninggalkan baris yatim.
  const candidates = await routingCandidates(userId)
  await prisma.userHiddenConversation.deleteMany({ where: { userId: { in: candidates } } })
  await prisma.story.deleteMany({ where: { authorTag: { in: candidates } } })
  await prisma.blockedUser.deleteMany({
    where: { OR: [{ blockerTag: { in: candidates } }, { blockedTag: { in: candidates } }] },
  })
  // Laporan yang menyebut user ini (sebagai pelapor ATAU terlapor) ikut hilang:
  // detailnya sudah tidak bisa ditindak setelah akunnya tidak ada, dan menyimpan
  // pasangan ter-seal setelah penghapusan melanggar janji "hapus jejak".
  await prisma.report.deleteMany({
    where: { OR: [{ reporterSealed: { in: candidates } }, { reportedSealed: { in: candidates } }] },
  })
}

/** Revocation (kick/leave): hapus baris keanggotaan user pada conversation. */
export async function deleteMembership(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string }
): Promise<number> {
  const candidates = await routingCandidates(input.userId)
  const result = await prisma.userHiddenConversation.deleteMany({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
  })
  return result.count
}

/**
 * Hapus baris keanggotaan lalu jalankan notifikasi. Urutan ini disengaja:
 * kegagalan DB tidak boleh memberi tahu klien bahwa user sudah keluar padahal
 * barisnya masih memberi akses.
 */
export async function removeMembershipAndNotify(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string },
  notify: () => Promise<void>
): Promise<number> {
  const removed = await deleteMembership(prisma, input)
  await notify()
  return removed
}
