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
