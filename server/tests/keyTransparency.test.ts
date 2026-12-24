// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { KT_VALUE_V2_BYTES, parseKtValueBytes } from '@nyx/shared'

import {
  KT_DEDUPE_TTL_MS,
  KT_USERNAME_HASH_PREFIX,
  buildKtLogEntry,
  commitKeyTransparencyEntry,
  decodeProtoFields,
  encodeKtUpdateRequest,
  frameGrpcMessage,
  ktEntryTag,
  ktSearchKey,
  parseGrpcFrames,
  publishKeyTransparencyEntry,
  summarizeKtUpdateResponse,
  type KtDedupeStore
} from '../src/utils/keyTransparency.js'

const here = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(here, p), 'utf8')

const USERNAME_HASH = new Uint8Array(32).fill(0x5a)
const PQ_KEY = new Uint8Array(1216).fill(0x22)
const SIGNING_KEY_V2 = new Uint8Array(1952).fill(0x77)
const USERNAME_HASH_B64 = Buffer.from(USERNAME_HASH).toString('base64url')

function varintBytes(value: bigint): Uint8Array {
  const out: number[] = []
  let v = value
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return new Uint8Array(out)
}

function field(fieldNo: number, payload: Uint8Array | bigint): Uint8Array {
  if (typeof payload === 'bigint') {
    return new Uint8Array([...varintBytes(BigInt(fieldNo << 3)), ...varintBytes(payload)])
  }
  return new Uint8Array([
    ...varintBytes(BigInt((fieldNo << 3) | 2)),
    ...varintBytes(BigInt(payload.length)),
    ...payload
  ])
}

function buildUpdateResponse(treeSize: bigint, vrfProofLength: number): Uint8Array {
  const treeHead = field(1, treeSize)
  const fullTreeHead = field(1, treeHead)
  const vrfProof = new Uint8Array(vrfProofLength).fill(0x77)
  const parts = [field(1, fullTreeHead), field(2, vrfProof), field(3, new Uint8Array(8))]
  return new Uint8Array(parts.flatMap((p) => [...p]))
}

