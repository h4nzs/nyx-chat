// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { deletedAccountExpiry, lockUsername } from './deletedAccount.js'
import { revokeSessionAccess, type SessionAccessRedis } from './sessionUtils.js'
import type { MembershipRevokeDb } from './routingIdentity.js'

export interface UserDeletionTx {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>
  deletedAccount: {
    upsert(args: {
      where: { usernameHash: string }
      create: { usernameHash: string; expiresAt: Date }
      update: { deletedAt: Date; expiresAt: Date }
    }): Promise<unknown>
  }
  user: {
    deleteMany(args: { where: { id: string } }): Promise<{ count: number }>
  }
}

export interface UserDeletionDb {
  $transaction<T>(fn: (tx: UserDeletionTx) => Promise<T>): Promise<T>
}

// Username tombstone and deletion share one transaction so a concurrent registration cannot race the lock.
export async function deleteUserWithTombstone(
  db: UserDeletionDb,
  input: { userId: string; usernameHash: string; retentionDays: number; now?: Date }
): Promise<void> {
  const now = input.now ?? new Date()
  const expiresAt = deletedAccountExpiry(input.retentionDays, now)
  await db.$transaction(async (tx) => {
    await lockUsername(tx, input.usernameHash)
    await tx.deletedAccount.upsert({
      where: { usernameHash: input.usernameHash },
      create: { usernameHash: input.usernameHash, expiresAt },
      update: { deletedAt: now, expiresAt }
    })
    await tx.user.deleteMany({ where: { id: input.userId } })
  })
}

export type AccountRevokeRedis = SessionAccessRedis

export async function revokeDeletedAccountAccess(
  redis: AccountRevokeRedis,
  prisma: MembershipRevokeDb,
  userId: string
): Promise<void> {
  await revokeSessionAccess({ redis, prisma }, { userId, scope: 'AccountDeletion' }).catch(
    (error: unknown) => {
      console.error('[AccountDeletion] failed to revoke session access:', error)
    }
  )
}
