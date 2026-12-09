// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 B] Paged one-time prekeys. The wire format to the client is
 * unchanged: one key per bundle. What changed is storage, so these tests lock
 * the packing rules (consecutive ids, exact X-Wing length) and the slicing that
 * reconstructs `{ keyId, pqPublicKey }` from a page offset.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'buffer'
import { XWING_PUBLIC_KEY_BYTES } from '@nyx/shared'
import { MAX_PREKEY_PAGE_SIZE, packPreKeyPage, readPreKeyAt } from '../src/utils/preKeyPage.js'

function key (fill: number): Buffer {
  return Buffer.alloc(XWING_PUBLIC_KEY_BYTES, fill)
}

test('packPreKeyPage concatenates consecutive keys into one page', () => {
  const page = packPreKeyPage([
    { keyId: 10, pqPublicKey: key(1) },
    { keyId: 11, pqPublicKey: key(2) },
    { keyId: 12, pqPublicKey: key(3) }
  ])

  assert.equal(page.startKeyId, 10)
  assert.equal(page.endKeyId, 12)
  assert.equal(page.pqPublicKeys.length, 3 * XWING_PUBLIC_KEY_BYTES)
  assert.deepEqual(
    page.pqPublicKeys,
    Buffer.concat([key(1), key(2), key(3)])
  )
})

test('packPreKeyPage rejects an empty page', () => {
  assert.throws(() => packPreKeyPage([]), /At least one one-time pre-key/)
})

test('packPreKeyPage enforces the page size cap', () => {
  const keys = Array.from({ length: MAX_PREKEY_PAGE_SIZE + 1 }, (_, i) => ({
    keyId: i,
    pqPublicKey: key(i % 256)
  }))
  assert.throws(() => packPreKeyPage(keys), /at most 100 keys/)
})

test('packPreKeyPage rejects non-consecutive or descending ids', () => {
  assert.throws(
    () => packPreKeyPage([
      { keyId: 10, pqPublicKey: key(1) },
      { keyId: 12, pqPublicKey: key(2) }
    ]),
    /consecutive and ascending/
  )
  assert.throws(
    () => packPreKeyPage([
      { keyId: 10, pqPublicKey: key(1) },
      { keyId: 9, pqPublicKey: key(2) }
    ]),
    /consecutive and ascending/
  )
})

test('packPreKeyPage rejects negative ids and wrong key length', () => {
  assert.throws(
    () => packPreKeyPage([{ keyId: -1, pqPublicKey: key(1) }]),
    /non-negative integers/
  )
  assert.throws(
    () => packPreKeyPage([{ keyId: 0, pqPublicKey: Buffer.alloc(XWING_PUBLIC_KEY_BYTES - 1) }]),
    /1216-byte X-Wing public key/
  )
})

test('readPreKeyAt reconstructs the key id and slice for every offset', () => {
  const page = {
    id: 'page-1',
    startKeyId: 10,
    endKeyId: 12,
    nextIndex: 0,
    pqPublicKeys: Buffer.concat([key(1), key(2), key(3)])
  }

  const first = readPreKeyAt(page, 0)
  assert.equal(first?.keyId, 10)
  assert.equal(first?.id, 'page-1')
  assert.deepEqual(first?.pqPublicKey, key(1))

  const middle = readPreKeyAt(page, 1)
  assert.equal(middle?.keyId, 11)
  assert.deepEqual(middle?.pqPublicKey, key(2))

  const last = readPreKeyAt(page, 2)
  assert.equal(last?.keyId, 12)
  assert.deepEqual(last?.pqPublicKey, key(3))
})

test('readPreKeyAt returns null outside the page or on a truncated buffer', () => {
  const page = {
    id: 'page-1',
    startKeyId: 10,
    endKeyId: 12,
    nextIndex: 0,
    pqPublicKeys: Buffer.concat([key(1), key(2)])
  }

  assert.equal(readPreKeyAt(page, 2), null, 'index past the stored keys')
  assert.equal(readPreKeyAt(page, -1), null, 'negative index')
  assert.equal(readPreKeyAt(page, 1.5), null, 'non-integer index')
  assert.equal(
    readPreKeyAt({ ...page, pqPublicKeys: key(1) }, 1),
    null,
    'span says two keys but only one is stored'
  )
})
