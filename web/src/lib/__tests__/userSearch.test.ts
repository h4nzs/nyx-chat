// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { SEARCH_QUERY_SLOT_CHARS, paddedSearchPath } from '../userSearch';

const HASH_43 = 'A'.repeat(43);
const HASH_64 = 'a'.repeat(64);

describe('paddedSearchPath', () => {
  it('keeps q as-is (encoded)', () => {
    expect(paddedSearchPath(HASH_43, () => 0.5)).toContain(`q=${HASH_43}`);
    expect(paddedSearchPath(HASH_64, () => 0.5)).toContain(`q=${HASH_64}`);
  });

  it('same length for 43-char and 64-hex hashes', () => {
    const a = paddedSearchPath(HASH_43, () => 0.25);
    const b = paddedSearchPath(HASH_64, () => 0.75);
    expect(a.length).toBe(b.length);
  });

  it('pad fills the remaining slots up to 64 characters and is always base64url', () => {
    const pad = paddedSearchPath(HASH_43, () => 0.5).split('&pad=')[1] ?? '';
    expect(pad).toHaveLength(SEARCH_QUERY_SLOT_CHARS - HASH_43.length);
    expect(pad).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('a 64-hex hash needs no extra padding (slots already full)', () => {
    const pad = paddedSearchPath(HASH_64, () => 0.5).split('&pad=')[1] ?? '';
    expect(pad).toBe('');
  });

  it('padding differs per call (not deterministic)', () => {
    const a = paddedSearchPath(HASH_43, () => 0.1).split('&pad=')[1];
    const b = paddedSearchPath(HASH_43, () => 0.9).split('&pad=')[1];
    expect(a).not.toBe(b);
  });
});
