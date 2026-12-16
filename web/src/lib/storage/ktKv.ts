// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { KvStore } from './types';

export const KT_MONITORING_PREFIX = 'kt:mon:';
export const KT_MONITORING_MARKER = 'meta:kt:monitoring:hydrated:v1';
export const KT_GOSSIP_PREFIX = 'kt:gossip:';
export const KT_GOSSIP_MARKER = 'meta:kt:gossip:hydrated:v1';
export const KT_CONFIG_PREFIX = 'kt:config:';
export const KT_CONFIG_MARKER = 'meta:kt:config:hydrated:v1';

export async function openKtSqliteKv(): Promise<KvStore> {
  const { openSqliteKvStore } = await import('./sqliteMessages');
  return openSqliteKvStore();
}

export async function listKvPrefix<T>(kv: KvStore, prefix: string): Promise<T[]> {
  const rows: T[] = [];
  for (const key of await kv.keys()) {
    if (!key.startsWith(prefix)) continue;
    const row = await kv.get<T>(key);
    if (row) rows.push(row);
  }
  return rows;
}

export async function clearKvPrefix(kv: KvStore, prefix: string): Promise<void> {
  for (const key of await kv.keys()) {
    if (key.startsWith(prefix)) await kv.delete(key);
  }
}
