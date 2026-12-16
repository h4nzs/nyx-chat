// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import {
  MessageSearchIndex,
  SEARCH_INDEX_MAX_MESSAGES,
  searchRowFingerprint,
  tokenizeSearchText,
} from '../searchIndex';

function matchesSubstring(index: MessageSearchIndex, conversationId: string, query: string, texts: Record<string, string>): void {
  const legacy = Object.entries(texts)
    .filter(([, text]) => text.toLowerCase().includes(query.toLowerCase()))
    .map(([id]) => id);
  const candidates = index.candidates(conversationId, query).filter((id) => texts[id] !== undefined);
  for (const id of legacy) {
    expect(candidates).toContain(id);
  }
}

describe('tokenizeSearchText', () => {
  it('splits Unicode letters/digits and normalizes to lowercase', () => {
    expect(tokenizeSearchText('Hello, World!')).toEqual(['hello', 'world']);
    expect(tokenizeSearchText('walk-walk_2x')).toEqual(['walk', 'walk', '2x']);
    expect(tokenizeSearchText('café')).toEqual(['café']);
    expect(tokenizeSearchText('!!!')).toEqual([]);
    expect(tokenizeSearchText('')).toEqual([]);
  });
});

describe('searchRowFingerprint', () => {
  it('changes when content changes, stable when the same', () => {
    const a = searchRowFingerprint({ content: 'ENC1:aaaa' });
    const b = searchRowFingerprint({ content: 'ENC1:aaaa' });
    const c = searchRowFingerprint({ content: 'ENC1:bbbb' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('distinguishes tombstone / view-once without decryption', () => {
    const plain = searchRowFingerprint({ content: 'ENC1:aaaa' });
    const tombstone = searchRowFingerprint({ content: 'ENC1:aaaa', isDeletedLocal: 'ENC1:dHJ1ZQ==' });
    const viewOnce = searchRowFingerprint({ content: 'ENC1:aaaa', isViewOnce: 'ENC1:dHJ1ZQ==' });
    expect(tombstone).not.toBe(plain);
    expect(viewOnce).not.toBe(plain);
  });
});

describe('MessageSearchIndex', () => {
  const texts: Record<string, string> = {
    m1: 'Hello world from Alice',
    m2: 'hello there, world traveler',
    m3: 'unrelated message',
    m4: 'WORLD only',
  };

  const build = () => {
    const index = new MessageSearchIndex();
    for (const [id, text] of Object.entries(texts)) index.add(id, 'c1', text);
    return index;
  };

  it('finds messages with AND across tokens (all tokens must be present)', () => {
    const index = build();
    expect(index.candidates('c1', 'hello world').sort()).toEqual(['m1', 'm2']);
    expect(index.candidates('c1', 'hello unrelated').sort()).toEqual([]);
  });

  it('still matches queries cutting across word boundaries (old substring semantics)', () => {
    const index = build();
    for (const query of ['o wor', 'llo wo', 'LO WO']) {
      matchesSubstring(index, 'c1', query, texts);
      const verified = index
        .candidates('c1', query)
        .filter((id) => texts[id]!.toLowerCase().includes(query.toLowerCase()));
      expect(verified).toEqual(['m1']);
    }
  });

  it('case-insensitive', () => {
    const index = build();
    expect(index.candidates('c1', 'WoRlD').sort()).toEqual(['m1', 'm2', 'm4']);
  });

  it('does not mix conversations', () => {
    const index = new MessageSearchIndex();
    index.add('m1', 'c1', 'hello world');
    index.add('m2', 'c2', 'hello world');
    expect(index.candidates('c1', 'hello')).toEqual(['m1']);
    expect(index.candidates('c2', 'hello')).toEqual(['m2']);
  });

  it('removes unsent/missing messages from the index', () => {
    const index = build();
    index.remove('m1');
    expect(index.candidates('c1', 'alice')).toEqual([]);
    expect(index.candidates('c1', 'hello').sort()).toEqual(['m2']);
    expect(index.size).toBe(3);
  });

  it('idempotent when the same message is re-added', () => {
    const index = build();
    index.add('m1', 'c1', 'Hello world from Alice');
    expect(index.size).toBe(4);
  });

  it('respects the candidate limit for very common queries', () => {
    const index = build();
    expect(index.candidates('c1', 'e', 2)).toHaveLength(2);
  });

  it('returns candidates in index order (old→new)', () => {
    const index = build();
    expect(index.candidates('c1', 'world')).toEqual(['m1', 'm2', 'm4']);
  });

  it('drops the oldest conversation when over the memory limit', () => {
    const index = new MessageSearchIndex({ maxMessages: 3 });
    index.add('a1', 'c1', 'alpha one');
    index.add('a2', 'c1', 'alpha two');
    index.add('b1', 'c2', 'beta one');
    expect(index.size).toBe(3);

    index.candidates('c1', 'alpha');
    index.add('c1x', 'c3', 'gamma one');

    expect(index.candidates('c2', 'beta')).toEqual([]);
    expect(index.candidates('c1', 'alpha').sort()).toEqual(['a1', 'a2']);
    expect(index.size).toBeLessThanOrEqual(3);
  });

  it('clear empties the whole index', () => {
    const index = build();
    index.clear();
    expect(index.size).toBe(0);
    expect(index.conversationCount).toBe(0);
    expect(index.candidates('c1', 'hello')).toEqual([]);
  });

  it('production limits match the documented constants', () => {
    expect(SEARCH_INDEX_MAX_MESSAGES).toBe(20_000);
  });
});
