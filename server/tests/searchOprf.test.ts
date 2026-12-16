// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SEARCH_OPRF_SUITE,
  blindSearchIdentifier,
  deriveSearchOprfServerKeys,
  evaluateSearchOprfBlinded,
  finalizeSearchOprfIndex,
} from '@nyx/shared';
import {
  evaluateSearchOprf,
  isSearchOprfEnabled,
  searchOprfIndexForIdentifier,
} from '../src/utils/searchOprf.js';

function identifier(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill);
}

test('oprf: server key is deterministic from the seed and different for another seed', () => {
  const a = deriveSearchOprfServerKeys(identifier(7));
  const b = deriveSearchOprfServerKeys(identifier(7));
  const c = deriveSearchOprfServerKeys(identifier(8));
  assert.deepEqual(a.secretKey, b.secretKey);
  assert.deepEqual(a.publicKey, b.publicKey);
  assert.notDeepEqual(a.secretKey, c.secretKey);
  assert.equal(a.secretKey.length, 32);
  assert.equal(a.publicKey.length, 32);
});

test('oprf: blind -> evaluate -> finalize produces a stable 64-hex index', () => {
  const input = identifier(1);
  const first = blindSearchIdentifier(input);
  const second = blindSearchIdentifier(input);
  assert.equal(first.blinded.length, 32);
  assert.equal(second.blinded.length, 32);
  assert.notDeepEqual(first.blinded, second.blinded, 'a new blind must differ');

  const firstIndex = finalizeSearchOprfIndex(
    first.input,
    first.blind,
    evaluateSearchOprf(first.blinded),
  );
  const secondIndex = finalizeSearchOprfIndex(
    second.input,
    second.blind,
    evaluateSearchOprf(second.blinded),
  );

  assert.match(firstIndex, /^[a-f0-9]{64}$/);
  assert.equal(firstIndex, secondIndex);
  assert.equal(SEARCH_OPRF_SUITE, 'ristretto255-SHA512');
});

test('oprf: different identifiers produce different indexes', () => {
  const one = blindSearchIdentifier(identifier(1));
  const two = blindSearchIdentifier(identifier(2));
  const oneIndex = finalizeSearchOprfIndex(one.input, one.blind, evaluateSearchOprf(one.blinded));
  const twoIndex = finalizeSearchOprfIndex(two.input, two.blind, evaluateSearchOprf(two.blinded));
  assert.notEqual(oneIndex, twoIndex);
});

test('oprf: wrong element lengths rejected', () => {
  assert.throws(() => blindSearchIdentifier(new Uint8Array(31)));
  assert.throws(() => evaluateSearchOprfBlinded(identifier(1), new Uint8Array(31)));
  assert.throws(() => evaluateSearchOprf(new Uint8Array(31)));
});

test('oprf: PIR_OPRF_ENABLED gate only accepts 1/true', () => {
  const previous = process.env.PIR_OPRF_ENABLED;
  try {
    process.env.PIR_OPRF_ENABLED = '1';
    assert.equal(isSearchOprfEnabled(), true);
    process.env.PIR_OPRF_ENABLED = 'true';
    assert.equal(isSearchOprfEnabled(), true);
    process.env.PIR_OPRF_ENABLED = 'on';
    assert.equal(isSearchOprfEnabled(), false);
    delete process.env.PIR_OPRF_ENABLED;
    assert.equal(isSearchOprfEnabled(), false);
  } finally {
    if (previous === undefined) delete process.env.PIR_OPRF_ENABLED;
    else process.env.PIR_OPRF_ENABLED = previous;
  }
});

test('oprf: the server-side index matches client blind/evaluate/finalize', () => {
  const previous = process.env.PIR_OPRF_ENABLED;
  try {
    process.env.PIR_OPRF_ENABLED = '1';
    const raw = identifier(9);
    const encoded = Buffer.from(raw).toString('base64url');
    const client = blindSearchIdentifier(raw);
    const expected = finalizeSearchOprfIndex(
      client.input,
      client.blind,
      evaluateSearchOprf(client.blinded),
    );

    assert.equal(searchOprfIndexForIdentifier(encoded), expected);
    assert.equal(searchOprfIndexForIdentifier('not-base64url'), null);
    assert.equal(searchOprfIndexForIdentifier(Buffer.from([1, 2, 3]).toString('base64url')), null);
  } finally {
    if (previous === undefined) delete process.env.PIR_OPRF_ENABLED;
    else process.env.PIR_OPRF_ENABLED = previous;
  }
});

test('oprf: the index helper does not compute when the gate is off', () => {
  const previous = process.env.PIR_OPRF_ENABLED;
  try {
    delete process.env.PIR_OPRF_ENABLED;
    const encoded = Buffer.from(identifier(9)).toString('base64url');
    assert.equal(searchOprfIndexForIdentifier(encoded), null);
  } finally {
    if (previous !== undefined) process.env.PIR_OPRF_ENABLED = previous;
  }
});
