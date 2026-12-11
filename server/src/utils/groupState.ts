// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 J1] Group-only columns live in `GroupState`, not `Conversation`.
 *
 * The row is the answer to "is this a group?": a 1:1 conversation has no row,
 * and every group has exactly one. Callers read the fields through the
 * `conversation.groupState` relation, so a Prisma query that needs a group
 * column must select the relation (or include it).
 */

/** Columns that only a group has. All are optional in a partial select. */
export interface GroupStateRow {
  encryptedMetadata?: string | null
  authSecret?: string | null
  groupEpoch?: number | null
  groupTokenExpiresAt?: Date | null
  epochRotatedAt?: Date | null
  adminSecretHash?: string | null
}

/** Minimal row shape for code that only needs to read group state. */
export interface GroupStateHolder {
  groupState?: GroupStateRow | null
}

/** Group state of a row, or `null` for a 1:1 conversation. */
export function groupStateOf (row: GroupStateHolder | null | undefined): GroupStateRow | null {
  return row?.groupState ?? null
}

/** True when the row has a group state (the row itself is the flag). */
export function isGroupRow (row: GroupStateHolder | null | undefined): boolean {
  return row?.groupState != null
}