function validInput(overrides: Partial<Parameters<typeof buildKtLogEntry>[0]> = {}) {
  return {
    usernameHash: USERNAME_HASH_B64,
    pqIdentityKey: PQ_KEY,
    signingKeyV2: SIGNING_KEY_V2,
    keyVersion: 1,
    updatedAtDay: 20_100,
    ...overrides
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

test('encodeKtUpdateRequest: search key, value, and proof flag go into the right fields', () => {
  const searchKey = ktSearchKey(USERNAME_HASH)
  const value = buildKtLogEntry(validInput({ keyVersion: 3, updatedAtDay: 20_000 })).value

  const encoded = encodeKtUpdateRequest({ searchKey, value, returnUpdateResponse: true })
  const fields = decodeProtoFields(encoded)

  assert.deepEqual(Array.from(fields.get(1)![0] as Uint8Array), Array.from(searchKey))
  assert.deepEqual(Array.from(fields.get(2)![0] as Uint8Array), Array.from(value))
  assert.equal(fields.get(5)![0], 1n)
  assert.equal(fields.has(3), true)
  assert.equal((fields.get(3)![0] as Uint8Array).length, 0)

  const withoutProof = decodeProtoFields(encodeKtUpdateRequest({ searchKey, value }))
  assert.equal(withoutProof.has(5), false)

  const withConsistency = decodeProtoFields(
    encodeKtUpdateRequest({ searchKey, value, consistency: { last: 7n, distinguished: 9n } })
  )
  const consistency = decodeProtoFields(withConsistency.get(3)![0] as Uint8Array)
  assert.equal(consistency.get(1)![0], 7n)
  assert.equal(consistency.get(2)![0], 9n)
})

test('gRPC framing: 5-byte header, messages in order, trailing bytes returned', () => {
  const a = new Uint8Array([1, 2, 3])
  const b = new Uint8Array([4, 5])

  const frameA = frameGrpcMessage(a)
  assert.equal(frameA[0], 0, 'flag kompresi 0')
  assert.equal(new DataView(frameA.buffer).getUint32(1, false), 3)
  assert.deepEqual(Array.from(frameA.subarray(5)), [1, 2, 3])

  const combined = new Uint8Array([
    ...frameA,
    ...frameGrpcMessage(b),
    ...frameGrpcMessage(new Uint8Array(0))
  ])
  const parsed = parseGrpcFrames(combined)
  assert.equal(parsed.messages.length, 3)
  assert.deepEqual(Array.from(parsed.messages[0]!), [1, 2, 3])
  assert.deepEqual(Array.from(parsed.messages[1]!), [4, 5])
  assert.equal(parsed.messages[2]!.length, 0)
  assert.equal(parsed.rest.length, 0)

  const partial = new Uint8Array([...frameA, ...frameGrpcMessage(b).subarray(0, 3)])
  const parsedPartial = parseGrpcFrames(partial)
  assert.equal(parsedPartial.messages.length, 1)
  assert.equal(parsedPartial.rest.length, 3)

  const compressed = frameGrpcMessage(a)
  compressed[0] = 1
  assert.throws(() => parseGrpcFrames(compressed), /GRPC_COMPRESSED_MESSAGE_UNSUPPORTED/)
})

test('summarizeKtUpdateResponse: tree size & proof length readable', () => {
  const summary = summarizeKtUpdateResponse(buildUpdateResponse(42n, 96))
  assert.equal(summary.treeSize, 42n)
  assert.equal(summary.vrfProofLength, 96)
  assert.equal(summary.hasUpdateProof, true)

  assert.deepEqual(summarizeKtUpdateResponse(new Uint8Array(0)), {
    treeSize: null,
    vrfProofLength: null,
    hasUpdateProof: false
  })
})

test('search key & log value v2', () => {
  const searchKey = ktSearchKey(USERNAME_HASH)
  assert.equal(searchKey.length, 33)
  assert.equal(searchKey[0], KT_USERNAME_HASH_PREFIX)
  assert.deepEqual(Array.from(searchKey.subarray(1)), Array.from(USERNAME_HASH))
  assert.throws(() => ktSearchKey(new Uint8Array(16)), /KT_USERNAME_HASH_LENGTH_INVALID/)

  const value = buildKtLogEntry(validInput({ keyVersion: 7, updatedAtDay: 20_145 })).value
  assert.equal(value.length, KT_VALUE_V2_BYTES)

  const decoded = parseKtValueBytes(value)
  assert.equal(decoded.version, 2)
  assert.equal(decoded.keyVersion, 7)
  assert.equal(decoded.updatedAtDay, 20_145)
  assert.deepEqual(Array.from(decoded.pqIdentityKey.subarray(0, 4)), [0x22, 0x22, 0x22, 0x22])
  assert.equal(decoded.pqIdentityKey.length, 1216)
  assert.deepEqual(Array.from(decoded.signingKeyV2), Array.from(SIGNING_KEY_V2))
})

test('buildKtLogEntry: the entry leaks no identity beyond the search key', () => {
  const entry = buildKtLogEntry(validInput({ keyVersion: 2 }))

  assert.equal(entry.keyVersion, 2)
  assert.equal(entry.searchKey[0], KT_USERNAME_HASH_PREFIX)
  assert.equal(entry.entryTag, ktEntryTag(entry.searchKey))
  assert.equal(entry.entryTag.length, 16)

  const valueHex = Buffer.from(entry.value).toString('hex')
  assert.ok(!valueHex.includes('5a5a5a5a5a5a5a5a'), 'the log value must not contain usernameHash')

  assert.throws(
    () =>
      buildKtLogEntry(
        validInput({ usernameHash: Buffer.from(new Uint8Array(16)).toString('base64url') })
      ),
    /KT_USERNAME_HASH_LENGTH_INVALID/
  )
  assert.throws(() => buildKtLogEntry(validInput({ usernameHash: '' })), /KT_USERNAME_HASH_INVALID/)
})

test('buildKtLogEntry: a bundle without an ML-DSA-65 key is rejected, not written as v1', () => {
  assert.throws(
    () => buildKtLogEntry(validInput({ signingKeyV2: null })),
    /KT_V2_SIGNING_KEY_INVALID/
  )
  assert.throws(
    () => buildKtLogEntry(validInput({ signingKeyV2: new Uint8Array(32) })),
    /KT_V2_SIGNING_KEY_INVALID/
  )
})

test('writer: idempotent, does not throw, and fail-visible', async () => {
  const previousKtUrl = process.env.KT_V2_SERVER_URL
  delete process.env.KT_V2_SERVER_URL
  const dedupe = memoryDedupe()

  const entry = buildKtLogEntry(validInput())

  assert.deepEqual(await commitKeyTransparencyEntry(entry), { ok: false, skipped: 'DISABLED' })

  let calls = 0
  const okTransport = {
    async update() {
      calls++
      return buildUpdateResponse(5n, 96)
    }
  }
  const first = await commitKeyTransparencyEntry(entry, {
    transport: okTransport,
    now: 1_000,
    dedupe
  })
  assert.equal(first.ok, true)
  assert.equal(first.treeSize, 5n)

  const second = await commitKeyTransparencyEntry(entry, {
    transport: okTransport,
    now: 2_000,
    dedupe
  })
  assert.equal(second.skipped, 'DUPLICATE')
  assert.equal(calls, 1)

  const rotated = buildKtLogEntry(
    validInput({ pqIdentityKey: new Uint8Array(1216).fill(0x44), updatedAtDay: 20_101 })
  )
  const afterRotation = await commitKeyTransparencyEntry(rotated, {
    transport: okTransport,
    now: 3_000,
    dedupe
  })
  assert.equal(afterRotation.ok, true)
  assert.equal(calls, 2, 'a changed value must not be deduped away')

  const third = await commitKeyTransparencyEntry(entry, {
    transport: okTransport,
    now: 2_000 + 11 * 60 * 1000,
    dedupe
  })
  assert.equal(third.ok, true)
  assert.equal(calls, 3)

  const failing = await commitKeyTransparencyEntry(entry, {
    transport: {
      async update() {
        throw new Error('KT_UPDATE_TIMEOUT')
      }
    },
    now: 9_000_000,
    dedupe
  })
  assert.equal(failing.ok, false)
  assert.equal(failing.reason, 'KT_UPDATE_TIMEOUT')

  if (previousKtUrl !== undefined) process.env.KT_V2_SERVER_URL = previousKtUrl
})

test('writer: two workers share one dedupe reservation', async () => {
  const dedupe = memoryDedupe()
  const entry = buildKtLogEntry(
    validInput({
      usernameHash: Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).toString(
        'base64url'
      )
    })
  )
  let calls = 0
  const transport = {
    async update() {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return buildUpdateResponse(1n, 96)
    }
  }

  const results = await Promise.all([
    commitKeyTransparencyEntry(entry, { transport, now: 50, dedupe }),
    commitKeyTransparencyEntry(entry, { transport, now: 50, dedupe })
  ])
  assert.equal(calls, 1, 'only one worker writes the shared log entry')
  assert.equal(results.filter((result) => result.skipped === 'DUPLICATE').length, 1)
})

test('publishKeyTransparencyEntry: invalid shapes are not written to the log', async () => {
  let calls = 0
  const transport = {
    async update() {
      calls++
      return new Uint8Array(0)
    }
  }
  const dedupe = memoryDedupe()

  const bad = await publishKeyTransparencyEntry(
    validInput({ usernameHash: Buffer.from(new Uint8Array(16)).toString('base64url') }),
    { transport, dedupe }
  )
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'KT_USERNAME_HASH_LENGTH_INVALID')
  assert.equal(calls, 0, 'no write when the entry is invalid')

  const good = await publishKeyTransparencyEntry(validInput({ keyVersion: 4 }), {
    transport,
    dedupe
  })
  assert.equal(good.ok, true)
  assert.equal(calls, 1)
})

