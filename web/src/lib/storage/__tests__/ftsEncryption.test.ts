// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import initSqlite from '@aztec-labs/sqlite3mc-wasm'

import { initializeStorageSchema } from '../schema'
import { createSqliteSearchStore } from '../sqliteStores'
import type { SqlDriver, SqlStatement, SqlValue } from '../types'

const require = createRequire(import.meta.url)
const wasmBinary = readFileSync(
  require.resolve('@aztec-labs/sqlite3mc-wasm/vendor/jswasm/sqlite3.wasm')
)

interface WasmStatement {
  bind(params?: SqlValue[]): void
  step(): boolean
  finalize(): void
}

interface WasmDatabase {
  exec(sql: string): void
  selectObjects(sql: string, params?: SqlValue[]): Record<string, unknown>[]
  prepare(sql: string): WasmStatement
  close(): void
}

function driverFor(database: WasmDatabase): SqlDriver {
  return {
    async exec(sql: string) {
      database.exec(sql)
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return database.selectObjects(sql, params) as T[]
    },
    async run(sql: string, params: SqlValue[] = []) {
      const statement = database.prepare(sql)
      try {
        if (params.length > 0) statement.bind(params)
        statement.step()
      } finally {
        statement.finalize()
      }
    },
    async batch(statements: SqlStatement[]) {
      database.exec('BEGIN IMMEDIATE')
      try {
        for (const statement of statements) {
          const prepared = database.prepare(statement.sql)
          try {
            if (statement.params && statement.params.length > 0) {
              prepared.bind(statement.params)
            }
            prepared.step()
          } finally {
            prepared.finalize()
          }
        }
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    }
  }
}

const KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const WRONG_HEX = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'

describe('FTS content inside the encrypted SQLite page file', () => {
  it('stores plaintext only in the encrypted main database: no key/wrong key cannot read it, right key can', async () => {
    const sqlite = await initSqlite({
      wasmBinary,
      wasmfsOpfsDir: null
    } as Parameters<typeof initSqlite>[0])
    const capi = sqlite.capi as unknown as {
      sqlite3mc_vfs_create?: (name: string, makeDefault: number) => number
    }
    expect(capi.sqlite3mc_vfs_create?.('unix', 0)).toBe(0)
    const vfs = 'multipleciphers-unix'
    const path = `/tmp/nyx-fts-encrypted-${Date.now()}.sqlite3`

    const open = (keyHex: string | null): WasmDatabase => {
      const db = new sqlite.oo1.DB({ filename: path, flags: 'r', vfs }) as unknown as WasmDatabase
      db.exec("PRAGMA cipher = 'chacha20';")
      if (keyHex) db.exec(`PRAGMA key = "x'${keyHex}'";`)
      return db
    }

    const write = new sqlite.oo1.DB({ filename: path, flags: 'c', vfs }) as unknown as WasmDatabase
    write.exec("PRAGMA cipher = 'chacha20';")
    write.exec(`PRAGMA key = "x'${KEY_HEX}'";`)
    const driver = driverFor(write)
    await initializeStorageSchema(driver)
    await driver.run(
      'INSERT INTO messages (id, conversationId, orderBucketMs, payload) VALUES (?, ?, ?, ?)',
      ['m1', 'c1', 1, '{"id":"m1"}']
    )
    const search = createSqliteSearchStore(driver)
    await search.put({
      messageId: 'm1',
      conversationId: 'c1',
      fingerprint: 'fp',
      content: 'needle secret 日本語'
    })

    const objects = await driver.all<{ type: string; name: string; sql: string | null }>(
      "SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'messages_fts%'"
    )
    const names = new Set(objects.map((object) => object.name))
    expect(names.has('messages_fts')).toBe(true)
    expect(names.has('messages_fts_content')).toBe(true)
    expect(objects.find((object) => object.name === 'messages_fts')?.sql).toContain('trigram')
    const [dbList] = await driver.all<{ name: string; file: string }>('PRAGMA database_list')
    expect(dbList?.name).toBe('main')
    write.close()

    const noKey = open(null)
    expect(() => noKey.selectObjects('SELECT content FROM messages_fts')).toThrow(
      /file is not a database|not a database/i
    )
    noKey.close()

    const wrongKey = open(WRONG_HEX)
    expect(() => wrongKey.selectObjects('SELECT content FROM messages_fts')).toThrow(
      /file is not a database|not a database/i
    )
    wrongKey.close()

    const rightKey = open(KEY_HEX)
    const rows = rightKey.selectObjects('SELECT messageId, content FROM messages_fts')
    expect(rows).toEqual([{ messageId: 'm1', content: 'needle secret 日本語' }])
    expect(await createSqliteSearchStore(driverFor(rightKey)).query('c1', 'secret', 10)).toEqual([
      'm1'
    ])
    rightKey.close()
  })
})
