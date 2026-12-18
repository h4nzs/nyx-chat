// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { LinkingSealer, LinkingStore } from '../src/utils/deviceLinking.js'
import {
  HISTORY_DIGEST_PATTERN,
  HISTORY_SEALED_KEY_MAX_CHARS,
  LINK_HISTORY_INTENT_TTL_SECONDS,
  LINK_HISTORY_PRESIGN_TTL_SECONDS,
  LINK_HISTORY_TTL_SECONDS,
  burnHistory,
  hasHistoryIntent,
  historyIntentKey,
  historyPresignKey,
  historyStateKey,
  markHistoryIntent,
  markHistoryReady,
  readHistoryState,
  recordHistoryPresign,
  validateHistoryUpload
} from '../src/utils/linkHistory.js'
import {
  LINK_HISTORY_FILE_EXTENSION,
  LINK_HISTORY_MIN_BYTES,
  LINK_HISTORY_OBJECT_PREFIX,
  LINK_HISTORY_SANDBOX_MAX_BYTES,
  checkHistoryObject,
  deriveLinkHistoryObjectKey,
  historySizeLimit,
  validateHistorySize
} from '../src/utils/linkHistoryObject.js'

const DEVICE = 'device-aaaaaaaa'
const DIGEST = 'b'.repeat(64)

function makeStore(): LinkingStore & { data: Map<string, string>; ttl: Map<string, number> } {
  const data = new Map<string, string>()
  const ttl = new Map<string, number>()
  return {
    data,
    ttl,
    async get(key) {
      return data.get(key) ?? null
    },
    async setEx(key, seconds, value) {
      data.set(key, value)
      ttl.set(key, seconds)
      return 'OK'
    },
    async del(...keys) {
      let removed = 0
      for (const key of keys) {
        if (data.delete(key)) removed += 1
      }
      return removed
    },
    async getDel(key) {
      const value = data.get(key) ?? null
      data.delete(key)
      return value
    },
    async compareAndSet(key, expected, value, seconds) {
      if ((data.get(key) ?? null) !== expected) return false
      data.set(key, value)
      ttl.set(key, seconds)
      return true
    }
  }
}

const sealer: LinkingSealer = {
  async seal(plaintext) {
    return `sealed:${Buffer.from(plaintext, 'utf8').toString('base64')}`
  },
  async open(sealed) {
    if (!sealed || !sealed.startsWith('sealed:')) return null
    return Buffer.from(sealed.slice('sealed:'.length), 'base64').toString('utf8')
  }
}

const SIGNATURE = 'A'.repeat(4412)
const SIGNER_KEY = 'B'.repeat(2603)
const validUpload = {
  size: 4096,
  digest: DIGEST,
  sealedKey: 'A'.repeat(1200),
  records: 42,
  signature: SIGNATURE,
  signingKeyV2: SIGNER_KEY
}

test('validateHistoryUpload accepts a valid payload', () => {
  const result = validateHistoryUpload(validUpload)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.size, 4096)
    assert.equal(result.digest, DIGEST)
  }
})

test('validateHistoryUpload rejects an invalid size, digest, and sealedKey', () => {
  for (const size of [0, -1, 1.5, '4096', null, undefined]) {
    const result = validateHistoryUpload({ ...validUpload, size })
    assert.equal(result.ok, false, `size ${String(size)} must be rejected`)
  }
  for (const digest of ['', 'B'.repeat(64), 'b'.repeat(63), 'z'.repeat(64), 123]) {
    const result = validateHistoryUpload({ ...validUpload, digest })
    assert.equal(result.ok, false, `digest ${String(digest)} must be rejected`)
  }
  for (const sealedKey of [
    '',
    'A'.repeat(HISTORY_SEALED_KEY_MAX_CHARS + 1),
    'not base64url!',
    42
  ]) {
    const result = validateHistoryUpload({ ...validUpload, sealedKey })
    assert.equal(result.ok, false, 'an invalid sealedKey must be rejected')
  }
  for (const records of [0, -1, 1.5, '4', null]) {
    const result = validateHistoryUpload({ ...validUpload, records })
    assert.equal(result.ok, false, `records ${String(records)} must be rejected`)
  }
  for (const signature of ['', 'A'.repeat(4411), 'A'.repeat(4413), 'not base64url!', 42]) {
    const result = validateHistoryUpload({ ...validUpload, signature })
    assert.equal(result.ok, false, 'an invalid signature must be rejected')
  }
  for (const signingKeyV2 of ['', 'A'.repeat(2602), 'not base64url!', 42]) {
    const result = validateHistoryUpload({ ...validUpload, signingKeyV2 })
    assert.equal(result.ok, false, 'an invalid signingKeyV2 must be rejected')
  }
})

