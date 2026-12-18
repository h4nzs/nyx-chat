// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  LINK_PENDING_TTL_SECONDS,
  approvePendingLink,
  consumeLinkToken,
  createPendingLink,
  denyPendingLink,
  getLinkState,
  linkStateKey,
  linkTokenKey,
  pendingLinkKey,
  readLinkToken,
  readPendingLink,
  takeApprovedLink,
  type LinkingSealer,
  type LinkingStore,
  type PendingDeviceLink
} from '../src/utils/deviceLinking.js'

const TOKEN = 'a'.repeat(64)

function makeStore(
  seed: Record<string, string> = {}
): LinkingStore & { data: Map<string, string>; ttl: Map<string, number> } {
  const data = new Map(Object.entries(seed))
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
    async compareAndSet(key, expected, value, ttlSeconds) {
      if ((data.get(key) ?? null) !== expected) return false
      data.set(key, value)
      ttl.set(key, ttlSeconds)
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

const pending: PendingDeviceLink = {
  userId: 'user-1',
  requestDeviceId: 'device-old',
  deviceName: 'Pixel 9',
  pqPublicKey: 'pq-new',
  signingKeyV2: 'sign-new',
  encryptedPrivateKey: 'enc-new',
  fingerprint: 'fp-new-device',
  installationTag: 'tag-new-device',
  linkTag: 'A'.repeat(43)
}

function seededTokenStore(): ReturnType<typeof makeStore> {
  return makeStore({
    [linkTokenKey(TOKEN)]:
      `sealed:${Buffer.from(JSON.stringify({ userId: 'user-1', deviceId: 'device-old' })).toString('base64')}`
  })
}

test('QR token: wrong or unknown shapes rejected without touching the store', async () => {
  const store = seededTokenStore()
  assert.equal(await readLinkToken(store, sealer, 'not-hex'), null)
  assert.equal(
    await readLinkToken(store, sealer, 'A'.repeat(64)),
    null,
    'uppercase hex is not a token format'
  )
  assert.equal(await readLinkToken(store, sealer, 'b'.repeat(64)), null, 'unknown token')
  assert.equal(await consumeLinkToken(store, sealer, 'b'.repeat(64)), null)
  assert.equal(store.data.has(linkTokenKey('b'.repeat(64))), false)
})

test('QR token: read does not burn, consume burns (single use)', async () => {
  const store = seededTokenStore()
  const first = await readLinkToken(store, sealer, TOKEN)
  assert.deepEqual(first, { userId: 'user-1', deviceId: 'device-old' })
  assert.equal(store.data.has(linkTokenKey(TOKEN)), true, 'read must not burn the token')

  const consumed = await consumeLinkToken(store, sealer, TOKEN)
  assert.deepEqual(consumed, { userId: 'user-1', deviceId: 'device-old' })
  assert.equal(store.data.has(linkTokenKey(TOKEN)), false, 'consume must burn the token')
  assert.equal(await consumeLinkToken(store, sealer, TOKEN), null, 'a used token is invalid')
})

test('QR token: two concurrent claims — only one gets the token (GETDEL)', async () => {
  const store = seededTokenStore()

  const results = await Promise.all([
    consumeLinkToken(store, sealer, TOKEN),
    consumeLinkToken(store, sealer, TOKEN)
  ])
  const accepted = results.filter((owner) => owner !== null)
  assert.equal(accepted.length, 1, 'one QR token = one claim')
  assert.equal(store.data.has(linkTokenKey(TOKEN)), false)
})

test('Redis values are sealed: userId & device name are not readable from the store', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  const rawPending = store.data.get(pendingLinkKey(pendingId)) ?? ''
  assert.match(rawPending, /^sealed:/)
  assert.equal(rawPending.includes('user-1'), false)
  assert.equal(rawPending.includes('Pixel 9'), false)

  const rawState = store.data.get(linkStateKey(pendingId)) ?? ''
  assert.equal(rawState, 'pending', 'state is not identity — may be plaintext')
  assert.equal(store.ttl.get(pendingLinkKey(pendingId)), LINK_PENDING_TTL_SECONDS)
})

test('a created pending can be read whole and its state is pending', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)
  assert.deepEqual(await readPendingLink(store, sealer, pendingId), pending)
  assert.equal(await getLinkState(store, pendingId), 'pending')
  assert.equal(await getLinkState(store, 'missing'), 'expired')
})