test('recovery path: peppered shapes are skipped with a distinguishable reason', async () => {
  const peppered = 'a1'.repeat(32)
  assert.equal(peppered.length, 64)

  let calls = 0
  const transport = {
    async update() {
      calls++
      return new Uint8Array(0)
    }
  }
  const entry = {
    pqIdentityKey: PQ_KEY,
    signingKeyV2: SIGNING_KEY_V2,
    keyVersion: 2,
    updatedAtDay: 20_100
  }

  const dedupe = memoryDedupe()
  const skipped = await publishKeyTransparencyEntry(
    { usernameHash: peppered, ...entry },
    { transport, dedupe }
  )
  assert.equal(skipped.ok, false)
  assert.equal(skipped.reason, 'KT_USERNAME_HASH_LENGTH_INVALID')
  assert.equal(calls, 0, 'peppered shapes must not be written to the log')

  const published = await publishKeyTransparencyEntry(
    { usernameHash: USERNAME_HASH_B64, ...entry },
    { transport, dedupe }
  )
  assert.equal(published.ok, true, `KT write failed: ${published.reason ?? 'unknown'}`)
  assert.equal(calls, 1)
})

test('wiring: registration (keyVersion 1) + recovery (keyVersion 2), fire-and-forget, daily bucket', () => {
  const auth = read('../src/routes/auth.ts')

  const calls = auth.match(/void publishKeyTransparencyEntry\(\{[\s\S]*?\n\s*\}\)/g) ?? []
  assert.equal(calls.length, 2, 'two sites: registration + account recovery')

  const versionOne = calls.filter((call) => /keyVersion: KT_KEY_VERSION_REGISTRATION,/.test(call))
  const versionTwo = calls.filter((call) => /keyVersion: KT_KEY_VERSION_RECOVERY,/.test(call))
  assert.equal(versionOne.length, 1, 'registration writes with the registration label')
  assert.equal(versionTwo.length, 1, 'recovery writes with the recovery label')
  assert.doesNotMatch(auth, /keyVersion: [0-9]+,\n\s+updatedAtDay/, 'no magic-number flow label')

  for (const call of calls) {
    assert.doesNotMatch(
      call,
      /await publishKeyTransparencyEntry/,
      'the log must not block the response'
    )
    assert.match(
      call,
      /updatedAtDay: Math\.floor\(dayBucket\(\)\.getTime\(\) \/ 86_400_000\)/,
      'updatedAtDay = daily bucket'
    )
    assert.match(call, /pqIdentityKey: Buffer\.from\(pqPublicKey, 'base64url'\),/)
    assert.match(call, /signingKeyV2: Buffer\.from\(signingKeyV2, 'base64url'\),/)
    assert.doesNotMatch(
      call,
      /userId|passwordHash|encryptedPrivateKey|fingerprint|installationTag|req\.ip/,
      'the public log must not contain identity/secrets'
    )
  }

  let cursor = 0
  for (const label of ['registration', 'recovery'] as const) {
    const publishIndex = auth.indexOf('void publishKeyTransparencyEntry({', cursor)
    assert.ok(publishIndex > -1, `site ${label} not found`)

    const writeIndex = auth.lastIndexOf('await prisma.', publishIndex)
    assert.ok(
      writeIndex > -1 && writeIndex < publishIndex,
      `${label}: log write must come after the DB write`
    )
    assert.ok(
      auth.indexOf('res.', publishIndex) > publishIndex,
      `${label}: response after the write`
    )

    cursor = publishIndex + 1
  }
})

