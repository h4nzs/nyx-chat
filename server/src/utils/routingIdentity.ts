// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// userId is sealed with the pepper: a dump alone does not reveal membership.

import { conversationScopedTag, openAtRest, sealAtRest } from './atRestSecrets.js'
import { evaluateMemberToken, hashGroupToken, memberTokenExpiry } from './groupTokens.js'
import {
  deriveExpectedMailboxTag,
  deriveMailboxTagSeed,
  hashMailboxGrantForGrantToken,
  retainedHandleEpochs
} from './mailboxCredential.js'

const MAILBOX_GRANT_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

export function routingIdentity(userId: string): Promise<string> {
  return sealAtRest(userId)
}

export async function routingCandidates(userId: string): Promise<string[]> {
  return [await routingIdentity(userId)]
}

export async function resolveRoutingUser(
  stored: string | null | undefined
): Promise<string | null> {
  if (!stored) return null
  return openAtRest(stored)
}

function readerTagFor(conversationId: string, userId: string): string {
  return conversationScopedTag(conversationId, userId)
}

export interface MembershipPrisma extends MembershipLookup {
  userHiddenConversation: MembershipLookup['userHiddenConversation'] & {
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>
    create(args: {
      data: {
        userId: string
        conversationId: string
        tokenHash: string
        tokenEpoch: number
        readerTag: string
        verifiedByTarget?: boolean
        expiresAt: Date
        mailboxGrantHash?: string | null
        mailboxTagSeed?: string | null
      }
    }): Promise<unknown>
    findMany(args: {
      where: Record<string, unknown>
      select: {
        id?: true
        userId?: true
        tokenHash?: true
        mailboxGrantHash?: true
        mailboxTagSeed?: true
      }
    }): Promise<
      Array<{
        id?: string
        userId?: string | null
        tokenHash?: string
        mailboxGrantHash?: string | null
        mailboxTagSeed?: string | null
      }>
    >
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  mailboxGrant: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  mailboxCredential?: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  mailboxItem?: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

export interface MembershipLookup {
  userHiddenConversation: {
    findFirst(args: {
      where: Record<string, unknown>
      select: { id?: boolean; tokenHash?: boolean; tokenEpoch?: boolean; expiresAt?: boolean }
    }): Promise<{ id?: string; tokenHash?: string; tokenEpoch?: number; expiresAt?: Date } | null>
  }
}

export interface MembershipBatchPrisma extends MembershipPrisma {
  userHiddenConversation: MembershipPrisma['userHiddenConversation'] & {
    findMany(args: {
      where: Record<string, unknown>
      select: { id: true; userId: true; tokenHash: true; mailboxGrantHash?: true }
    }): Promise<
      Array<{
        id: string
        userId: string | null
        tokenHash: string
        mailboxGrantHash?: string | null
      }>
    >
    createMany(args: {
      data: Array<{
        userId: string
        conversationId: string
        tokenHash: string
        tokenEpoch: number
        readerTag: string
        verifiedByTarget?: boolean
        expiresAt: Date
        mailboxGrantHash?: string | null
        mailboxTagSeed?: string | null
      }>
      skipDuplicates?: boolean
    }): Promise<{ count: number }>
    updateMany(args: {
      where: { id: { in: string[] } }
      data: { expiresAt: Date; mailboxGrantHash?: string | null; mailboxTagSeed?: string | null }
    }): Promise<{ count: number }>
  }
}

export interface MembershipTokenEnrollDb {
  userHiddenConversation: {
    findFirst(args: {
      where: { conversationId: string; userId: { in: string[] } }
      select: {
        id?: true
        tokenEpoch?: true
        tokenHash?: true
        mailboxGrantHash?: true
        mailboxTagSeed?: true
        conversation?: { select: { groupState: { select: { conversationId: true } } } }
      }
    }): Promise<{
      id: string
      tokenEpoch: number
      tokenHash?: string
      mailboxGrantHash?: string | null
      mailboxTagSeed?: string | null
      conversation?: { groupState: { conversationId: string } | null } | null
    } | null>
    update(args: {
      where: { id: string }
      data: {
        tokenHash?: string
        expiresAt?: Date
        verifiedByTarget?: boolean
        mailboxGrantHash?: string | null
        mailboxTagSeed?: string | null
      }
    }): Promise<unknown>
  }
}

export async function membershipTokenEpoch(
  prisma: MembershipTokenEnrollDb,
  input: { userId: string; conversationId: string }
): Promise<{ tokenEpoch: number } | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenEpoch: true }
  })
  return existing ? { tokenEpoch: existing.tokenEpoch } : null
}

