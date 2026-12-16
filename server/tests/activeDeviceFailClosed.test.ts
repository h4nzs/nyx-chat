// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  clearLocalActiveDeviceCache,
  isActiveDeviceAllowedWith
} from '../src/network/redisBridge.js'

let seq = 0
function freshUser(): string {
  seq += 1
  return `user-fail-closed-${seq}`
}

test('active device read fails → reject (fail-closed)', async () => {
  const userId = freshUser()
  clearLocalActiveDeviceCache()

  const allowed = await isActiveDeviceAllowedWith(
    async () => {
      throw new Error('redis down')
    },
    userId,
    'device-old'
  )

  assert.equal(allowed, false, 'a read failure is not a permit')
})

test('a read failure is NOT cached: the next read uses the real value', async () => {
  const userId = freshUser()
  clearLocalActiveDeviceCache()

  await isActiveDeviceAllowedWith(
    async () => {
      throw new Error('redis down')
    },
    userId,
    'device-old'
  )

  const allowed = await isActiveDeviceAllowedWith(async () => 'device-new', userId, 'device-old')
  assert.equal(allowed, false, 'an error value must not persist as a permit')

  const activeAllowed = await isActiveDeviceAllowedWith(
    async () => 'device-new',
    userId,
    'device-new'
  )
  assert.equal(activeAllowed, true)
})

test('no active device (a truly read null) is still allowed', async () => {
  const userId = freshUser()
  clearLocalActiveDeviceCache()

  const allowed = await isActiveDeviceAllowedWith(async () => null, userId, 'any-device')
  assert.equal(allowed, true, 'an account with no active_device row has no limit to violate')
})

test('the 60-second cache still works for successfully read results', async () => {
  const userId = freshUser()
  clearLocalActiveDeviceCache()
  let reads = 0

  const read = async () => {
    reads += 1
    return 'device-new'
  }

  assert.equal(await isActiveDeviceAllowedWith(read, userId, 'device-new'), true)
  assert.equal(await isActiveDeviceAllowedWith(read, userId, 'device-old'), false)
  assert.equal(reads, 1, 'the second read uses the cache, not Redis')
})
