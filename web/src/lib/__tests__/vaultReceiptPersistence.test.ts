// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A] The aggregate receipt state (`Message.receipt`) must survive a
 * conversation switch and a reload.
 *
 * `upsertMessages` writes an explicit column list, so the receipt is one sealed
 * (`ENC1:`) structural column like `reactions`:
 *   - a write that carries the value stores it;
 *   - a write that does not carry the field (server copy, partial tombstone)
 *     keeps the stored value instead of clearing a tick that is already shown;
 *   - a corrupt envelope drops the receipt only — the row stays readable.
 *
 * Every message here is a tombstone (`isDeletedLocal`), so no crypto runs
 * beyond sealing the receipt column.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

function makeMessagesTable() {
  const rows = new Map<string, Record<string, unknown>>();

  const selected = (selector: string, arg: unknown): Record<string, unknown>[] => {
    const all = [...rows.values()];
    if (selector === '[conversationId+orderBucketMs]') {
      const [convId, bucket] = arg as [string, unknown];
      const owned = all.filter((r) => r.conversationId === convId && typeof r.orderBucketMs === 'number');
      if (typeof bucket === 'number' && Number.isFinite(bucket)) {
        return owned.filter((r) => r.orderBucketMs === bucket);
      }
      return owned.sort((a, b) => (b.orderBucketMs as number) - (a.orderBucketMs as number));
    }
    return all.filter((r) => r.conversationId === arg);
  };

  const queried = (list: Record<string, unknown>[]) => {
    let filterFn: ((r: Record<string, unknown>) => boolean) | undefined;
    let limitCount: number | null = null;
    const api: Record<string, unknown> = {
      between: () => api,
      reverse: () => api,
      filter: (fn: (r: Record<string, unknown>) => boolean) => {
        filterFn = fn;
        return api;
      },
      limit: (n: number) => {
        limitCount = n;
        return api;
      },
      toArray: async () => {
        const out = list.filter((r) => (filterFn ? filterFn(r) : true));
        return limitCount === null ? out : out.slice(0, limitCount);
      },
      primaryKeys: async () => list.map((r) => r.id),
    };
    return api;
  };

  return {
    _rows: rows,
    toArray: async () => [...rows.values()],
    get: async (id: string) => rows.get(id),
    bulkPut: async (items: Record<string, unknown>[]) => {
      for (const item of items) rows.set(item.id as string, item);
    },
    bulkDelete: async (ids: string[]) => {
      for (const id of ids) rows.delete(id);
    },
    where: (selector: string) => ({
      equals: (arg: unknown) => queried(selected(selector, arg)),
      between: (lower: unknown, _upper: unknown) => queried(selected(selector, lower)),
    }),
  };
}

const fakeMessages = makeMessagesTable();

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule');
  return memoryMessageModule(fakeMessages._rows as never);
});

vi.mock('@lib/keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: vi.fn(async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  ),
}));

const { shadowVault } = await import('@lib/shadowVaultDb');

const baseTombstone = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  conversationId: 'c1',
  content: null,
  createdAt: '2026-10-08T10:00:00.000Z',
  senderId: 'u1',
  isDeletedLocal: true,
  ...extra,
});

beforeEach(() => fakeMessages._rows.clear());

describe('ShadowVault — aggregate receipt persistence (docs/44 A)', () => {
  it('writes the receipt and returns it on read', async () => {
    await shadowVault.upsertMessages([baseTombstone('m1', { receipt: 'READ' }) as never]);

    const restored = await shadowVault.getMessagesByConversation('c1', 50);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.receipt).toBe('READ');
  });

  it('stores the raw column sealed', async () => {
    await shadowVault.upsertMessages([baseTombstone('m1', { receipt: 'DELIVERED' }) as never]);

    const raw = String(fakeMessages._rows.get('m1')?.receipt ?? '');
    expect(raw.startsWith('ENC1:')).toBe(true);
    expect(raw).not.toContain('"DELIVERED"');
  });

  it('a write without `receipt` keeps the stored value', async () => {
    await shadowVault.upsertMessages([baseTombstone('m1', { receipt: 'READ' }) as never]);
    const firstRaw = fakeMessages._rows.get('m1')?.receipt;

    // Server copy / partial tombstone: no receipt field.
    await shadowVault.upsertMessages([baseTombstone('m1') as never]);

    expect(fakeMessages._rows.get('m1')?.receipt).toBe(firstRaw);
    const restored = await shadowVault.getMessagesByConversation('c1', 50);
    expect(restored[0]!.receipt).toBe('READ');
  });

  it('a corrupt envelope drops the receipt only — the row stays readable', async () => {
    fakeMessages._rows.set('m-broken', {
      id: 'm-broken',
      conversationId: 'c1',
      content: null,
      createdAt: '2026-10-08T09:00:00.000Z',
      senderId: 'u2',
      isDeletedLocal: true,
      receipt: 'ENC1:' + Buffer.from('not-a-receipt', 'utf8').toString('base64'),
    });
    await shadowVault.normalizeOrderIndex();

    const restored = await shadowVault.getMessagesByConversation('c1', 50);
    const broken = restored.find((m) => m.id === 'm-broken');
    expect(broken).toBeTruthy();
    expect(broken!.receipt).toBeUndefined();
  });
});