export async function enrollMembershipToken(
  prisma: MembershipTokenEnrollDb,
  input: {
    userId: string
    conversationId: string
    token: string
    mailboxGrantToken?: string
    mailboxTagToken?: string
  }
): Promise<{
  tokenEpoch: number
  isGroup: boolean
  verified: boolean
  mailboxGrantHash?: string | null
  mailboxTagSeed?: string | null
} | null> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: {
      id: true,
      tokenEpoch: true,
      tokenHash: true,
      mailboxGrantHash: true,
      mailboxTagSeed: true,
      conversation: { select: { groupState: { select: { conversationId: true } } } }
    }
  })
  if (!existing?.id) return null
  const isGroup = existing.conversation?.groupState != null

  // A group token is creator-issued; replacing the row hash with a self-minted token must be rejected.
  // Enrolling the given token proves the target holds it, not the inviter.
  if (isGroup) {
    if (hashGroupToken(input.token) !== existing.tokenHash) {
      return { tokenEpoch: existing.tokenEpoch, isGroup: true, verified: false }
    }
    // A member may rotate its own mailbox handle; proving the original group token keeps
    // the membership token creator-issued while the mailbox tag seed follows the new handle.
    const mailboxGrantHash =
      typeof input.mailboxGrantToken === 'string' &&
      MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxGrantToken)
        ? hashMailboxGrantForGrantToken(input.mailboxGrantToken)
        : (existing.mailboxGrantHash ?? null)
    const mailboxTagSeed =
      typeof input.mailboxTagToken === 'string' &&
      MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxTagToken)
        ? input.mailboxTagToken
        : deriveMailboxTagSeed(input.token)
    await prisma.userHiddenConversation.update({
      where: { id: existing.id },
      data: {
        verifiedByTarget: true,
        ...(mailboxGrantHash ? { mailboxGrantHash } : {}),
        mailboxTagSeed
      }
    })
    return {
      tokenEpoch: existing.tokenEpoch,
      isGroup: true,
      verified: true,
      mailboxGrantHash,
      mailboxTagSeed
    }
  }

  const directGrantHash =
    typeof input.mailboxGrantToken === 'string' &&
    MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxGrantToken)
      ? hashMailboxGrantForGrantToken(input.mailboxGrantToken)
      : (existing.mailboxGrantHash ?? null)
  const directTagSeed =
    typeof input.mailboxTagToken === 'string' &&
    MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxTagToken)
      ? input.mailboxTagToken
      : (existing.mailboxTagSeed ?? deriveMailboxTagSeed(input.token))
  await prisma.userHiddenConversation.update({
    where: { id: existing.id },
    data: {
      tokenHash: hashGroupToken(input.token),
      expiresAt: memberTokenExpiry(),
      verifiedByTarget: true,
      ...(directGrantHash ? { mailboxGrantHash: directGrantHash } : {}),
      mailboxTagSeed: directTagSeed
    }
  })
  return {
    tokenEpoch: existing.tokenEpoch,
    isGroup: false,
    verified: true,
    mailboxGrantHash: directGrantHash,
    mailboxTagSeed: directTagSeed
  }
}

