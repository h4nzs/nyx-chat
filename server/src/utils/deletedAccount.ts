// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Only the peppered blind index is stored: the row blocks re-registration until expiresAt.

export interface DeletedAccountLookup {
  deletedAccount: {
    findUnique(args: {
      where: { usernameHash: string }
      select: { expiresAt: true }
    }): Promise<{ expiresAt: Date } | null>
  }
}

export function deletedAccountExpiry(retentionDays: number, now: Date = new Date()): Date {
  return new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000)
}

// Deletion and registration take the same pg_advisory_xact_lock key, so a late registration sees the tombstone.
export function usernameLockKey(usernameHash: string): string {
  return `nyx:username:${usernameHash}`
}

export async function lockUsername(
  db: { $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> },
  usernameHash: string
): Promise<void> {
  // Select a constant so the result has no `void` column: Prisma's pg adapter cannot deserialize it.
  await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${usernameLockKey(usernameHash)}))`
}

export async function isUsernameTombstoned(
  db: DeletedAccountLookup,
  usernameHash: string,
  now: Date = new Date()
): Promise<boolean> {
  const row = await db.deletedAccount.findUnique({
    where: { usernameHash },
    select: { expiresAt: true }
  })
  return row !== null && new Date(row.expiresAt).getTime() > now.getTime()
}
