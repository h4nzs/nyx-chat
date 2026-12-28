// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { SqlDriver } from './types'

export const STORAGE_SCHEMA_VERSION = 2

export const STORAGE_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS kvStore (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS messages (
  id              TEXT PRIMARY KEY NOT NULL,
  conversationId  TEXT NOT NULL,
  orderBucketMs   INTEGER,
  payload         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_bucket
  ON messages (conversationId, orderBucketMs);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  messageId UNINDEXED,
  conversationId UNINDEXED,
  fingerprint UNINDEXED,
  content,
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_after_delete
AFTER DELETE ON messages
BEGIN
  DELETE FROM messages_fts WHERE messageId = old.id;
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_after_content_update
AFTER UPDATE OF payload ON messages
BEGIN
  DELETE FROM messages_fts WHERE messageId = old.id;
END;

PRAGMA user_version = ${STORAGE_SCHEMA_VERSION};
`

export async function initializeStorageSchema(driver: SqlDriver): Promise<void> {
  await driver.exec(STORAGE_SCHEMA_SQL)
}
