// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The GroupState row is the group flag: a 1:1 conversation has none.

export interface GroupStateRow {
  encryptedMetadata?: string | null
  authSecret?: string | null
  groupEpoch?: number | null
  groupTokenExpiresAt?: Date | null
  epochRotatedAt?: Date | null
  adminSecretHash?: string | null
}

export interface GroupStateHolder {
  groupState?: GroupStateRow | null
}

export function groupStateOf (row: GroupStateHolder | null | undefined): GroupStateRow | null {
  return row?.groupState ?? null
}

export function isGroupRow (row: GroupStateHolder | null | undefined): boolean {
  return row?.groupState != null
}
