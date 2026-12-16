// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const kv = vi.hoisted(() => new Map<string, unknown>());
const receive = vi.hoisted(() => vi.fn());

vi.mock('@lib/storage/sqliteMessages', () => ({
  openSqliteKvStore: async () => ({
    get: async (key: string) => kv.get(key),
    put: async (row: { key: string; value: unknown }) => {
      kv.set(row.key, row.value);
    },
    delete: async (key: string) => {
      kv.delete(key);
    },
    deleteByPrefix: async (prefix: string) => {
      for (const key of kv.keys()) if (key.startsWith(prefix)) kv.delete(key);
    },
    clear: async () => kv.clear(),
    keys: async () => [...kv.keys()],
  }),
}));

vi.mock('../linkHistoryImport', () => ({
  receiveLinkedHistory: receive,
}));

import {
  HISTORY_RETRY_KEY,
  autoRetryLinkedHistory,
  clearHistoryImportPending,
  hasPendingHistoryImport,
  markHistoryImportPending,
  resetLinkHistoryRetryStateForTests,
  retryLinkedHistory,
} from '../linkHistoryRetry';

beforeEach(() => {
  kv.clear();
  receive.mockReset();
  resetLinkHistoryRetryStateForTests();
});

describe('history import marker', () => {
  it('mark → pending, clear → not pending', async () => {
    await markHistoryImportPending();
    expect(kv.get(HISTORY_RETRY_KEY)).toBe(true);
    expect(await hasPendingHistoryImport()).toBe(true);

    await clearHistoryImportPending();
    expect(await hasPendingHistoryImport()).toBe(false);
  });
});

describe('retryLinkedHistory', () => {
  it('does not touch the server when there is no marker', async () => {
    const outcome = await retryLinkedHistory();
    expect(outcome).toEqual({ status: 'idle' });
    expect(receive).not.toHaveBeenCalled();
  });

  it('successful import clears the marker and forwards progress', async () => {
    await markHistoryImportPending();
    const onProgress = vi.fn();
    receive.mockResolvedValue({ records: 7, messages: 5, size: 2048 });

    const outcome = await retryLinkedHistory({ onProgress });

    expect(outcome).toEqual({ status: 'imported', records: 7, messages: 5 });
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive.mock.calls[0]![0]).toEqual({ onProgress });
    expect(await hasPendingHistoryImport()).toBe(false);
  });

  it('server with no archive (null) is treated as done — the marker is cleared', async () => {
    await markHistoryImportPending();
    receive.mockResolvedValue(null);

    const outcome = await retryLinkedHistory();

    expect(outcome).toEqual({ status: 'expired' });
    expect(await hasPendingHistoryImport()).toBe(false);
  });

  it('failure keeps the marker so it can be retried', async () => {
    await markHistoryImportPending();
    const error = new Error('offline');
    receive.mockRejectedValue(error);

    const outcome = await retryLinkedHistory();

    expect(outcome).toEqual({ status: 'failed', error });
    expect(await hasPendingHistoryImport()).toBe(true);
  });

  it('two concurrent attempts download only once', async () => {
    await markHistoryImportPending();
    let release: (value: unknown) => void = () => {};
    receive.mockReturnValue(new Promise((resolve) => { release = resolve; }));

    const first = retryLinkedHistory();
    const second = retryLinkedHistory();
    release({ records: 1, messages: 1, size: 10 });

    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(receive).toHaveBeenCalledTimes(1);
  });
});

describe('autoRetryLinkedHistory', () => {
  it('tries only once per app start', async () => {
    await markHistoryImportPending();
    receive.mockRejectedValue(new Error('offline'));

    const first = await autoRetryLinkedHistory();
    const second = await autoRetryLinkedHistory();

    expect(first?.status).toBe('failed');
    expect(second).toBeNull();
    expect(receive).toHaveBeenCalledTimes(1);
  });
});
