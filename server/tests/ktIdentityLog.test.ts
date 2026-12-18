// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  KT_DEDUPE_TTL_MS,
  KT_KEY_VERSION_RECOVERY,
  KT_KEY_VERSION_REGISTRATION,
  KT_KEY_VERSION_ROTATION,
  type KtDedupeStore
} from '../src/utils/keyTransparency.js'
import { identityKeysChanged, publishIdentityKeyChange } from '../src/utils/ktIdentityLog.js'
import { pepperedIdentifier } from '../src/utils/atRestSecrets.js'
import { ML_DSA_65_PUBLIC_KEY_BYTES, parseKtValueBytes } from '@nyx/shared'
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(here, p), 'utf8')

const KT_LIVE_WRITE = process.env.NYX_KT_LIVE_WRITE === '1' && Boolean(process.env.KT_V2_SERVER_URL)

const USERNAME_HASH = new Uint8Array(32).fill(0x5a)
const USERNAME_HASH_B64 = Buffer.from(USERNAME_HASH).toString('base64url')
const SIGNING_KEY_V2 = new Uint8Array(ML_DSA_65_PUBLIC_KEY_BYTES).fill(0x44)
const PQ_KEY = new Uint8Array(1216).fill(0x22)

function fakeTransport() {
  const state = { calls: 0, values: [] as Uint8Array[] }
  return {
    state,
    transport: {
      async update(request: Uint8Array) {
        state.calls++
        state.values.push(request)
        return new Uint8Array(0)
      }
    }
  }
}

function memoryDedupe(): KtDedupeStore {
  const writes = new Map<string, number>()
  return {
    async reserve(key, now) {
      const last = writes.get(key)
      if (last !== undefined && now - last < KT_DEDUPE_TTL_MS) return false
      writes.set(key, now)
      return true
    },
    async release(key) {
      writes.delete(key)
    }
  }
}

function valueFromRequest(request: Uint8Array): Uint8Array {
  const getVarint = (offset: number): { value: number; next: number } => {
    let value = 0
    let shift = 0
    let index = offset
    for (;;) {
      const byte = request[index++]!
      value += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) return { value, next: index }
      shift += 7
    }
  }
  let offset = 0
  while (offset < request.length) {
    const key = getVarint(offset)
    const field = key.value >> 3
    const wire = key.value & 0x7
    offset = key.next
    if (wire === 2) {
      const len = getVarint(offset)
      const payload = request.subarray(len.next, len.next + len.value)
      if (field === 2) return payload
      offset = len.next + len.value
    } else if (wire === 0) {
      offset = getVarint(offset).next
    } else {
      throw new Error(`wire type ${wire} not supported in tests`)
    }
  }
  throw new Error('field value (2) not found')
}

const metricCount = (result: string): number => {
  const line = renderMetricsText()
    .split('\n')
    .find((l) => l.startsWith('nyx_kt_writes_total{') && l.includes(`result="${result}"`))
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0
}

test('keyVersion labels: three distinct flows, not the same number everywhere', () => {
  assert.deepEqual(
    [KT_KEY_VERSION_REGISTRATION, KT_KEY_VERSION_RECOVERY, KT_KEY_VERSION_ROTATION],
    [1, 2, 3]
  )
})

test("rotation: another account's identifier rejected + fail-visible (identifier_mismatch)", async () => {
  resetMetricsForTests()
  const { state, transport } = fakeTransport()

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2
    },
    {
      transport,
      lookupStoredIdentifier: async () => 'hash-of-another-account'
    }
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'KT_IDENTIFIER_MISMATCH')
  assert.equal(state.calls, 0, 'no write to the log')
  assert.equal(metricCount('identifier_mismatch'), 1, 'the event is visible in the metric')
})

test('rotation: matching identifier → rotated keyVersion entry, public material only', async () => {
  resetMetricsForTests()
  const { state, transport } = fakeTransport()

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2
    },
    {
      transport,
      dedupe: memoryDedupe(),
      lookupStoredIdentifier: async () => pepperedIdentifier(USERNAME_HASH_B64)
    }
  )

  assert.equal(result.ok, true, `write failed: ${result.reason ?? 'unknown'}`)
  assert.equal(state.calls, 1)

  const value = parseKtValueBytes(valueFromRequest(state.values[0]!))
  assert.equal(value.version, 2, 'only v2 log values are written')
  assert.equal(value.keyVersion, KT_KEY_VERSION_ROTATION, 'rotation label, not 1/2')
  assert.deepEqual([...value.pqIdentityKey], [...PQ_KEY])
  assert.deepEqual([...value.signingKeyV2], [...SIGNING_KEY_V2])
  assert.ok(value.updatedAtDay > 20_000, 'daily bucket (not 0 and not epoch seconds)')
  assert.equal(metricCount('ok'), 1)
})

test('rotation: no identifier (old client) skipped with a distinguishable reason', async () => {
  resetMetricsForTests()
  const { state, transport } = fakeTransport()

  const result = await publishIdentityKeyChange(
    { userId: 'user-a', pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 },
    { transport, lookupStoredIdentifier: async () => pepperedIdentifier(USERNAME_HASH_B64) }
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'KT_IDENTIFIER_MISSING')
  assert.equal(state.calls, 0)
  assert.equal(metricCount('no_identifier'), 1)
})