test('a new device cannot complete before approval', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  const beforeApproval = await takeApprovedLink(store, sealer, pendingId)
  assert.equal(beforeApproval, null)
  assert.equal(
    await getLinkState(store, pendingId),
    'pending',
    'state stays pending after a failed attempt'
  )
})

test('approval by another user rejected; correct approval stores deviceId', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  assert.equal(await approvePendingLink(store, sealer, pendingId, 'user-lain', 'dev-1'), null)
  assert.equal(await getLinkState(store, pendingId), 'pending')

  const approved = await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new')
  assert.deepEqual(approved, { pending, deviceId: 'dev-new' })
  assert.equal(await getLinkState(store, pendingId), 'approved')
})

test("the new device's PQ key is stored in pending and read back", async () => {
  const store = makeStore()
  const withV2: PendingDeviceLink = { ...pending, pqPublicKey: 'pq-lain' }
  const pendingId = await createPendingLink(store, sealer, withV2)
  assert.deepEqual(await readPendingLink(store, sealer, pendingId), withV2)
  assert.deepEqual(await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new'), {
    pending: withV2,
    deviceId: 'dev-new'
  })
})

test('a second approval must not create a second device', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  assert.deepEqual(await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new'), {
    pending,
    deviceId: 'dev-new'
  })
  assert.equal(await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-lain'), null)
})

test('concurrent approvals: only one wins the atomic claim', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  const results = await Promise.all([
    approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-a'),
    approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-b')
  ])
  const winners = results.filter((result) => result !== null)
  assert.equal(winners.length, 1, 'one link approval creates one device')
  assert.equal(await getLinkState(store, pendingId), 'approved')
})

test('concurrent completes: only one takes the approved link', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)
  await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new')

  const results = await Promise.all([
    takeApprovedLink(store, sealer, pendingId),
    takeApprovedLink(store, sealer, pendingId)
  ])
  const taken = results.filter((result) => result !== null)
  assert.equal(taken.length, 1, 'one approved link completes once')
  assert.equal(store.data.has(linkStateKey(pendingId)), false)
  assert.equal(store.data.has(pendingLinkKey(pendingId)), false)
})

test('complete after approval returns deviceId and clears all state', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)
  await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new')

  const taken = await takeApprovedLink(store, sealer, pendingId)
  assert.deepEqual(taken, { pending, deviceId: 'dev-new' })
  assert.equal(store.data.has(pendingLinkKey(pendingId)), false)
  assert.equal(store.data.has(linkStateKey(pendingId)), false)
  assert.equal(await getLinkState(store, pendingId), 'expired')
  assert.equal(await takeApprovedLink(store, sealer, pendingId), null, 'complete only once')
})

test('deny deletes pending so it cannot be approved/completed', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)

  await denyPendingLink(store, pendingId)
  assert.equal(await getLinkState(store, pendingId), 'expired')
  assert.equal(await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new'), null)
  assert.equal(await takeApprovedLink(store, sealer, pendingId), null)
})

test('pending without linkTag rejected (new clients must carry the QR secret MAC)', async () => {
  const store = makeStore()
  const pendingId = await createPendingLink(store, sealer, pending)
  const key = pendingLinkKey(pendingId)
  const stored = JSON.parse(
    Buffer.from((store.data.get(key) ?? '').replace(/^sealed:/, ''), 'base64').toString('utf8')
  )
  delete stored.linkTag
  store.data.set(key, `sealed:${Buffer.from(JSON.stringify(stored)).toString('base64')}`)

  assert.equal(await readPendingLink(store, sealer, pendingId), null)
  assert.equal(await approvePendingLink(store, sealer, pendingId, 'user-1', 'dev-new'), null)
})

test('broken/incomplete pending is treated as absent (fail-closed)', async () => {
  const store = makeStore({
    [pendingLinkKey('broken')]:
      `sealed:${Buffer.from(JSON.stringify({ userId: 'user-1' })).toString('base64')}`
  })
  assert.equal(await readPendingLink(store, sealer, 'broken'), null)
  assert.equal(
    await approvePendingLink(store, sealer, 'broken', 'user-1', 'dev-new'),
    null,
    'pending without required keys cannot be approved'
  )
})
