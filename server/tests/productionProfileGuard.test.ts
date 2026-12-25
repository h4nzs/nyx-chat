// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateOhttpKeyPair } from '@nyx/shared'
import { loadPirSigningKeyBytes } from '../src/pir/manifest.js'
import { validateProductionPrivacyProfile } from '../src/utils/productionProfileGuard.js'

const KEY_A = loadPirSigningKeyBytes(new Uint8Array(32).fill(1))
const KEY_B = loadPirSigningKeyBytes(new Uint8Array(32).fill(2))

async function validEnv(): Promise<NodeJS.ProcessEnv> {
  const ohttp = await generateOhttpKeyPair()
  return {
    OHTTP_ENABLED: '1',
    OHTTP_PRIVATE_KEY: Buffer.from(ohttp.privateKey).toString('base64url'),
    OHTTP_PUBLIC_KEY: Buffer.from(ohttp.publicKey).toString('base64url'),
    PIR_ENABLED: '1',
    PIR_OPRF_ENABLED: '1',
    PIR_SERVERS: JSON.stringify([
      { id: 'a', url: 'https://pir-a.nyx.example' },
      { id: 'b', url: 'https://pir-b.nyx.example' }
    ]),
    PIR_MANIFEST_KEYS: JSON.stringify({
      a: Buffer.from(KEY_A.publicKey).toString('base64url'),
      b: Buffer.from(KEY_B.publicKey).toString('base64url')
    }),
    PIR_SIGNING_KEYS: JSON.stringify({ a: '/etc/nyx/pir/a.key', b: '/etc/nyx/pir/b.key' }),
    ABUSE_REGISTRATION_GUARD: 'on',
    KT_V2_SERVER_URL: 'http://127.0.0.1:8088',
    KT_QUERY_URL: 'http://127.0.0.1:8089',
    VAPID_SUBJECT: 'mailto:ops@nyx.example',
    VAPID_PUBLIC_KEY:
      'BNYEcWVRraWl7XItSzjDvBOcuUQn_RwFjC5yyxF2heBW7_LgoPqQPpsSazrX2UzmWzBNL_8n7LtU3Ab-bjY2K2s',
    VAPID_PRIVATE_KEY: '089Br5lHAdo9JMOCMkt08Q8as0zkdRm3s1tmRyPNktY'
  }
}

test('production profile guard accepts a complete OHTTP and PIR config', async () => {
  const env = await validEnv()
  assert.doesNotThrow(() => validateProductionPrivacyProfile(env))
})

test('production profile guard requires default-on privacy flags not disabled', async () => {
  const env = await validEnv()
  for (const flag of [
    'OHTTP_ENABLED',
    'PIR_ENABLED',
    'PIR_OPRF_ENABLED',
    'PP_SYNC_REQUIRED',
    'CLIENT_VERSION_REQUIRE_MUTATIONS'
  ]) {
    assert.throws(
      () => validateProductionPrivacyProfile({ ...env, [flag]: '0' }),
      new RegExp(`production profile requires default-on features enabled: ${flag}`)
    )
  }
})

test('production profile guard requires registration guard on, KT and VAPID config', async () => {
  const env = await validEnv()
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, ABUSE_REGISTRATION_GUARD: 'off' }),
    /production profile requires ABUSE_REGISTRATION_GUARD=on/
  )
  for (const name of ['KT_V2_SERVER_URL', 'KT_QUERY_URL']) {
    assert.throws(
      () => validateProductionPrivacyProfile({ ...env, [name]: '' }),
      new RegExp(`Required privacy config is missing: ${name}`)
    )
  }
  for (const name of ['VAPID_SUBJECT', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) {
    assert.throws(
      () => validateProductionPrivacyProfile({ ...env, [name]: '' }),
      new RegExp(`Required privacy config is missing: ${name}`)
    )
  }
})

test('production profile guard rejects invalid OHTTP keys and token mode', async () => {
  const env = await validEnv()
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, OHTTP_PUBLIC_KEY: 'AA' }),
    /production profile OHTTP config is invalid: OHTTP: OHTTP_PUBLIC_KEY must be 65 bytes/
  )
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        OHTTP_XWING_PRIVATE_KEY: env.OHTTP_PRIVATE_KEY
      }),
    /production profile OHTTP config is invalid: OHTTP: OHTTP_XWING_PRIVATE_KEY and OHTTP_XWING_PUBLIC_KEY/
  )
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, OHTTP_TOKEN_MODE: 'maybe' }),
    /production profile OHTTP config is invalid: OHTTP: OHTTP_TOKEN_MODE must be on or off/
  )
})

test('production profile guard rejects invalid PIR JSON and server count', async () => {
  const env = await validEnv()
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, PIR_SERVERS: 'not json' }),
    /production profile PIR config is invalid: PIR: PIR_SERVERS must be a JSON array/
  )
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        PIR_SERVERS: JSON.stringify([{ id: 'a', url: 'https://pir-a.nyx.example' }])
      }),
    /production profile PIR config is invalid: PIR: PIR_SERVERS needs at least 2 servers/
  )
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        PIR_SERVERS: JSON.stringify([
          { id: 'a', url: 'http://pir-a.nyx.example' },
          { id: 'b', url: 'https://pir-b.nyx.example' }
        ])
      }),
    /production profile PIR config is invalid: PIR: non-loopback server a must be https/
  )
})

test('production profile guard rejects invalid PIR keys', async () => {
  const env = await validEnv()
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, PIR_MANIFEST_KEYS: '[]' }),
    /production profile PIR config is invalid: PIR: PIR_MANIFEST_KEYS must be an object/
  )
  const keys = JSON.parse(env.PIR_MANIFEST_KEYS!) as Record<string, string>
  delete keys.b
  assert.throws(
    () => validateProductionPrivacyProfile({ ...env, PIR_MANIFEST_KEYS: JSON.stringify(keys) }),
    /production profile PIR config is invalid: PIR: no manifest key for server b/
  )
  const shortKeys = JSON.parse(env.PIR_MANIFEST_KEYS!) as Record<string, string>
  shortKeys.a = Buffer.alloc(32).toString('base64url')
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        PIR_MANIFEST_KEYS: JSON.stringify(shortKeys)
      }),
    /production profile PIR config is invalid: PIR: manifest key a must be 1952 bytes/
  )
  const duplicateKeys = JSON.parse(env.PIR_MANIFEST_KEYS!) as Record<string, string>
  duplicateKeys.b = duplicateKeys.a
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        PIR_MANIFEST_KEYS: JSON.stringify(duplicateKeys)
      }),
    /production profile PIR config is invalid: PIR: manifest key of server b equals server a/
  )
  const signing = JSON.parse(env.PIR_SIGNING_KEYS!) as Record<string, string>
  delete signing.b
  assert.throws(
    () =>
      validateProductionPrivacyProfile({
        ...env,
        PIR_SIGNING_KEYS: JSON.stringify(signing)
      }),
    /production profile PIR config is invalid: PIR: no manifest key file for server b/
  )
})