test('rotation: required keys incomplete → invalid (does not write a wrong value)', async () => {
  resetMetricsForTests()
  const { state, transport } = fakeTransport()

  const result = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: null,
      signingKeyV2: SIGNING_KEY_V2
    },
    { transport, lookupStoredIdentifier: async () => USERNAME_HASH_B64 }
  )

  assert.equal(result.ok, false)
  assert.equal(result.reason, 'IDENTITY_KEYS_MISSING')
  assert.equal(state.calls, 0)
  assert.equal(metricCount('invalid'), 1)
})

test('rotation: no KT_V2_SERVER_URL and no transport → no-op (not an error)', async () => {
  const savedV2 = process.env.KT_V2_SERVER_URL
  delete process.env.KT_V2_SERVER_URL
  try {
    const result = await publishIdentityKeyChange({
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: SIGNING_KEY_V2
    })
    assert.deepEqual(result, { ok: false, skipped: 'DISABLED' })
  } finally {
    if (savedV2 !== undefined) process.env.KT_V2_SERVER_URL = savedV2
  }
})

test('rotation: missing/wrong ML-DSA-65 key → invalid, not a v1 value', async () => {
  resetMetricsForTests()
  const { state, transport } = fakeTransport()
  const lookupStoredIdentifier = async () => pepperedIdentifier(USERNAME_HASH_B64)

  const missing = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: null
    },
    { transport, lookupStoredIdentifier }
  )
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'IDENTITY_KEYS_MISSING')

  const wrongLength = await publishIdentityKeyChange(
    {
      userId: 'user-a',
      usernameHash: USERNAME_HASH_B64,
      pqIdentityKey: PQ_KEY,
      signingKeyV2: new Uint8Array(32)
    },
    { transport, lookupStoredIdentifier }
  )
  assert.equal(wrongLength.ok, false)
  assert.equal(wrongLength.reason, 'KT_V2_SIGNING_KEY_INVALID')
  assert.equal(state.calls, 0, 'no write to the log')
  assert.equal(metricCount('invalid'), 2)
})

test('identityKeysChanged: re-uploading the same keys is not a rotation', () => {
  const before = { pqPublicKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 }
  assert.equal(
    identityKeysChanged(before, { pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 }),
    false,
    'identical material → no log entry'
  )
  assert.equal(
    identityKeysChanged(before, {
      pqIdentityKey: new Uint8Array(1216).fill(0x44),
      signingKeyV2: SIGNING_KEY_V2
    }),
    true,
    'PQ identity key changed'
  )

  assert.equal(
    identityKeysChanged(before, {
      pqIdentityKey: PQ_KEY,
      signingKeyV2: new Uint8Array(ML_DSA_65_PUBLIC_KEY_BYTES).fill(0x45)
    }),
    true,
    'signature key changed'
  )
  assert.equal(
    identityKeysChanged(null, { pqIdentityKey: PQ_KEY, signingKeyV2: SIGNING_KEY_V2 }),
    true,
    'no identity recorded yet → first entry'
  )
})

test(
  'live: rotation entries reach the KT binary (opt-in NYX_KT_LIVE_WRITE=1)',
  { skip: !KT_LIVE_WRITE },
  async () => {
    const hash = new Uint8Array(32)
    for (let i = 0; i < hash.length; i++) hash[i] = (i * 13 + (Date.now() % 251)) & 0xff
    const usernameHash = Buffer.from(hash).toString('base64url')
    const rotated = new Uint8Array(1216).fill(0x77)

    const result = await publishIdentityKeyChange(
      {
        userId: 'user-a',
        usernameHash,
        pqIdentityKey: rotated,
        signingKeyV2: SIGNING_KEY_V2
      },
      {
        dedupe: memoryDedupe(),
        lookupStoredIdentifier: async () => pepperedIdentifier(usernameHash)
      }
    )

    assert.equal(result.ok, true, `rotation write failed: ${result.reason ?? 'unknown'}`)
    assert.ok(result.treeSize !== null && result.treeSize >= 1n, 'tree size grows')
  }
)

test('guard: live writes only with explicit opt-in', () => {
  for (const file of ['ktIdentityLog.test.ts', 'keyTransparency.test.ts'] as const) {
    const source = read(file)
    assert.match(source, /skip: !KT_LIVE_WRITE/, `${file}: gate = opt-in eksplisit`)
    assert.doesNotMatch(
      source,
      /\{ skip: !process\.env\.KT_V2_SERVER_URL \}/,
      `${file}: do not gate only on KT_V2_SERVER_URL (server/.env sets it)`
    )
  }
})

test('wiring: both rotation paths call the log writer (fire-and-forget)', () => {
  const routes: Array<[string, string]> = [
    ['../src/routes/auth.ts', 'login (local key re-sync)'],
    ['../src/routes/keys.ts', 'POST /keys/prekey-bundle']
  ]

  for (const [file, label] of routes) {
    const source = read(file)
    assert.match(source, /publishIdentityKeyChange\(/, `${file}: ${label} must write a log entry`)
    assert.match(
      source,
      /void publishIdentityKeyChange\(/,
      `${file}: ${label} must be fire-and-forget`
    )
    assert.match(source, /identityKeysChanged\(/, `${file}: ${label} must filter re-uploads`)
    assert.doesNotMatch(
      source,
      /await publishIdentityKeyChange\(/,
      `${file}: ${label} must not hold the response`
    )
  }
})

test('wiring: no login backfill path (removed in pass-19)', () => {
  const auth = read('../src/routes/auth.ts')
  assert.doesNotMatch(auth, /backfillKtV2IdentityOnLogin|KT_V2_BACKFILL_ON_LOGIN/)
  const log = read('../src/utils/ktIdentityLog.ts')
  assert.doesNotMatch(log, /backfillKtV2IdentityOnLogin|KtV2Backfill/)
})