test('the digest pattern used by the route = 64 lowercase hex characters', () => {
  assert.equal(HISTORY_DIGEST_PATTERN.test('a1'.repeat(32)), true)
  assert.equal(HISTORY_DIGEST_PATTERN.test('A1'.repeat(32)), false)
})

test('ready without presign is rejected', async () => {
  const store = makeStore()
  const result = await markHistoryReady(store, sealer, DEVICE, validUpload)
  assert.deepEqual(result, { ok: false, reason: 'no_presign' })
  assert.equal(store.data.has(historyStateKey(DEVICE)), false)
})

test('ready with a size different from presign is rejected', async () => {
  const store = makeStore()
  await recordHistoryPresign(store, sealer, DEVICE, 1024)
  const result = await markHistoryReady(store, sealer, DEVICE, validUpload)
  assert.deepEqual(result, { ok: false, reason: 'size_mismatch' })
  assert.equal(store.data.has(historyStateKey(DEVICE)), false)
})

test('a valid ready stores sealed state + 30 minute TTL', async () => {
  const store = makeStore()
  await recordHistoryPresign(store, sealer, DEVICE, validUpload.size)

  const result = await markHistoryReady(store, sealer, DEVICE, validUpload)
  assert.equal(result.ok, true)
  assert.equal(store.ttl.get(historyStateKey(DEVICE)), LINK_HISTORY_TTL_SECONDS)
  assert.equal(store.ttl.get(historyPresignKey(DEVICE)), LINK_HISTORY_PRESIGN_TTL_SECONDS)

  const raw = store.data.get(historyStateKey(DEVICE))!
  assert.equal(raw.startsWith('sealed:'), true)
  assert.equal(raw.includes(DIGEST), false)

  const state = await readHistoryState(store, sealer, DEVICE)
  assert.ok(state)
  assert.equal(state.size, validUpload.size)
  assert.equal(state.digest, DIGEST)
  assert.equal(state.sealedKey, validUpload.sealedKey)
  assert.equal(state.records, validUpload.records)
  assert.equal(state.signature, SIGNATURE)
  assert.equal(state.signingKeyV2, SIGNER_KEY)
})

test('readHistoryState returns null for a broken / missing state', async () => {
  const store = makeStore()
  assert.equal(await readHistoryState(store, sealer, DEVICE), null)

  store.data.set(historyStateKey(DEVICE), 'not-sealed')
  assert.equal(await readHistoryState(store, sealer, DEVICE), null)

  store.data.set(
    historyStateKey(DEVICE),
    await sealer.seal(JSON.stringify({ size: 100, digest: 'x', sealedKey: 'A', at: 1 }))
  )
  assert.equal(await readHistoryState(store, sealer, DEVICE), null)
})

test('burnHistory deletes state + presign + intent, idempotent', async () => {
  const store = makeStore()
  await markHistoryIntent(store, DEVICE)
  await recordHistoryPresign(store, sealer, DEVICE, validUpload.size)
  await markHistoryReady(store, sealer, DEVICE, validUpload)

  const burned = await burnHistory(store, sealer, DEVICE)
  assert.equal(burned?.digest, DIGEST)
  assert.equal(store.data.has(historyStateKey(DEVICE)), false)
  assert.equal(store.data.has(historyPresignKey(DEVICE)), false)
  assert.equal(store.data.has(historyIntentKey(DEVICE)), false)

  assert.equal(await burnHistory(store, sealer, DEVICE), null)
})