export interface MailboxRevokePrisma {
  mailboxGrant?: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  mailboxCredential?: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  mailboxItem?: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

// Grants, credentials and items have no FK to the membership rows: revoke all three explicitly.
export async function revokeMailboxForRows(
  prisma: MailboxRevokePrisma,
  rows: ReadonlyArray<{ mailboxGrantHash?: string | null; mailboxTagSeed?: string | null }>,
  nowMs: number = Date.now(),
  options: { keepItems?: boolean } = {}
): Promise<void> {
  const grantHashes = rows
    .map((row) => row.mailboxGrantHash)
    .filter((hash): hash is string => typeof hash === 'string' && hash.length > 0)
  if (grantHashes.length > 0) {
    await prisma.mailboxGrant
      ?.deleteMany({ where: { tokenHash: { in: grantHashes } } })
      .catch(() => ({ count: 0 }))
  }
  const epochs = retainedHandleEpochs(nowMs)
  const tags = new Set<string>()
  for (const row of rows) {
    if (typeof row.mailboxTagSeed !== 'string' || row.mailboxTagSeed.length === 0) continue
    for (const epoch of epochs) {
      tags.add(deriveExpectedMailboxTag({ tagSeed: row.mailboxTagSeed, epoch }))
    }
  }
  if (tags.size === 0) return
  const tagList = [...tags]
  await prisma.mailboxCredential
    ?.deleteMany({ where: { tag: { in: tagList } } })
    .catch(() => ({ count: 0 }))
  if (options.keepItems === true) return
  await prisma.mailboxItem
    ?.deleteMany({ where: { recipientTag: { in: tagList } } })
    .catch(() => ({ count: 0 }))
}

// logout-all raises the epoch of 1:1 rows only; a group row's epoch belongs to the group key.
// Mailbox grants are deleted for every row so revocation does not wait for TTL expiry.
export interface MembershipRevokeDb extends MailboxRevokePrisma {
  userHiddenConversation: {
    findMany?(args: {
      where: Record<string, unknown>
      select: { mailboxGrantHash: true; mailboxTagSeed?: true }
    }): Promise<Array<{ mailboxGrantHash?: string | null; mailboxTagSeed?: string | null }>>
    updateMany(args: {
      where: Record<string, unknown>
      data: Record<string, unknown>
    }): Promise<{ count: number }>
  }
}

export async function revokeConversationTokens(
  prisma: MembershipRevokeDb,
  userId: string
): Promise<number> {
  const candidates = await routingCandidates(userId)
  const result = await prisma.userHiddenConversation.updateMany({
    where: {
      userId: { in: candidates },
      conversation: { groupState: { is: null } }
    },
    data: { tokenEpoch: { increment: 1 } }
  })
  const rows =
    (await prisma.userHiddenConversation
      .findMany?.({
        where: { userId: { in: candidates } },
        select: { mailboxGrantHash: true, mailboxTagSeed: true }
      })
      .catch(() => [])) ?? []
  // Logout keeps queued mailbox items: they must survive until the next login pulls them.
  await revokeMailboxForRows(prisma, rows, Date.now(), { keepItems: true })
  await prisma.userHiddenConversation
    .updateMany({
      where: { userId: { in: candidates }, mailboxGrantHash: { not: null } },
      data: { mailboxGrantHash: null }
    })
    .catch(() => ({ count: 0 }))
  return result.count
}

// Only tokenHash is stored; a dump cannot be replayed to join a sync.
export async function upsertMembership(
  prisma: MembershipPrisma,
  input: {
    userId: string
    conversationId: string
    token: string
    mailboxToken?: string
    mailboxGrantToken?: string
    tokenEpoch?: number
    expiresAt?: Date
    createOnly?: boolean
    verifiedByTarget?: boolean
  }
): Promise<void> {
  const candidates = await routingCandidates(input.userId)
  const existing = await prisma.userHiddenConversation.findFirst({
    where: { conversationId: input.conversationId, userId: { in: candidates } },
    select: { id: true, tokenHash: true }
  })

  const tokenHash = hashGroupToken(input.token)
  const mailboxTagSeed = deriveMailboxTagSeed(input.mailboxToken ?? input.token)
  const mailboxGrantHash =
    typeof input.mailboxGrantToken === 'string' &&
    MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxGrantToken)
      ? hashMailboxGrantForGrantToken(input.mailboxGrantToken)
      : null
  const tokenEpoch = input.tokenEpoch ?? 0
  const expiresAt = input.expiresAt ?? memberTokenExpiry()

