// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  normalizeMessageRow,
  type KvStore,
  type MessageRow,
  type MessageSearchEntry,
  type MessageSearchStore,
  type MessageStore,
  type SqlDriver,
  type SqlStatement
} from './types'

function encode(value: unknown, what: string): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) {
    throw new TypeError(`${what} must be JSON-serializable`)
  }
  return encoded
}

function decode<T>(payload: string): T {
  return JSON.parse(payload) as T
}

function messageStatement(input: MessageRow): SqlStatement {
  const row = normalizeMessageRow(input)
  return {
    sql: `INSERT INTO messages (id, conversationId, orderBucketMs, payload)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            conversationId = excluded.conversationId,
            orderBucketMs = excluded.orderBucketMs,
            payload = excluded.payload`,
    params: [row.id, row.conversationId, row.orderBucketMs ?? null, encode(row, 'message')]
  }
}

export function createSqliteKvStore(driver: SqlDriver): KvStore {
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const rows = await driver.all<{ value: string }>('SELECT value FROM kvStore WHERE key = ?', [
        key
      ])
      return rows[0] ? decode<T>(rows[0].value) : undefined
    },

    async put(item): Promise<void> {
      await driver.run(
        `INSERT INTO kvStore (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [item.key, encode(item.value, 'kvStore value')]
      )
    },

    async delete(key: string): Promise<void> {
      await driver.run('DELETE FROM kvStore WHERE key = ?', [key])
    },

    async deleteByPrefix(prefix: string): Promise<void> {
      const escaped = prefix.replace(/[\\%_]/g, '\\$&')
      await driver.run("DELETE FROM kvStore WHERE key LIKE ? ESCAPE '\\'", [`${escaped}%`])
    },

    async clear(): Promise<void> {
      await driver.run('DELETE FROM kvStore')
    },

    async keys(): Promise<string[]> {
      const rows = await driver.all<{ key: string }>('SELECT key FROM kvStore ORDER BY key ASC')
      return rows.map((row) => row.key)
    }
  }
}

function ftsQuery(query: string): string {
  return `"${query.replace(/"/g, '""')}"`
}

export function createSqliteSearchStore(driver: SqlDriver): MessageSearchStore {
  return {
    async listFingerprints(conversationId: string) {
      return driver.all<{ messageId: string; fingerprint: string }>(
        `SELECT messageId, fingerprint FROM messages_fts
         WHERE conversationId = ? ORDER BY rowid ASC`,
        [conversationId]
      )
    },

    async put(entry: MessageSearchEntry): Promise<void> {
      await driver.run('DELETE FROM messages_fts WHERE messageId = ?', [entry.messageId])
      await driver.run(
        `INSERT INTO messages_fts (messageId, conversationId, fingerprint, content)
         VALUES (?, ?, ?, ?)`,
        [entry.messageId, entry.conversationId, entry.fingerprint, entry.content]
      )
    },

    async delete(messageId: string): Promise<void> {
      await driver.run('DELETE FROM messages_fts WHERE messageId = ?', [messageId])
    },

    async query(conversationId: string, query: string, limit: number): Promise<string[]> {
      const normalized = query.toLowerCase()
      if (normalized.length === 0 || limit <= 0) return []
      if (normalized.length >= 3) {
        try {
          const rows = await driver.all<{ messageId: string }>(
            `SELECT messageId FROM messages_fts
             WHERE messages_fts MATCH ? AND conversationId = ?
             ORDER BY rowid ASC LIMIT ?`,
            [ftsQuery(normalized), conversationId, limit]
          )
          return rows.map((row) => row.messageId)
        } catch {
          // Fall through to the substring scan for queries trigram cannot parse.
        }
      }
      const rows = await driver.all<{ messageId: string }>(
        `SELECT messageId FROM messages_fts
         WHERE conversationId = ? AND instr(content, ?) > 0
         ORDER BY rowid ASC LIMIT ?`,
        [conversationId, normalized, limit]
      )
      return rows.map((row) => row.messageId)
    }
  }
}

export function createSqliteMessageStore(driver: SqlDriver): MessageStore {
  return {
    async get(id: string): Promise<MessageRow | undefined> {
      const rows = await driver.all<{ payload: string }>(
        'SELECT payload FROM messages WHERE id = ?',
        [id]
      )
      return rows[0] ? decode<MessageRow>(rows[0].payload) : undefined
    },

    async put(row: MessageRow): Promise<void> {
      const statement = messageStatement(row)
      await driver.run(statement.sql, statement.params)
    },

    async bulkPut(rows: MessageRow[]): Promise<void> {
      if (rows.length === 0) return
      await driver.batch(rows.map(messageStatement))
    },

    async delete(id: string): Promise<void> {
      await driver.run('DELETE FROM messages WHERE id = ?', [id])
    },

    async clear(): Promise<void> {
      await driver.run('DELETE FROM messages')
    },

    async listByConversation(
      conversationId: string,
      options?: { limit?: number; beforeOrderBucketMs?: number }
    ): Promise<MessageRow[]> {
      const limit = options?.limit
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
        return []
      }

      const before = options?.beforeOrderBucketMs
      const params: (string | number)[] = [conversationId]
      let sql = `SELECT payload FROM messages
                 WHERE conversationId = ? AND orderBucketMs IS NOT NULL`
      if (before !== undefined) {
        sql += ' AND orderBucketMs <= ?'
        params.push(before)
      }
      sql += ' ORDER BY orderBucketMs DESC, id DESC'
      if (limit !== undefined) {
        sql += ' LIMIT ?'
        params.push(limit)
      }

      const rows = await driver.all<{ payload: string }>(sql, params)

      return rows.reverse().map((row) => decode<MessageRow>(row.payload))
    },

    async listAll(): Promise<MessageRow[]> {
      const rows = await driver.all<{ payload: string }>(
        `SELECT payload FROM messages
         ORDER BY conversationId ASC, orderBucketMs ASC, id ASC`
      )
      return rows.map((row) => decode<MessageRow>(row.payload))
    },

    async getMany(ids: string[]): Promise<MessageRow[]> {
      if (ids.length === 0) return []
      const rows: MessageRow[] = []
      for (let offset = 0; offset < ids.length; offset += 400) {
        const chunk = ids.slice(offset, offset + 400)
        const placeholders = chunk.map(() => '?').join(', ')
        const found = await driver.all<{ payload: string }>(
          `SELECT payload FROM messages WHERE id IN (${placeholders})`,
          chunk
        )
        rows.push(...found.map((row) => decode<MessageRow>(row.payload)))
      }
      return rows
    },

    async deleteByConversation(conversationId: string): Promise<void> {
      await driver.run('DELETE FROM messages WHERE conversationId = ?', [conversationId])
    }
  }
}
