// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { KT_SUBJECT_MISS_RETRY_MS, clearKtSubjectCache, resolvePeerUsername } from '../ktSubject';

const PEER = 'peer-1';

beforeEach(() => {
  clearKtSubjectCache();
  vi.restoreAllMocks();
});

describe('resolvePeerUsername', () => {
  it('uses the RAM profile first (no decryption)', async () => {
    const decryptProfile = vi.fn(async () => ({ username: 'from-decryption' }));
    const contactProfile = vi.fn(async () => 'ciphertext');

    const username = await resolvePeerUsername(PEER, {
      cachedProfiles: () => ({ [PEER]: { username: '  alice  ' } }),
      decryptProfile,
      contactProfile,
    });

    expect(username).toBe('alice');
    expect(decryptProfile).not.toHaveBeenCalled();
    expect(contactProfile).not.toHaveBeenCalled();
  });

  it('falls back to plain-id alias + conversation profile decryption', async () => {
    const decryptProfile = vi.fn(async () => ({ username: 'bob' }));

    const username = await resolvePeerUsername(PEER, {
      cachedProfiles: () => ({ [`${PEER}_${'a'.repeat(32)}`]: { username: 'bob' } }),
      participant: () => ({ encryptedProfile: 'cipher-participant' }),
      decryptProfile,
    });

    expect(username).toBe('bob');
    expect(decryptProfile).not.toHaveBeenCalled();
  });

  it('decrypts the conversation encryptedProfile when the username is not yet known', async () => {
    const decryptProfile = vi.fn(async () => ({ username: 'carol' }));

    const username = await resolvePeerUsername(PEER, {
      cachedProfiles: () => ({}),
      participant: () => ({ encryptedProfile: 'cipher-participant' }),
      contactProfile: async () => 'cipher-contact',
      decryptProfile,
    });

    expect(username).toBe('carol');
    expect(decryptProfile).toHaveBeenCalledTimes(1);
    expect(decryptProfile).toHaveBeenCalledWith(PEER, 'cipher-participant');
  });

  it('uses the stored contact when the conversation has no profile', async () => {
    const decryptProfile = vi.fn(async (_userId: string, ciphertext: string) =>
      ciphertext === 'cipher-contact' ? { username: 'dave' } : null
    );

    const username = await resolvePeerUsername(PEER, {
      cachedProfiles: () => ({}),
      participant: () => ({}),
      contactProfile: async () => 'cipher-contact',
      decryptProfile,
    });

    expect(username).toBe('dave');
  });

  it('username not found / empty = undefined (fail-open, does not throw)', async () => {
    const username = await resolvePeerUsername(PEER, {
      cachedProfiles: () => ({ [PEER]: { username: '   ' } }),
      participant: () => ({}),
      contactProfile: async () => null,
      decryptProfile: async () => ({ name: 'Encrypted User' } as { username?: string }),
    });

    expect(username).toBeUndefined();
  });

  it('decryption failure does not throw, is held briefly, then succeeds and is cached', async () => {
    let calls = 0;
    const decryptProfile = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('vault locked');
      return { username: 'erin' };
    });
    const deps = {
      cachedProfiles: () => ({}),
      participant: () => ({ encryptedProfile: 'cipher' }),
      contactProfile: async () => null,
      decryptProfile,
    };

    expect(await resolvePeerUsername(PEER, deps, 1_000)).toBeUndefined();

    expect(await resolvePeerUsername(PEER, deps, 2_000)).toBeUndefined();
    expect(decryptProfile).toHaveBeenCalledTimes(1);

    expect(await resolvePeerUsername(PEER, deps, 1_000 + KT_SUBJECT_MISS_RETRY_MS + 1)).toBe('erin');

    expect(await resolvePeerUsername(PEER, deps, 10_000_000)).toBe('erin');
    expect(decryptProfile).toHaveBeenCalledTimes(2);
  });

  it('clearKtSubjectCache also releases the failure-hold window', async () => {
    const deps = {
      cachedProfiles: () => ({}),
      participant: () => ({}),
      contactProfile: async () => null,
      decryptProfile: async () => null,
    };

    expect(await resolvePeerUsername(PEER, deps, 1_000)).toBeUndefined();
    expect(await resolvePeerUsername(PEER, deps, 1_001)).toBeUndefined();

    clearKtSubjectCache();

    const decryptProfile = vi.fn(async () => ({ username: 'grace' }));
    expect(
      await resolvePeerUsername(PEER, { ...deps, participant: () => ({ encryptedProfile: 'c' }), decryptProfile }, 1_002)
    ).toBe('grace');
  });

  it('cache is dropped by clearKtSubjectCache (wipe / new vault)', async () => {
    const decryptProfile = vi.fn(async () => ({ username: 'frank' }));
    const deps = {
      cachedProfiles: () => ({}),
      participant: () => ({ encryptedProfile: 'cipher' }),
      contactProfile: async () => null,
      decryptProfile,
    };

    expect(await resolvePeerUsername(PEER, deps)).toBe('frank');
    clearKtSubjectCache();
    expect(await resolvePeerUsername(PEER, deps)).toBe('frank');
    expect(decryptProfile).toHaveBeenCalledTimes(2);
  });
});
