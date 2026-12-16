// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { MessageRow } from './types';

export const STORAGE_PRUNE_KEEP_NEWEST = 500;
export const STORAGE_PRUNE_BATCH = 250;

const STORAGE_FULL_PATTERN = /SQLITE_FULL|database or disk is full|disk is full|quota.*exceed/i;

export function isStorageFullError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return STORAGE_FULL_PATTERN.test(message);
}

function timestampOf(row: MessageRow): number {
  if (typeof row.orderBucketMs === 'number' && Number.isFinite(row.orderBucketMs)) {
    return row.orderBucketMs;
  }
  const created = row.createdAt;
  if (typeof created === 'number' && Number.isFinite(created)) return created;
  if (typeof created === 'string') {
    const parsed = Date.parse(created);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function selectOldestMessages(
  rows: MessageRow[],
  count = STORAGE_PRUNE_BATCH,
  keepNewest = STORAGE_PRUNE_KEEP_NEWEST,
): MessageRow[] {
  if (count <= 0) return [];
  const sorted = rows.toSorted((left, right) => {
    const byTime = timestampOf(left) - timestampOf(right);
    if (byTime !== 0) return byTime;
    return left.id.localeCompare(right.id);
  });
  const removable = Math.max(0, sorted.length - Math.max(0, keepNewest));
  return sorted.slice(0, Math.min(count, removable));
}