  if (existing?.id) {
    if (input.createOnly) {
      if (existing.tokenHash === tokenHash) {
        await prisma.userHiddenConversation.update({
          where: { id: existing.id },
          data: {
            expiresAt,
            readerTag: readerTagFor(input.conversationId, input.userId),
            mailboxTagSeed,
            ...(mailboxGrantHash ? { mailboxGrantHash } : {})
          }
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
        mailboxTagSeed,
        ...(mailboxGrantHash ? { mailboxGrantHash } : {}),
        ...(input.verifiedByTarget === true ? { verifiedByTarget: true } : {})
      }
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
      verifiedByTarget: input.verifiedByTarget === true,
      expiresAt,
      mailboxTagSeed,
      ...(mailboxGrantHash ? { mailboxGrantHash } : {})
    }
  })
}

export async function upsertMemberships(
  prisma: MembershipBatchPrisma,
  conversationId: string,
  inputs: Array<{
    userId: string
    token: string
    mailboxToken?: string
    mailboxGrantToken?: string
    tokenEpoch?: number
    verifiedByTarget?: boolean
  }>,
  options: { createOnly?: boolean; expiresAt?: Date } = {}
): Promise<{ created: number; extended: number; updated: number; skipped: number }> {
  const expiresAt = options.expiresAt ?? memberTokenExpiry()
  const unique = new Map(inputs.map((input) => [input.userId, input]))
  const prepared = await Promise.all(
    Array.from(unique.values()).map(async (input) => ({
      ...input,
      candidates: await routingCandidates(input.userId),
      tokenHash: hashGroupToken(input.token),
      mailboxTagSeed: deriveMailboxTagSeed(input.mailboxToken ?? input.token),
      mailboxGrantHash:
        typeof input.mailboxGrantToken === 'string' &&
        MAILBOX_GRANT_TOKEN_SHAPE.test(input.mailboxGrantToken)
          ? hashMailboxGrantForGrantToken(input.mailboxGrantToken)
          : null
    }))
  )
  if (prepared.length === 0) return { created: 0, extended: 0, updated: 0, skipped: 0 }

  const existing = await prisma.userHiddenConversation.findMany({
    where: {
      conversationId,
      userId: { in: prepared.flatMap((item) => item.candidates) }
    },
    select: { id: true, userId: true, tokenHash: true }
  })
  const byRoutingId = new Map<string, { id: string; tokenHash: string }>()
  for (const row of existing) {
    if (row.userId && typeof row.id === 'string' && typeof row.tokenHash === 'string') {
      byRoutingId.set(row.userId, { id: row.id, tokenHash: row.tokenHash })
    }
  }

  const toCreate: Array<{
    userId: string
    conversationId: string
    tokenHash: string
    tokenEpoch: number
    readerTag: string
    verifiedByTarget: boolean
    expiresAt: Date
    mailboxGrantHash: string | null
    mailboxTagSeed: string
  }> = []
  const extendIds: string[] = []
  const toRotate: Array<{
    id: string
    tokenHash: string
    tokenEpoch: number
    readerTag: string
    mailboxGrantHash: string | null
    mailboxTagSeed: string
  }> = []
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
        verifiedByTarget: item.verifiedByTarget === true,
        expiresAt,
        mailboxGrantHash: item.mailboxGrantHash,
        mailboxTagSeed: item.mailboxTagSeed
      })
      continue
    }
    if (options.createOnly) {
      if (row.tokenHash === item.tokenHash) {
        extendIds.push(row.id)
      } else skipped += 1
      continue
    }
    toRotate.push({
      id: row.id,
      tokenHash: item.tokenHash,
      tokenEpoch: item.tokenEpoch ?? 0,
      readerTag: readerTagFor(conversationId, item.userId),
      mailboxGrantHash: item.mailboxGrantHash,
      mailboxTagSeed: item.mailboxTagSeed
    })
  }

  if (toCreate.length > 0) {
    await prisma.userHiddenConversation.createMany({ data: toCreate, skipDuplicates: true })
  }
  if (extendIds.length > 0) {
    await prisma.userHiddenConversation.updateMany({
      where: { id: { in: extendIds } },
      data: { expiresAt }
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
        mailboxTagSeed: row.mailboxTagSeed,
        ...(row.mailboxGrantHash ? { mailboxGrantHash: row.mailboxGrantHash } : {})
      }
    })
  }

  return { created: toCreate.length, extended: extendIds.length, updated: toRotate.length, skipped }
}

export interface ConversationMembershipLookup {
  userHiddenConversation: {
    findMany(args: {
      where: Record<string, unknown>
      select: { userId?: boolean }
    }): Promise<Array<{ userId?: string | null }>>
  }
}

