// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 E] Username reservation after account deletion.
 *
 * Only the peppered blind index is stored. A row exists to stop immediate
 * re-registration (impersonation of old contacts); after `expiresAt` cleanup
 * removes it and the username is reusable. The check is pure enough to test
 * without Postgres, and it never reveals whether a live account exists.
 */

export interface DeletedAccountLookup {
  deletedAccount: {
    findUnique(args: {
      where: { usernameHash: string }
      select: { expiresAt: true }
    }): Promise<{ expiresAt: Date } | null>
  }
}

export function deletedAccountExpiry (retentionDays: number, now: Date = new Date()): Date {
  return new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000)
}

/**
 * [docs/44 §44.20.1] Serialize account deletion against registration for one
 * username. `pg_advisory_xact_lock` is transaction-scoped, so the lock is
 * released automatically on commit or rollback and no table is needed: the key
 * is the blind index already stored on `DeletedAccount`. Both the delete
 * transaction and the registration transaction take the same key, in that
 * order, so a registration that started before a delete committed waits and
 * then sees the tombstone.
 */
export function usernameLockKey (usernameHash: string): string {
  return `nyx:username:${usernameHash}`
}

export async function lockUsername (
  db: { $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> },
  usernameHash: string,
): Promise<void> {
  await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${usernameLockKey(usernameHash)}))`
}

export async function isUsernameTombstoned (
  db: DeletedAccountLookup,
  usernameHash: string,
  now: Date = new Date(),
): Promise<boolean> {
  const row = await db.deletedAccount.findUnique({
    where: { usernameHash },
    select: { expiresAt: true },
  })
  return row !== null && new Date(row.expiresAt).getTime() > now.getTime()
}
