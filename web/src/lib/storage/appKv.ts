import { openSqliteKvStore } from './sqliteMessages';
import type { KvStore } from './types';

export async function getKvStore(): Promise<KvStore> {
  return openSqliteKvStore();
}
