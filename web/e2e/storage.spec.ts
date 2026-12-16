// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Page } from '@playwright/test';

const DB_NAME = `/nyx-e2e-sqlite-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite3`;
const KEY = Array.from({ length: 32 }, (_, index) => index + 1);
const CONVERSATION = 'e2e-sqlite-c1';

type Row = {
  id: string;
  conversationId: string;
  orderBucketMs: number;
  content: string;
};

async function openHandle(page: Page): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await page.goto('/e2e/fixtures/storage.html');
    try {
      await page.evaluate(async ({ dbName, key }) => {
        // @ts-ignore — path absolut Vite dev server (runtime-only)
        const { SqliteWorkerClient } = await import('/src/lib/storage/sqliteClient.ts');
        // @ts-ignore — path absolut Vite dev server (runtime-only)
        const { initializeStorageSchema } = await import('/src/lib/storage/schema.ts');
        // @ts-ignore — path absolut Vite dev server (runtime-only)
        const { createSqliteMessageStore } = await import('/src/lib/storage/sqliteStores.ts');

        const client = await SqliteWorkerClient.open({
          key: new Uint8Array(key),
          dbName,
        });
        await initializeStorageSchema(client);
        (window as unknown as { __nyxSqlite?: unknown }).__nyxSqlite = {
          client,
          store: createSqliteMessageStore(client),
        };
      }, { dbName: DB_NAME, key: KEY });
    } catch (error) {
      if (attempt >= 3 || !/Execution context was destroyed|navigat/i.test(String(error))) {
        throw error;
      }
      continue;
    }

    await page.waitForLoadState('networkidle');
    const mounted = await page.evaluate(
      () => Boolean((window as unknown as { __nyxSqlite?: unknown }).__nyxSqlite),
    );
    if (mounted) return;
    if (attempt >= 3) throw new Error('SQLite handle lost after Vite reload');
  }
}

async function writeRow(page: Page, row: Row): Promise<void> {
  await page.evaluate(async (value) => {
    const handle = (
      window as unknown as {
        __nyxSqlite?: { store: { put(input: Row): Promise<void> } };
      }
    ).__nyxSqlite;
    if (!handle) throw new Error('SQLite handle is not open yet');
    await handle.store.put(value);
  }, row);
}

async function readContents(page: Page, conversationId: string): Promise<string[]> {
  return page.evaluate(async (id) => {
    const handle = (
      window as unknown as {
        __nyxSqlite?: {
          store: {
            listByConversation(input: string): Promise<Array<{ content?: string }>>;
          };
        };
      }
    ).__nyxSqlite;
    if (!handle) throw new Error('SQLite handle is not open yet');
    const rows = await handle.store.listByConversation(id);
    return rows.map((row) => row.content ?? '');
  }, conversationId);
}

async function closeHandle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const handle = (
      window as unknown as {
        __nyxSqlite?: { client?: { close(): Promise<void> } };
      }
    ).__nyxSqlite;
    await handle?.client?.close();
    delete (window as unknown as { __nyxSqlite?: unknown }).__nyxSqlite;
  });
}

test.describe('SQLite OPFS across tabs', () => {
  test.setTimeout(60_000);

  test('two tabs share the database and see each other\'s writes', async ({ page, context }) => {
    const second = await context.newPage();
    try {
      await openHandle(page);
      await openHandle(second);

      for (const tab of [page, second]) {
        await expect.poll(() => tab.evaluate(() => crossOriginIsolated)).toBe(true);
      }

      await writeRow(page, {
        id: 'm1',
        conversationId: CONVERSATION,
        orderBucketMs: 1_000,
        content: 'from the first tab',
      });

      await expect.poll(() => readContents(second, CONVERSATION)).toEqual([
        'from the first tab',
      ]);

      await writeRow(second, {
        id: 'm2',
        conversationId: CONVERSATION,
        orderBucketMs: 2_000,
        content: 'from the second tab',
      });
      await closeHandle(second);

      await expect.poll(() => readContents(page, CONVERSATION)).toEqual([
        'from the first tab',
        'from the second tab',
      ]);
    } finally {
      await closeHandle(page).catch(() => {});
      await second.close();
    }
  });
});
