// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Only the peppered blind index is stored: the row blocks re-registration until expiresAt.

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

// Deletion and registration take the same pg_advisory_xact_lock key, so a late registration sees the tombstone.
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
