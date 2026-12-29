// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  reserveUploadBytes,
  uploadByteQuotaConfig,
  uploadByteQuotaKey,
  type UploadQuotaRedis
} from '../src/utils/uploadQuota.js'
import { identityTag } from '../src/utils/redisIdentity.js'

test('upload byte quota uses an atomic Lua script and an identity tag key', async () => {
  let seenScript = ''
  let seenKeys: string[] = []
  let seenArgs: string[] = []
  const redis: UploadQuotaRedis = {
    async eval(script, options) {
      seenScript = script
      seenKeys = options.keys
      seenArgs = options.arguments
      return 1024
    }
  }
  const verdict = await reserveUploadBytes(redis, 'user-1', 1024, {
    limitBytes: 4096,
    windowSeconds: 3600
  })
  assert.equal(verdict, 'allowed')
  assert.match(seenScript, /INCRBY/)
  assert.match(seenScript, /EXPIRE/)
  assert.match(seenScript, /current \+ requested > limit/)
  assert.deepEqual(seenKeys, [uploadByteQuotaKey('user-1')])
  assert.ok(!seenKeys[0]!.includes('user-1'))
  assert.ok(seenKeys[0]!.includes(identityTag('user-1')))
  assert.deepEqual(seenArgs, ['1024', '4096', '3600'])
})

test('upload byte quota reports limited, unavailable, and rejects non-positive sizes', async () => {
  const limited: UploadQuotaRedis = {
    async eval() {
      return -1
    }
  }
  assert.equal(await reserveUploadBytes(limited, 'user-1', 10), 'limited')

  const down: UploadQuotaRedis = {
    async eval() {
      throw new Error('redis down')
    }
  }
  assert.equal(await reserveUploadBytes(down, 'user-1', 10), 'unavailable')
  assert.equal(await reserveUploadBytes(limited, 'user-1', 0), 'limited')
})

test('upload byte quota env overrides fall back to defaults for invalid values', () => {
  assert.deepEqual(uploadByteQuotaConfig({ UPLOAD_BYTE_QUOTA_BYTES: '2048' }), {
    bytes: 2048,
    windowSeconds: 3600
  })
  assert.deepEqual(
    uploadByteQuotaConfig({
      UPLOAD_BYTE_QUOTA_BYTES: 'nope',
      UPLOAD_BYTE_QUOTA_WINDOW_SECONDS: '-1'
    }),
    { bytes: 5 * 1024 ** 3, windowSeconds: 3600 }
  )
})
