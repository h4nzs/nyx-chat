/**
 * [docs/43 §43.11.6 B3] Orkestrasi pembaca SQLite: mirror tulis/hapus, baca
 * per percakapan/id, dan close worker. Tidak ada hidrasi dari Dexie.
 *
 * Driver worker diganti `node:sqlite` supaya tes ini tidak membutuhkan OPFS,
 * COOP/COEP, atau browser. VFS SQLite3MC sudah diuji terpisah di harness B1.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

interface NodeStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface NodeDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeStatement;
  close(): void;
}

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => NodeDatabase;
};

const hoisted = vi.hoisted(() => ({
  driver: null as unknown,
  open: vi.fn(),
  close: vi.fn(),
  persist: vi.fn(async () => {}),
}));

vi.mock('../sqliteClient', () => ({
  SqliteWorkerClient: { open: hoisted.open },
}));

vi.mock('../dbKey', () => ({
  getSqliteMessagesKey: async () => new Uint8Array(32),
  persistSqliteMessagesKey: hoisted.persist,
}));

vi.mock('../../localOrderKey', () => ({
  orderBucketOf: (value: string | Date | null | undefined) => {
    if (value === null || value === undefined) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / (15 * 60 * 1000)) * 15 * 60 * 1000 : null;
  },
  resolveOrderInstants: async (rows: unknown[]) => rows.map(() => 0),
  pickOlderPage: (rows: unknown[], _instants: unknown[], limit: number) =>
    ({ page: limit ? rows.slice(-limit) : rows }),
}));

function nodeDriver(database: NodeDatabase) {
  const runNow = (sql: string, params: unknown[] = []) => {
    database.prepare(sql).run(...params);
  };

  return {
    async exec(sql: string) {
      database.exec(sql);
    },
    async all<T>(sql: string, params: unknown[] = []) {
      return database.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, params: unknown[] = []) {
      runNow(sql, params);
    },
    async batch(statements: { sql: string; params?: unknown[] }[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        for (const statement of statements) runNow(statement.sql, statement.params);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async close() {
      hoisted.close();
      database.close();
    },
  };
}

vi.stubGlobal('Worker', class {});
vi.resetModules();

const sqlite = new DatabaseSync(':memory:');
hoisted.driver = nodeDriver(sqlite);
hoisted.open.mockImplementation(async () => hoisted.driver);

const messages = await import('../sqliteMessages');

afterAll(async () => {
  await messages.closeSqliteMessages();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function notFound(name: string): Error {
  const error = new Error(`file not found: ${name}`);
  error.name = 'NotFoundError';
  return error;
}

function installOpfs(
  files: Map<string, Uint8Array>,
  failRemove?: (name: string) => boolean,
): void {
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        async removeEntry(name: string) {
          if (failRemove?.(name)) {
            const error = new Error(`denied: ${name}`);
            error.name = 'NotAllowedError';
            throw error;
          }
          if (!files.delete(name)) throw notFound(name);
        },
        async getFileHandle(name: string, options?: { create?: boolean }) {
          if (!files.has(name)) {
            if (!options?.create) throw notFound(name);
            files.set(name, new Uint8Array(0));
          }
          return {
            async getFile() {
              const bytes = files.get(name) ?? new Uint8Array(0);
              return { async arrayBuffer() { return bytes.slice().buffer; } };
            },
            async createWritable() {
              let next = new Uint8Array(0);
              return {
                async write(chunk: ArrayBuffer | Uint8Array) {
                  next = chunk instanceof Uint8Array
                    ? new Uint8Array(chunk)
                    : new Uint8Array(chunk.slice(0));
                },
                async close() { files.set(name, next); },
              };
            },
          };
        },
      }),
    },
  });
}

function freshDriver() {
  const database = new DatabaseSync(':memory:');
  return { database, driver: nodeDriver(database) };
}

describe('sqliteMessages', () => {
  it('mirrors writes/deletes and reads through the contract', async () => {
    expect(await messages.readSqliteMessages('c1', 10)).toEqual([]);

    await messages.mirrorMessageRows([
      { id: 'm1', conversationId: 'c1', orderBucketMs: 100, content: 'satu' } as never,
      { id: 'm2', conversationId: 'c1', orderBucketMs: 200, content: 'dua' } as never,
    ]);

    expect((await messages.readSqliteMessages('c1', 10))?.map((row) => row.id))
      .toEqual(['m1', 'm2']);
    expect(await messages.readSqliteMessage('m2')).toMatchObject({
      available: true,
      row: { id: 'm2' },
    });
    expect((await messages.readAllSqliteMessages())?.map((row) => row.id))
      .toEqual(['m1', 'm2']);

    await messages.mirrorDeleteMessage('m1');
    expect((await messages.readSqliteMessages('c1', 10))?.map((row) => row.id))
      .toEqual(['m2']);

    await messages.mirrorDeleteConversation('c1');
    expect(await messages.readSqliteMessages('c1', 10)).toEqual([]);
  });

  it('closes the worker exactly once', async () => {
    await messages.closeSqliteMessages();
    expect(hoisted.close).toHaveBeenCalledTimes(1);
  });

  it('restore yang gagal menulis tidak menghapus database lama', async () => {
    const removed: string[] = [];
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: async () => ({
          removeEntry: async (name: string) => { removed.push(name); },
        }),
      },
    });
    hoisted.open.mockRejectedValueOnce(new Error('write failed'));

    await expect(
      messages.restoreSqliteBackup(new Uint8Array(32), [], []),
    ).rejects.toThrow('write failed');

    expect(removed).toContain('nyx-messages.restore.sqlite3');
    expect(removed).not.toContain('nyx-messages.sqlite3');
    hoisted.open.mockImplementation(async () => hoisted.driver);
  });

  it('restore sukses menyimpan kunci setelah database baru di-swap', async () => {
    const files = new Map<string, Uint8Array>([
      ['nyx-messages.sqlite3', new Uint8Array([1, 2, 3])],
    ]);
    installOpfs(files);
    hoisted.persist.mockClear();
    const { driver } = freshDriver();
    hoisted.open.mockImplementationOnce(async ({ dbName }: { dbName?: string }) => {
      files.set(String(dbName).replace(/^\//, ''), new Uint8Array([7, 8, 9]));
      return driver;
    });
    const key = new Uint8Array(32).fill(5);

    await messages.restoreSqliteBackup(key, [], []);

    expect(hoisted.persist).toHaveBeenCalledWith(key);
    expect(Array.from(files.get('nyx-messages.sqlite3') ?? [])).toEqual([7, 8, 9]);
    expect(files.has('nyx-messages.restore.sqlite3')).toBe(false);
    expect(files.has('nyx-messages.previous.sqlite3')).toBe(false);
  });

  it('kegagalan cleanup setelah kunci tersimpan tidak me-rollback database baru', async () => {
    const files = new Map<string, Uint8Array>([
      ['nyx-messages.sqlite3', new Uint8Array([1, 2, 3])],
    ]);
    installOpfs(files, (name) => name === 'nyx-messages.previous.sqlite3' && hoisted.persist.mock.calls.length > 0);
    hoisted.persist.mockClear();
    const { driver } = freshDriver();
    hoisted.open.mockImplementationOnce(async ({ dbName }: { dbName?: string }) => {
      files.set(String(dbName).replace(/^\//, ''), new Uint8Array([7, 8, 9]));
      return driver;
    });
    const key = new Uint8Array(32).fill(6);

    await messages.restoreSqliteBackup(key, [], []);

    expect(hoisted.persist).toHaveBeenCalledWith(key);
    expect(Array.from(files.get('nyx-messages.sqlite3') ?? [])).toEqual([7, 8, 9]);
    expect(Array.from(files.get('nyx-messages.previous.sqlite3') ?? [])).toEqual([1, 2, 3]);
  });
});
