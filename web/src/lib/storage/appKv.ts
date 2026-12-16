// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { openSqliteKvStore } from './sqliteMessages';
import type { KvStore } from './types';

export async function getKvStore(): Promise<KvStore> {
  return openSqliteKvStore();
}
