// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KT_GOSSIP_PREFIX } from '../storage/ktKv';

const { rows, kv } = vi.hoisted(() => {
  const rows = new Map<string, { id: string; blob: string }>();
  const kv = {
    get: async (key: string) => rows.get(key),
    put: async (item: { key: string; value: { id: string; blob: string } }) => {
      rows.set(item.key, item.value);
    },
    delete: async (key: string) => {
      rows.delete(key);
    },
    clear: async () => {
      rows.clear();
    },
    keys: async () => [...rows.keys()],
    deleteByPrefix: async (prefix: string) => {
      for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key);
    },
  };
  return { rows, kv };
});
let storeAvailable = true;

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => {
    if (!storeAvailable) throw new Error('SQLite not available');
    return kv;
  },
}));

vi.mock('@lib/keychainDb', () => ({
  AT_REST_PREFIX: 'ENC1:',
  encryptValueAtRest: vi.fn(async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')),
  decryptValueAtRest: vi.fn(async (stored: string) =>
    stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
  ),
}));

const {
  KT_GOSSIP_FIELD,
  KT_GOSSIP_ROW_ID,
  createKtGossip,
  evaluateGossipHead,
  extractTreeHeadField,
  getLocalAnchor,
  ktGossip,
  loadStoredAnchor,
  parseHeadAnchor,
  recordPeerTreeHead,
  resetKtGossipForTests,
  resetLocalAnchorForTests,
  setLocalAnchor,
  storeAnchor,
  treeHeadField,
} = await import('../ktGossip');

const ROOT_A = 'aa'.repeat(32);
const ROOT_B = 'bb'.repeat(32);

interface MemoryStorage {
  value: string | undefined;
  writes: number;
}

function memoryStorage(): { storage: { read: () => Promise<string | undefined>; write: (value: string) => Promise<void> }; state: MemoryStorage } {
  const state: MemoryStorage = { value: undefined, writes: 0 };
  return {
    state,
    storage: {
      read: async () => state.value,
      write: async (value: string) => {
        state.writes += 1;
        state.value = value;
      },
    },
  };
}

beforeEach(() => {
  rows.clear();
  storeAvailable = true;
  resetKtGossipForTests();
});

describe('field gossip di payload ter-seal', () => {
  it('round-trip through the real message payload (contract with crypto.ts)', () => {
    const payload = JSON.stringify({
      content: 'hai',
      senderId: 'u1',
      senderDeviceKey: 'k',
      ...treeHeadField({ root: ROOT_A, treeSize: 42 }),
    });

    expect(extractTreeHeadField(payload)).toEqual({ root: ROOT_A, treeSize: 42 });
    expect(JSON.parse(payload)).toMatchObject({ content: 'hai', senderId: 'u1' });
  });

  it('no anchor → no field at all (new clients unchanged)', () => {
    expect(treeHeadField(null)).toEqual({});
    expect(treeHeadField(undefined)).toEqual({});
    expect(treeHeadField({ root: ROOT_A.toUpperCase(), treeSize: 1 })).toEqual({});
    expect(treeHeadField({ root: ROOT_A, treeSize: 0 })).toEqual({});
    expect(JSON.parse(JSON.stringify({ content: 'x', ...treeHeadField(null) }))).toEqual({ content: 'x' });
  });

  it('defensive read: an odd peer payload means "no gossip"', () => {
    const cases = [
      'not json',
      '',
      'null',
      '[]',
      JSON.stringify({ content: 'x' }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: null }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: 'aa'.repeat(32) }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A.toUpperCase(), s: 5 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: 'aa', s: 5 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A, s: 0 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A, s: -3 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A, s: 1.5 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A, s: 2_000_000_000 } }),
      JSON.stringify({ [KT_GOSSIP_FIELD]: { r: ROOT_A, s: '5' } }),
    ];
    for (const value of cases) expect(extractTreeHeadField(value)).toBeUndefined();
  });

  it('parseHeadAnchor rejects shapes that cannot be a tree head', () => {
    expect(parseHeadAnchor({ r: ROOT_A, s: 7 })).toEqual({ root: ROOT_A, treeSize: 7 });
    expect(parseHeadAnchor(null)).toBeUndefined();
    expect(parseHeadAnchor({ r: ROOT_A, s: 7, extra: 1 })).toEqual({ root: ROOT_A, treeSize: 7 });
  });
});

