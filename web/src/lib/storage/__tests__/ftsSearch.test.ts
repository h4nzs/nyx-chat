// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

import { MessageSearchIndex } from '../../searchIndex'
import { STORAGE_SCHEMA_VERSION, initializeStorageSchema } from '../schema'
import { createSqliteMessageStore, createSqliteSearchStore } from '../sqliteStores'
import type { MessageRow, SqlDriver, SqlStatement, SqlValue } from '../types'

interface NodeStatement {
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): unknown
}

interface NodeDatabase {
  exec(sql: string): void
  prepare(sql: string): NodeStatement
  close(): void
}

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => NodeDatabase
}

function driverFor(database: NodeDatabase): SqlDriver {
  return {
    async exec(sql: string) {
      database.exec(sql)
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return database.prepare(sql).all(...params) as T[]
    },
    async run(sql: string, params: SqlValue[] = []) {
      database.prepare(sql).run(...params)
    },
    async batch(statements: SqlStatement[]) {
      database.exec('BEGIN IMMEDIATE')
      try {
        for (const statement of statements) {
          database.prepare(statement.sql).run(...(statement.params ?? []))
        }
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    }
  }
}

describe('SQLite FTS5 schema invariant', () => {
  it('creates the encrypted-DB FTS table with trigram tokenizer, shadow tables in main, and version 2', async () => {
    const database = new DatabaseSync(':memory:')
    const driver = driverFor(database)
    await initializeStorageSchema(driver)
    await initializeStorageSchema(driver)

    const objects = await driver.all<{ type: string; name: string; sql: string | null }>(
      "SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'messages_fts%'"
    )
    const names = new Set(objects.map((object) => object.name))
    expect(names).toContain('messages_fts')
    expect(names.has('messages_fts_data')).toBe(true)
    expect(names.has('messages_fts_idx')).toBe(true)
    expect(names.has('messages_fts_content')).toBe(true)
    expect(names.has('messages_fts_docsize')).toBe(true)
    expect(names.has('messages_fts_config')).toBe(true)

    const fts = objects.find((object) => object.name === 'messages_fts')
    expect(fts?.sql).toContain('fts5')
    expect(fts?.sql).toContain("tokenize = 'trigram'")
    expect(objects.some((object) => object.type === 'trigger')).toBe(true)

    const dbs = await driver.all<{ name: string }>('PRAGMA database_list')
    expect(dbs.map((row) => row.name)).toEqual(['main'])
    const [version] = await driver.all<{ user_version: number }>('PRAGMA user_version')
    expect(version?.user_version).toBe(STORAGE_SCHEMA_VERSION)
    expect(STORAGE_SCHEMA_VERSION).toBe(2)
    database.close()
  })

  it('triggers remove FTS rows when a message is deleted or its content changes', async () => {
    const database = new DatabaseSync(':memory:')
    const driver = driverFor(database)
    await initializeStorageSchema(driver)
    const messages = createSqliteMessageStore(driver)
    const search = createSqliteSearchStore(driver)
    const row: MessageRow = {
      id: 'm1',
      conversationId: 'c1',
      orderBucketMs: 100,
      content: 'ENC1:x'
    }

    await messages.put(row)
    await search.put({
      messageId: 'm1',
      conversationId: 'c1',
      fingerprint: 'f1',
      content: 'hello secret world'
    })
    expect(await search.query('c1', 'secret', 10)).toEqual(['m1'])

    await messages.put({ ...row, content: 'ENC1:y' })
    expect(await search.query('c1', 'secret', 10)).toEqual([])

    await search.put({
      messageId: 'm1',
      conversationId: 'c1',
      fingerprint: 'f2',
      content: 'hello secret world'
    })
    await messages.delete('m1')
    expect(await search.query('c1', 'secret', 10)).toEqual([])
    database.close()
  })
})

describe('FTS query parity with the old substring index', () => {
  it('matches old final substring semantics across Unicode, CJK, short queries and punctuation', async () => {
    const database = new DatabaseSync(':memory:')
    const driver = driverFor(database)
    await initializeStorageSchema(driver)
    const search = createSqliteSearchStore(driver)
    const oldIndex = new MessageSearchIndex()
    const texts: Record<string, string> = {
      m1: 'Hello world from Alice',
      m2: 'hello there, world traveler',
      m3: 'unrelated message',
      m4: 'WORLD only',
      m5: '日本語のテストです',
      m6: 'Café résumé',
      m7: 'important!!!',
      m8: 'he said "quoted word"'
    }

    for (const [id, text] of Object.entries(texts)) {
      oldIndex.add(id, 'c1', text)
      await search.put({
        messageId: id,
        conversationId: 'c1',
        fingerprint: `fp-${id}`,
        content: text.toLowerCase()
      })
    }

    const legacyFinal = (query: string): string[] =>
      Object.entries(texts)
        .filter(([, text]) => text.toLowerCase().includes(query.toLowerCase()))
        .map(([id]) => id)
    const queries = [
      'hello world',
      'o wor',
      'llo wo',
      'LO WO',
      'world',
      'WORLD',
      '日本語',
      'テスト',
      'Café',
      '!!!',
      'e',
      'll',
      '"quoted"'
    ]
    for (const query of queries) {
      const expected = legacyFinal(query).sort()
      const fts = (await search.query('c1', query, 1000)).sort()
      expect(fts, `query ${JSON.stringify(query)}`).toEqual(expected)
      if (/[\p{L}\p{N}]/u.test(query)) {
        for (const id of expected) expect(oldIndex.candidates('c1', query, 1000)).toContain(id)
      }
    }
    database.close()
  })

  it('limits results and keeps conversations isolated', async () => {
    const database = new DatabaseSync(':memory:')
    const driver = driverFor(database)
    await initializeStorageSchema(driver)
    const search = createSqliteSearchStore(driver)
    await search.put({
      messageId: 'm1',
      conversationId: 'c1',
      fingerprint: 'a',
      content: 'common word'
    })
    await search.put({
      messageId: 'm2',
      conversationId: 'c1',
      fingerprint: 'b',
      content: 'common word two'
    })
    await search.put({
      messageId: 'm3',
      conversationId: 'c2',
      fingerprint: 'c',
      content: 'common word'
    })
    expect(await search.query('c1', 'common', 1)).toEqual(['m1'])
    expect(await search.query('c2', 'common', 10)).toEqual(['m3'])
    expect(await search.query('c1', 'missing', 10)).toEqual([])
    expect(await search.query('c1', '', 10)).toEqual([])
    database.close()
  })
})