test('intent uses its own TTL and disappears when burned', async () => {
  const store = makeStore()
  assert.equal(await hasHistoryIntent(store, DEVICE), false)

  await markHistoryIntent(store, DEVICE)
  assert.equal(await hasHistoryIntent(store, DEVICE), true)
  assert.equal(store.ttl.get(historyIntentKey(DEVICE)), LINK_HISTORY_INTENT_TTL_SECONDS)

  await burnHistory(store, sealer, DEVICE)
  assert.equal(await hasHistoryIntent(store, DEVICE), false)
})

test('object keys are deterministic, without deviceId, domain separate from backup', () => {
  const secret = 'test-secret'
  const key = deriveLinkHistoryObjectKey(secret, DEVICE)

  assert.equal(key, deriveLinkHistoryObjectKey(secret, DEVICE))
  assert.notEqual(key, deriveLinkHistoryObjectKey(secret, 'device-bbbbbbbb'))
  assert.notEqual(key, deriveLinkHistoryObjectKey('other-secret', DEVICE))
  assert.equal(key.startsWith(LINK_HISTORY_OBJECT_PREFIX), true)
  assert.equal(key.endsWith(`.${LINK_HISTORY_FILE_EXTENSION}`), true)
  assert.equal(key.includes(DEVICE), false)
  assert.match(key, /^link-history\/[0-9a-f]{64}\.nyxhist$/)
})

test('object keys reject an empty deviceId/secret', () => {
  assert.throws(() => deriveLinkHistoryObjectKey('secret', ''))
  assert.throws(() => deriveLinkHistoryObjectKey('', DEVICE))
})

test('checkHistoryObject rejects a missing or differently sized object', () => {
  assert.deepEqual(checkHistoryObject(null, 1024), {
    ok: false,
    status: 409,
    error: 'HISTORY_OBJECT_MISSING'
  })
  assert.deepEqual(checkHistoryObject({ contentLength: 512 }, 1024), {
    ok: false,
    status: 409,
    error: 'HISTORY_OBJECT_SIZE_MISMATCH'
  })
  assert.deepEqual(checkHistoryObject({ contentLength: 0 }, 0), { ok: true })
  assert.deepEqual(checkHistoryObject({ contentLength: 1024 }, 1024), { ok: true })
})

test('validateHistorySize enforces the minimum, the quota and clamps the TTL', () => {
  const verified = { verified: true }
  assert.equal(validateHistorySize(LINK_HISTORY_MIN_BYTES - 1, undefined, verified).ok, false)

  const inside = validateHistorySize(50 * 1024 * 1024, 999_999, verified)
  assert.equal(inside.ok, true)
  if (inside.ok) assert.equal(inside.urlTtl, 900)

  assert.equal(validateHistorySize(200 * 1024 * 1024, undefined, verified).ok, true)
  assert.equal(validateHistorySize(600 * 1024 * 1024, undefined, verified).ok, false)
  assert.equal(validateHistorySize(200 * 1024 * 1024, undefined, { verified: false }).ok, false)
})

test('historySizeLimit is the single source for the presign check', () => {
  assert.equal(historySizeLimit({ verified: true }), 500 * 1024 * 1024)
  assert.equal(historySizeLimit({ verified: false }), LINK_HISTORY_SANDBOX_MAX_BYTES)

  const limit = historySizeLimit({ verified: true })
  assert.equal(validateHistorySize(limit, undefined, { verified: true }).ok, true)
  assert.equal(validateHistorySize(limit + 1, undefined, { verified: true }).ok, false)
})

test('unverified accounts may still upload, capped at 25 MB', () => {
  const sandbox = { verified: false }
  assert.equal(validateHistorySize(20 * 1024 * 1024, undefined, sandbox).ok, true)
  assert.equal(validateHistorySize(30 * 1024 * 1024, undefined, sandbox).ok, false)
})