describe('evaluateGossipHead', () => {
  it('same size + same root = consistent', () => {
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 10 }, { root: ROOT_A, treeSize: 10 })).toBe('consistent');
  });

  it('same size + different root = split-view (one tree, one root per size)', () => {
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 10 }, { root: ROOT_B, treeSize: 10 })).toBe('split-view');
  });

  it('different sizes = information only, not an accusation', () => {
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 10 }, { root: ROOT_B, treeSize: 11 })).toBe('peer-ahead');
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 10 }, { root: ROOT_B, treeSize: 9 })).toBe('peer-stale');
  });

  it('without a local anchor (or an invalid peer head) it concludes nothing', () => {
    expect(evaluateGossipHead(null, { root: ROOT_A, treeSize: 1 })).toBe('no-anchor');
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 1 }, null)).toBe('no-anchor');
    expect(evaluateGossipHead({ root: ROOT_A, treeSize: 1 }, { root: 'zz', treeSize: 1 })).toBe('no-anchor');
  });
});

describe('createKtGossip', () => {
  it('records the peer head and compares it with the local anchor', async () => {
    const { storage } = memoryStorage();
    const store = createKtGossip({ storage });
    setLocalAnchor({ root: ROOT_A, treeSize: 10 });

    expect(await store.recordPeerHead('conv-1', { r: ROOT_A, s: 10 })).toBe('consistent');
    expect(await store.recordPeerHead('conv-1', { r: ROOT_B, s: 10 })).toBe('split-view');
    expect(await store.list()).toEqual([
      { peerId: 'conv-1', head: { root: ROOT_B, treeSize: 10 }, at: expect.any(Number), verdict: 'split-view' },
    ]);
    expect(await store.splitViews()).toHaveLength(1);
  });

  it('an unchanged head is not rewritten (consecutive messages do not write the DB)', async () => {
    const { storage, state } = memoryStorage();
    const store = createKtGossip({ storage });
    setLocalAnchor({ root: ROOT_A, treeSize: 10 });

    await store.recordPeerHead('conv-1', { r: ROOT_A, s: 10 });
    expect(state.writes).toBe(1);
    await store.recordPeerHead('conv-1', { r: ROOT_A, s: 10 });
    await store.recordPeerHead('conv-1', { r: ROOT_A, s: 10 });
    expect(state.writes).toBe(1);

    await store.recordPeerHead('conv-1', { r: ROOT_B, s: 11 });
    expect(state.writes).toBe(2);
  });

  it('reports split-view to listeners, once per change', async () => {
    const { storage } = memoryStorage();
    const onSplitView = vi.fn();
    const store = createKtGossip({ storage, onSplitView });
    setLocalAnchor({ root: ROOT_A, treeSize: 10 });

    await store.recordPeerHead('conv-1', { r: ROOT_B, s: 10 });
    expect(onSplitView).toHaveBeenCalledTimes(1);

    const record = onSplitView.mock.calls[0]![0] as { peerId: string; verdict: string };
    expect(record).toMatchObject({ peerId: 'conv-1', verdict: 'split-view' });

    await store.recordPeerHead('conv-1', { r: ROOT_B, s: 10 });
    expect(onSplitView).toHaveBeenCalledTimes(1);
  });

  it('an invalid head does not enter storage', async () => {
    const { storage, state } = memoryStorage();
    const store = createKtGossip({ storage });
    expect(await store.recordPeerHead('conv-1', { r: 'not-hex', s: 1 })).toBe('no-anchor');
    expect(await store.recordPeerHead('conv-1', null)).toBe('no-anchor');
    expect(state.writes).toBe(0);
    expect(await store.list()).toEqual([]);
  });

  it('limits the number of stored peers (old peers dropped)', async () => {
    const { storage, state } = memoryStorage();
    const store = createKtGossip({ storage, maxPeers: 2, now: () => 1 });
    setLocalAnchor({ root: ROOT_A, treeSize: 1 });

    await store.recordPeerHead('conv-1', { r: ROOT_A, s: 1 });
    await store.recordPeerHead('conv-2', { r: ROOT_A, s: 1 });
    await store.recordPeerHead('conv-3', { r: ROOT_A, s: 1 });

    const keys = (await store.list()).map((record) => record.peerId);
    expect(keys).toHaveLength(2);
    expect(keys).toContain('conv-3');
    expect(keys).not.toContain('conv-1');
    expect(Object.keys(JSON.parse(state.value!))).toEqual(['a', 'p']);
  });

  it('forget/clear work, and a corrupt row does not throw', async () => {
    const { storage, state } = memoryStorage();
    const store = createKtGossip({ storage });
    setLocalAnchor({ root: ROOT_A, treeSize: 10 });
    await store.recordPeerHead('conv-1', { r: ROOT_A, s: 10 });
    await store.recordPeerHead('conv-2', { r: ROOT_A, s: 10 });

    await store.forget('conv-1');
    expect((await store.list()).map((record) => record.peerId)).toEqual(['conv-2']);

    await store.clear();
    expect(await store.list()).toEqual([]);

    state.value = 'not json';
    expect(await store.list()).toEqual([]);
    expect(await store.recordPeerHead('conv-3', { r: ROOT_A, s: 10 })).toBe('consistent');
  });

  it('the anchor survives across instances (reload does not delete the anchor)', async () => {
    const { storage, state } = memoryStorage();
    const first = createKtGossip({ storage });
    await first.setAnchor({ root: ROOT_A, treeSize: 10 });
    expect(state.value).toBeDefined();

    resetLocalAnchorForTests();
    expect(getLocalAnchor()).toBeNull();

    const second = createKtGossip({ storage });
    expect(await second.loadAnchor()).toEqual({ root: ROOT_A, treeSize: 10 });
    expect(getLocalAnchor()).toEqual({ root: ROOT_A, treeSize: 10 });
    await second.recordPeerHead('conv-1', { r: ROOT_B, s: 10 });
    expect(await second.splitViews()).toHaveLength(1);
  });
});