export async function filterConversationMembers(
  prisma: ConversationMembershipLookup,
  conversationId: string,
  userIds: unknown[],
  options: { verifiedOnly?: boolean } = {}
): Promise<string[]> {
  const wanted = Array.from(
    new Set(
      userIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64
      )
    )
  )
  if (wanted.length === 0) return []

  const candidateToUser = new Map<string, string>()
  for (const userId of wanted) {
    for (const candidate of await routingCandidates(userId)) {
      candidateToUser.set(candidate, userId)
    }
  }
  if (candidateToUser.size === 0) return []

  const rows = await prisma.userHiddenConversation.findMany({
    where: {
      conversationId,
      userId: { in: Array.from(candidateToUser.keys()) },
      ...(options.verifiedOnly === true ? { verifiedByTarget: true } : {})
    },
    select: { userId: true }
  })

  const allowed = new Set<string>()
  for (const row of rows) {
    if (typeof row.userId !== 'string') continue
    const userId = candidateToUser.get(row.userId) ?? (await resolveRoutingUser(row.userId))
    if (userId && wanted.includes(userId)) allowed.add(userId)
  }
  return wanted.filter((userId) => allowed.has(userId))
}

export async function findMembership(
  prisma: MembershipLookup,
  input: { userId: string; conversationId: string },
  options?: { requireFresh?: boolean; groupEpoch?: number }
): Promise<boolean> {
  const candidates = await routingCandidates(input.userId)
  const row = await prisma.userHiddenConversation.findFirst({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
    select: options?.requireFresh ? { id: true, tokenEpoch: true, expiresAt: true } : { id: true }
  })
  if (row === null) return false
  if (!options?.requireFresh) return true

  const tokenEpoch = row.tokenEpoch
  const expiresAt = row.expiresAt
  if (typeof tokenEpoch !== 'number' || !expiresAt) return false
  return evaluateMemberToken({ tokenEpoch, expiresAt }, options.groupEpoch ?? 0) !== 'stale'
}

export const storyAuthorTag = routingIdentity

export const tagCandidates = routingCandidates

export const blockedUserTag = routingIdentity

// No FK to User: account deletion must delete these sealed rows explicitly.
export interface SealedOwnedRowsPrisma extends MailboxRevokePrisma {
  userHiddenConversation: {
    findMany?(args: {
      where: Record<string, unknown>
      select: { mailboxGrantHash: true; mailboxTagSeed?: true }
    }): Promise<Array<{ mailboxGrantHash?: string | null; mailboxTagSeed?: string | null }>>
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
  story: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> }
  blockedUser: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> }
  report: { deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> }
  messageRequest: {
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  }
}

export async function purgeSealedUserRows(
  prisma: SealedOwnedRowsPrisma,
  userId: string
): Promise<void> {
  const candidates = await routingCandidates(userId)
  const rows =
    (await prisma.userHiddenConversation
      .findMany?.({
        where: { userId: { in: candidates } },
        select: { mailboxGrantHash: true, mailboxTagSeed: true }
      })
      .catch(() => [])) ?? []
  await revokeMailboxForRows(prisma, rows)
  await prisma.userHiddenConversation.deleteMany({ where: { userId: { in: candidates } } })
  await prisma.story.deleteMany({ where: { authorTag: { in: candidates } } })
  await prisma.blockedUser.deleteMany({
    where: { OR: [{ blockerTag: { in: candidates } }, { blockedTag: { in: candidates } }] }
  })
  // Reports naming the user go too: a sealed pair left after deletion breaks the promise.
  await prisma.report.deleteMany({
    where: { OR: [{ reporterSealed: { in: candidates } }, { reportedSealed: { in: candidates } }] }
  })
  await prisma.messageRequest.deleteMany({ where: { userId: { in: candidates } } })
}

export async function deleteMembership(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string }
): Promise<number> {
  const candidates = await routingCandidates(input.userId)
  const rows = await prisma.userHiddenConversation.findMany({
    where: { userId: { in: candidates }, conversationId: input.conversationId },
    select: { mailboxGrantHash: true, mailboxTagSeed: true }
  })
  await revokeMailboxForRows(prisma, rows)
  const result = await prisma.userHiddenConversation.deleteMany({
    where: { userId: { in: candidates }, conversationId: input.conversationId }
  })
  return result.count
}

export async function removeMembershipAndNotify(
  prisma: MembershipPrisma,
  input: { userId: string; conversationId: string },
  notify: () => Promise<void>
): Promise<number> {
  const removed = await deleteMembership(prisma, input)
  await notify()
  return removed
}