test('wiring: paths that overwrite Device.publicKey = 2 written + 1 excluded + 1 not a write', () => {
  const srcRoot = join(here, '..', 'src')
  const sources: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) sources.push(full)
    }
  }
  walk(srcRoot)

  const writePattern = /signingKeyV2: Buffer\.from\(/
  const readSrc = (file: string) => readFileSync(join(srcRoot, file), 'utf8')
  const writers = sources
    .filter((file) => writePattern.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(srcRoot.length + 1).replace(/\\/g, '/'))
    .filter((file) => file !== 'utils/reportReveal.ts')
    .sort()

  assert.deepEqual(
    writers,
    ['routes/auth.ts'],
    'new path overwriting an identity key: decide its log status first (docs/32 §32.7 point 2)'
  )

  assert.match(
    readSrc('network/realtimeHandlers.ts'),
    /where: \{ pqPublicKey: Buffer\.from\(/,
    'realtimeHandlers only looks up the device with that key, not overwrites it'
  )
  assert.match(
    readSrc('utils/reportReveal.ts'),
    /where: \{ userId: input\.senderUserId, signingKeyV2: Buffer\.from\(signingKey\) \}/,
    'reportReveal only looks up a device by signing key, it does not overwrite one'
  )

  for (const logged of ['routes/auth.ts', 'routes/keys.ts'] as const) {
    assert.match(
      readSrc(logged),
      /publishKeyTransparencyEntry\(|publishIdentityKeyChange\(/,
      `${logged} writes the log`
    )
  }

  assert.match(
    readSrc('routes/keys.ts'),
    /markPirSnapshotDirty\('prekey-bundle'\)/,
    'prekey bundles must mark the PIR snapshot stale'
  )
})

const KT_LIVE_WRITE = process.env.NYX_KT_LIVE_WRITE === '1' && Boolean(process.env.KT_V2_SERVER_URL)

test(
  'live: a real write to the KT v2 log (opt-in NYX_KT_LIVE_WRITE=1)',
  { skip: !KT_LIVE_WRITE },
  async () => {
    const usernameHash = new Uint8Array(32)
    for (let i = 0; i < 32; i++) usernameHash[i] = (i * 7 + (Date.now() % 251)) & 0xff

    const result = await publishKeyTransparencyEntry(
      validInput({ usernameHash: Buffer.from(usernameHash).toString('base64url') }),
      { dedupe: memoryDedupe() }
    )

    assert.equal(result.ok, true, `KT write failed: ${result.reason ?? 'unknown'}`)
    assert.ok(
      result.treeSize !== null && result.treeSize >= 1n,
      'the tree size must grow after an update'
    )
  }
)
