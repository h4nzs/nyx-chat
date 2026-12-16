// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock('../api', () => ({
  api: apiMock,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

import {
  callRelayTokenFor,
  ensureCallRelayTokens,
  isCallRelayToken,
  resetCallRelayTokenCache,
  userIdForCallRelayToken,
} from '../callRelayTokens';

const PEER = 'user-11111111-2222-3333-4444-555555555555';
const OTHER = 'user-99999999-8888-7777-6666-555555555555';

const tokenA = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const tokenB = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const tokenC = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

beforeEach(() => {
  apiMock.mockReset();
  resetCallRelayTokenCache();
});

describe('isCallRelayToken', () => {
  it('accepts 32 base64url characters and rejects userId', () => {
    expect(isCallRelayToken(tokenA)).toBe(true);
    expect(isCallRelayToken('Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab')).toBe(true);
    expect(isCallRelayToken(`${tokenA.slice(0, 31)}+`)).toBe(false);
    expect(isCallRelayToken(PEER)).toBe(false);
    expect(isCallRelayToken(tokenA.slice(0, 31))).toBe(false);
    expect(isCallRelayToken(null)).toBe(false);
  });
});

describe('ensureCallRelayTokens', () => {
  it('one request for many peers, and only for ids not yet cached', async () => {
    apiMock.mockResolvedValueOnce({ self: tokenC, peers: { [PEER]: tokenA, [OTHER]: tokenB } });

    await ensureCallRelayTokens([PEER, OTHER, PEER, '']);
    expect(apiMock).toHaveBeenCalledTimes(1);
    const [path, options] = apiMock.mock.calls[0] as [string, { body: string }];
    expect(path).toBe('/api/call-tokens');
    expect(JSON.parse(options.body)).toEqual({ userIds: [PEER, OTHER] });

    await ensureCallRelayTokens([PEER, OTHER]);
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('ignores non-token values (userId never enters the cache)', async () => {
    apiMock.mockResolvedValueOnce({ self: tokenC, peers: { [PEER]: PEER } });
    await ensureCallRelayTokens([PEER]);
    expect(await callRelayTokenFor(PEER)).toBeNull();
  });
});

describe('callRelayTokenFor', () => {
  it('returns peer tokens and reuses them from cache', async () => {
    apiMock.mockResolvedValueOnce({ self: tokenC, peers: { [PEER]: tokenA } });

    expect(await callRelayTokenFor(PEER)).toBe(tokenA);
    expect(await callRelayTokenFor(PEER)).toBe(tokenA);
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('API failure → null (fail-closed), does not throw', async () => {
    apiMock.mockRejectedValueOnce(new Error('network down'));
    expect(await callRelayTokenFor(PEER)).toBeNull();
  });
});

describe('userIdForCallRelayToken', () => {
  it('maps an incoming packet to userId then caches the mapping', async () => {
    apiMock.mockResolvedValueOnce({ users: { [tokenA]: PEER } });

    expect(await userIdForCallRelayToken(tokenA)).toBe(PEER);
    expect(await userIdForCallRelayToken(tokenA)).toBe(PEER);
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it('wrong shape → null without calling the API', async () => {
    expect(await userIdForCallRelayToken(PEER)).toBeNull();
    expect(await userIdForCallRelayToken('x'.repeat(31))).toBeNull();
    expect(apiMock).not.toHaveBeenCalled();
  });

  it('unknown server token → null', async () => {
    apiMock.mockResolvedValueOnce({ users: { [tokenA]: null } });
    expect(await userIdForCallRelayToken(tokenA)).toBeNull();
  });

  it('broken/non-string answer → null (does not throw)', async () => {
    apiMock.mockResolvedValueOnce({ users: { [tokenA]: 42 } });
    expect(await userIdForCallRelayToken(tokenA)).toBeNull();

    apiMock.mockRejectedValueOnce(new Error('boom'));
    expect(await userIdForCallRelayToken(tokenB)).toBeNull();
  });
});