describe('production adapter (SQLite KvStore, sealed)', () => {
  it('stores one sealed row and loads the anchor back', async () => {
    await storeAnchor({ root: ROOT_A, treeSize: 42 });

    const row = rows.get(`${KT_GOSSIP_PREFIX}${KT_GOSSIP_ROW_ID}`)!;
    expect(row).toBeDefined();
    expect(row.blob.startsWith('ENC1:')).toBe(true);
    expect(row.blob).not.toContain(ROOT_A);

    resetLocalAnchorForTests();
    expect(await loadStoredAnchor()).toEqual({ root: ROOT_A, treeSize: 42 });
  });

  it('recordPeerTreeHead records the verdict and stays fail-open without a table', async () => {
    await storeAnchor({ root: ROOT_A, treeSize: 10 });
    expect(await recordPeerTreeHead('conv-1', { r: ROOT_B, s: 10 })).toBe('split-view');
    expect(await ktGossip().splitViews()).toHaveLength(1);

    storeAvailable = false;
    resetKtGossipForTests();
    await expect(recordPeerTreeHead('conv-2', { r: ROOT_A, s: 10 })).resolves.toBe('no-anchor');
    await expect(storeAnchor({ root: ROOT_A, treeSize: 11 })).resolves.toBeUndefined();
    expect(getLocalAnchor()).toEqual({ root: ROOT_A, treeSize: 11 });
  });
});
