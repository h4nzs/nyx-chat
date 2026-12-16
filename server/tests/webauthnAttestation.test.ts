// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ATTESTATION_CHALLENGE_TTL_SECONDS,
  DEFAULT_ATTESTATION_POLICY,
  TPM_AIK_EKU_OID,
  attestationChallengeKey,
  attestationPolicyFromEnv,
  classifyAttestationTier,
  consumeAttestationChallenge,
  evaluateAttestationPolicy,
  hasCertificateChain,
  loadAttestationRootCerts,
  storeAttestationChallenge,
  verifyAttestationChain,
  verifyNewAccountAttestation
} from '../src/utils/webauthnAttestation.js'

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function header(major: number, length: number): Uint8Array {
  if (length < 24) return new Uint8Array([(major << 5) | length])
  if (length < 0x100) return new Uint8Array([(major << 5) | 24, length])
  if (length < 0x10000) return new Uint8Array([(major << 5) | 25, length >> 8, length & 0xff])
  throw new Error('CBOR length not supported in this test')
}

const cborUint = (v: number): Uint8Array => header(0, v)
const cborNegInt = (v: number): Uint8Array => header(1, -v - 1)
const cborBytes = (b: Uint8Array): Uint8Array => concat(header(2, b.length), b)
const cborText = (s: string): Uint8Array => {
  const bytes = new TextEncoder().encode(s)
  return concat(header(3, bytes.length), bytes)
}
const cborArray = (items: Uint8Array[]): Uint8Array => concat(header(4, items.length), ...items)
const cborMap = (entries: Array<[Uint8Array, Uint8Array]>): Uint8Array =>
  concat(header(5, entries.length), ...entries.flat())

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array): Uint8Array =>
  new Uint8Array(crypto.createHash('sha256').update(data).digest())

const CREDENTIAL_ID = new Uint8Array(Array.from({ length: 32 }, (_, i) => i + 1))
const AAGUID_ZEROS = new Uint8Array(16)

function coseEc2P256(x?: Uint8Array, y?: Uint8Array): Uint8Array {
  return cborMap([
    [cborUint(1), cborUint(2)],
    [cborUint(3), cborNegInt(-7)],
    [cborNegInt(-1), cborUint(1)],
    [cborNegInt(-2), cborBytes(x ?? new Uint8Array(32).fill(0x11))],
    [cborNegInt(-3), cborBytes(y ?? new Uint8Array(32).fill(0x22))]
  ])
}

function buildAuthData(opts: {
  rpId: string
  userVerified?: boolean
  aaguid?: Uint8Array
  coseKey?: Uint8Array
}): Uint8Array {
  const rpIdHash = sha256(new TextEncoder().encode(opts.rpId))
  const flags = new Uint8Array([0x01 | 0x40 | (opts.userVerified === false ? 0 : 0x04)])
  const counter = new Uint8Array([0, 0, 0, 1])
  const aaguid = opts.aaguid ?? AAGUID_ZEROS
  const credIdLen = new Uint8Array([CREDENTIAL_ID.length >> 8, CREDENTIAL_ID.length & 0xff])
  return concat(
    rpIdHash,
    flags,
    counter,
    aaguid,
    credIdLen,
    CREDENTIAL_ID,
    opts.coseKey ?? coseEc2P256()
  )
}

function buildAttestationObject(opts: {
  authData: Uint8Array
  fmt?: string
  attStmt?: Array<[Uint8Array, Uint8Array]>
}): Uint8Array {
  return cborMap([
    [cborText('fmt'), cborText(opts.fmt ?? 'none')],
    [cborText('attStmt'), cborMap(opts.attStmt ?? [])],
    [cborText('authData'), cborBytes(opts.authData)]
  ])
}

function clientDataFor(challenge: string, origin: string): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false })
  )
}

function buildRegistrationResponse(opts: {
  attestationObject: Uint8Array
  challenge: string
  origin: string
}): Record<string, unknown> {
  const clientDataJSON = new TextDecoder().decode(clientDataFor(opts.challenge, opts.origin))
  return {
    id: b64url(CREDENTIAL_ID),
    rawId: b64url(CREDENTIAL_ID),
    type: 'public-key',
    response: {
      clientDataJSON: b64url(new TextEncoder().encode(clientDataJSON)),
      attestationObject: b64url(opts.attestationObject)
    },
    clientExtensionResults: {},
    authenticatorAttachment: 'platform'
  }
}

const RPID = 'app.example.test'
const ORIGIN = 'https://app.example.test'
const CHALLENGE = b64url(new Uint8Array(32).fill(0x42))

function validNoneAttestation(): {
  response: Record<string, unknown>
  attestationObject: Uint8Array
} {
  const attestationObject = buildAttestationObject({ authData: buildAuthData({ rpId: RPID }) })
  return {
    response: buildRegistrationResponse({
      attestationObject,
      challenge: CHALLENGE,
      origin: ORIGIN
    }),
    attestationObject
  }
}

test('classifyAttestationTier: none / self / hardware', () => {
  assert.equal(classifyAttestationTier({ fmt: 'none', hasCertificateChain: false }), 'none')
  assert.equal(classifyAttestationTier({ fmt: 'packed', hasCertificateChain: true }), 'hardware')
  assert.equal(classifyAttestationTier({ fmt: 'packed', hasCertificateChain: false }), 'self')
  assert.equal(classifyAttestationTier({ fmt: 'tpm', hasCertificateChain: true }), 'hardware')
})

const trustedChain = (overrides: Partial<ReturnType<typeof baseChain>> = {}) => ({
  ...baseChain(),
  ...overrides
})
const baseChain = () => ({
  length: 2,
  linked: true,
  topSelfSigned: true,
  withinValidity: true,
  topFingerprint: 'AA:BB:CC',
  pinnedRootMatch: null as boolean | null,
  leafExtendedKeyUsage: [TPM_AIK_EKU_OID],
  failures: [] as string[]
})

test('evaluateAttestationPolicy: matriks keputusan', () => {
  const hardware = {
    fmt: 'packed',
    aaguid: '2c80f6f2-1b0d-4b1a-9d1a-000000000001',
    credentialDeviceType: 'singleDevice',
    userVerified: true,
    hasCertificateChain: true,
    certificateChain: trustedChain()
  }
  assert.deepEqual(evaluateAttestationPolicy(hardware), { accepted: true, tier: 'hardware' })

  assert.deepEqual(
    evaluateAttestationPolicy({ ...hardware, fmt: 'none', hasCertificateChain: false }),
    {
      accepted: false,
      tier: 'none',
      reason: 'NOT_HARDWARE_ATTESTATION'
    }
  )

  assert.deepEqual(evaluateAttestationPolicy({ ...hardware, hasCertificateChain: false }), {
    accepted: false,
    tier: 'self',
    reason: 'SELF_ATTESTATION_NOT_ALLOWED'
  })
  assert.deepEqual(
    evaluateAttestationPolicy(
      { ...hardware, hasCertificateChain: false },
      { ...DEFAULT_ATTESTATION_POLICY, allowSelfAttestation: true }
    ),
    { accepted: true, tier: 'self' }
  )

  const noneAllowed = {
    ...DEFAULT_ATTESTATION_POLICY,
    allowedFormats: ['none'],
    allowNoneAttestation: true
  }
  assert.deepEqual(
    evaluateAttestationPolicy(
      { ...hardware, fmt: 'none', hasCertificateChain: false },
      noneAllowed
    ),
    { accepted: true, tier: 'none' }
  )

  assert.deepEqual(evaluateAttestationPolicy({ ...hardware, fmt: 'android-safetynet' }), {
    accepted: false,
    tier: 'hardware',
    reason: 'ATTESTATION_FORMAT_NOT_ALLOWED'
  })

  const blocked = evaluateAttestationPolicy(hardware, {
    ...DEFAULT_ATTESTATION_POLICY,
    blockedAaguids: [hardware.aaguid.toLowerCase()]
  })
  assert.equal(blocked.accepted, false)
  assert.equal(blocked.reason, 'AAGUID_BLOCKED')

  assert.equal(
    evaluateAttestationPolicy({ ...hardware, userVerified: false }).reason,
    'USER_VERIFICATION_REQUIRED'
  )
  assert.equal(
    evaluateAttestationPolicy({ ...hardware, credentialDeviceType: 'multiDevice' }).reason,
    'SYNCED_AUTHENTICATOR_NOT_ALLOWED'
  )
  assert.deepEqual(
    evaluateAttestationPolicy(
      { ...hardware, credentialDeviceType: 'multiDevice' },
      { ...DEFAULT_ATTESTATION_POLICY, requireSingleDevice: false }
    ),
    { accepted: true, tier: 'hardware' }
  )

  assert.equal(
    evaluateAttestationPolicy({
      ...hardware,
      certificateChain: trustedChain({ failures: ['CERTIFICATE_EXPIRED'] })
    }).reason,
    'CERTIFICATE_EXPIRED'
  )
  assert.equal(
    evaluateAttestationPolicy({
      ...hardware,
      certificateChain: trustedChain({ failures: ['CHAIN_TOO_SHORT', 'TOP_NOT_SELF_SIGNED'] })
    }).reason,
    'CHAIN_TOO_SHORT'
  )
  assert.equal(
    evaluateAttestationPolicy({ ...hardware, certificateChain: null }).reason,
    'ATTESTATION_CHAIN_UNPARSEABLE'
  )
  assert.deepEqual(
    evaluateAttestationPolicy(
      { ...hardware, certificateChain: trustedChain({ failures: ['ROOT_NOT_TRUSTED'] }) },
      { ...DEFAULT_ATTESTATION_POLICY, requireVerifiedChain: false }
    ),
    { accepted: true, tier: 'hardware' }
  )

  assert.equal(
    evaluateAttestationPolicy({
      ...hardware,
      fmt: 'tpm',
      certificateChain: trustedChain({ leafExtendedKeyUsage: ['1.3.6.1.5.5.7.3.2'] })
    }).reason,
    'TPM_AIK_EKU_MISSING'
  )
  assert.deepEqual(evaluateAttestationPolicy({ ...hardware, fmt: 'tpm' }), {
    accepted: true,
    tier: 'hardware'
  })
  assert.deepEqual(
    evaluateAttestationPolicy(
      { ...hardware, fmt: 'tpm', certificateChain: trustedChain({ leafExtendedKeyUsage: [] }) },
      { ...DEFAULT_ATTESTATION_POLICY, requireTpmAikEku: false }
    ),
    { accepted: true, tier: 'hardware' }
  )
})

test('attestationPolicyFromEnv: strict default, explicit override', () => {
  const defaults = attestationPolicyFromEnv({} as NodeJS.ProcessEnv)
  assert.deepEqual(defaults, DEFAULT_ATTESTATION_POLICY)

  assert.equal(defaults.requireVerifiedChain, true)
  assert.equal(defaults.requireTpmAikEku, true)
  assert.deepEqual(defaults.trustedAttestationRoots, [])

  const relaxed = attestationPolicyFromEnv({
    ABUSE_ATTESTATION_FORMATS: 'packed, tpm ',
    ABUSE_ATTESTATION_ALLOW_SELF: 'on',
    ABUSE_ATTESTATION_ALLOW_NONE: 'on',
    ABUSE_ATTESTATION_BLOCKED_AAGUIDS: 'AAAA-1, BBBB-2',
    ABUSE_ATTESTATION_ALLOW_NO_UV: 'on',
    ABUSE_ATTESTATION_ALLOW_SYNCED: 'on',
    ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'on',
    ABUSE_ATTESTATION_ROOTS: 'aa:bb, cc:dd',
    ABUSE_ATTESTATION_ALLOW_NO_AIK_EKU: 'on'
  } as NodeJS.ProcessEnv)
  assert.deepEqual(relaxed.allowedFormats, ['packed', 'tpm'])
  assert.equal(relaxed.allowSelfAttestation, true)
  assert.equal(relaxed.allowNoneAttestation, true)
  assert.deepEqual(relaxed.blockedAaguids, ['aaaa-1', 'bbbb-2'])
  assert.equal(relaxed.requireUserVerification, false)
  assert.equal(relaxed.requireSingleDevice, false)
  assert.equal(relaxed.requireVerifiedChain, false)
  assert.deepEqual(relaxed.trustedAttestationRoots, ['aa:bb', 'cc:dd'])
  assert.equal(relaxed.requireTpmAikEku, false)
})

test('attestationPolicyFromEnv: synced passkey combination (Android/iOS) accepted as-is', () => {
  const policy = attestationPolicyFromEnv({
    ABUSE_ATTESTATION_FORMATS: 'packed,tpm,android-key,apple,fido-u2f,none',
    ABUSE_ATTESTATION_ALLOW_NONE: 'on',
    ABUSE_ATTESTATION_ALLOW_SYNCED: 'on'
  } as NodeJS.ProcessEnv)

  const passkey = {
    fmt: 'none',
    aaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4',
    credentialDeviceType: 'multiDevice',
    userVerified: true,
    hasCertificateChain: false,
    certificateChain: null
  }
  assert.deepEqual(evaluateAttestationPolicy(passkey, policy), { accepted: true, tier: 'none' })

  const formatsOnlyHardware = attestationPolicyFromEnv({
    ABUSE_ATTESTATION_FORMATS: 'packed,tpm,android-key,apple,fido-u2f',
    ABUSE_ATTESTATION_ALLOW_NONE: 'on',
    ABUSE_ATTESTATION_ALLOW_SYNCED: 'on'
  } as NodeJS.ProcessEnv)
  assert.equal(
    evaluateAttestationPolicy(passkey, formatsOnlyHardware).reason,
    'ATTESTATION_FORMAT_NOT_ALLOWED'
  )
})

test('verifyNewAccountAttestation: `none` is cryptographically valid but rejected by policy', async () => {
  const { response } = validNoneAttestation()

  const result = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })

  assert.equal(result.verified, false)
  assert.equal(result.tier, 'none')
  assert.equal(result.reason, 'NOT_HARDWARE_ATTESTATION')
  assert.equal(result.credentialId, b64url(CREDENTIAL_ID))
  assert.ok(result.credentialPublicKey && result.credentialPublicKey.length > 0)
  assert.equal(result.counter, 1)
  assert.equal(result.credentialDeviceType, 'singleDevice')
  assert.equal(result.aaguid, '00000000-0000-0000-0000-000000000000')
})

test('verifyNewAccountAttestation: wrong challenge/origin/RP ID rejected by the library', async () => {
  const { response } = validNoneAttestation()

  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response,
      expectedChallenge: b64url(new Uint8Array(32).fill(0x99)),
      expectedOrigin: ORIGIN,
      expectedRPID: RPID
    })
  )

  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response,
      expectedChallenge: CHALLENGE,
      expectedOrigin: 'https://evil.test',
      expectedRPID: RPID
    })
  )

  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response,
      expectedChallenge: CHALLENGE,
      expectedOrigin: ORIGIN,
      expectedRPID: 'example.test'
    })
  )
})

test('verifyNewAccountAttestation: malformed structures rejected (not silently passed)', async () => {
  const { response } = validNoneAttestation()

  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response: {
        ...response,
        type: 'public-key' as const,
        id: 'not-base64url!',
        rawId: 'different'
      },
      expectedChallenge: CHALLENGE,
      expectedOrigin: ORIGIN,
      expectedRPID: RPID
    })
  )

  const bogus = buildAttestationObject({
    authData: buildAuthData({ rpId: RPID }),
    attStmt: [[cborText('sig'), cborBytes(new Uint8Array(8))]]
  })
  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response: buildRegistrationResponse({
        attestationObject: bogus,
        challenge: CHALLENGE,
        origin: ORIGIN
      }),
      expectedChallenge: CHALLENGE,
      expectedOrigin: ORIGIN,
      expectedRPID: RPID
    })
  )

  const noUv = buildAttestationObject({
    authData: buildAuthData({ rpId: RPID, userVerified: false })
  })
  await assert.rejects(() =>
    verifyNewAccountAttestation({
      response: buildRegistrationResponse({
        attestationObject: noUv,
        challenge: CHALLENGE,
        origin: ORIGIN
      }),
      expectedChallenge: CHALLENGE,
      expectedOrigin: ORIGIN,
      expectedRPID: RPID
    })
  )
})

test('hasCertificateChain: true only when x5c really exists', () => {
  const { attestationObject } = validNoneAttestation()
  assert.equal(hasCertificateChain(attestationObject), false)

  const withChain = buildAttestationObject({
    authData: buildAuthData({ rpId: RPID }),
    fmt: 'packed',
    attStmt: [
      [
        cborText('x5c'),
        cborArray([cborBytes(new Uint8Array([1, 2, 3])), cborBytes(new Uint8Array([4, 5]))])
      ]
    ]
  })
  assert.equal(hasCertificateChain(withChain), true)

  const emptyChain = buildAttestationObject({
    authData: buildAuthData({ rpId: RPID }),
    fmt: 'packed',
    attStmt: [[cborText('x5c'), cborArray([])]]
  })
  assert.equal(hasCertificateChain(emptyChain), false)

  assert.equal(hasCertificateChain(new Uint8Array([0xff, 0x00])), false)
})

test('attestation challenge: single use (store → consume → fail)', async () => {
  const store = new Map<string, { value: string; ttl: number }>()
  let evalCalls = 0
  const redis = {
    async setEx(key: string, seconds: number, value: string) {
      store.set(key, { value, ttl: seconds })
      return 'OK'
    },
    async eval(_script: string, options: { keys: string[]; arguments: string[] }) {
      evalCalls++
      const key = options.keys[0]!
      const entry = store.get(key)
      if (!entry) return null
      store.delete(key)
      return entry.value
    }
  }

  await storeAttestationChallenge(redis, CHALLENGE)
  const entry = store.get(attestationChallengeKey(CHALLENGE))
  assert.ok(entry)
  assert.equal(entry!.ttl, ATTESTATION_CHALLENGE_TTL_SECONDS)
  assert.equal(entry!.value, '1')

  assert.equal(await consumeAttestationChallenge(redis, CHALLENGE), true)
  assert.equal(
    await consumeAttestationChallenge(redis, CHALLENGE),
    false,
    'a challenge must not be used twice'
  )
  assert.equal(
    await consumeAttestationChallenge(redis, 'never-existed'),
    false,
    'unknown challenge rejected'
  )
  assert.equal(
    await consumeAttestationChallenge(redis, ''),
    false,
    'empty challenge rejected without touching Redis'
  )
  assert.equal(evalCalls, 3)
})

const FIXTURE_DIR = new URL('./fixtures/webauthn/', import.meta.url)
const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(name, FIXTURE_DIR)))
const aikLeafDer = readFixture('leaf-aik.der')
const plainLeafDer = readFixture('leaf-plain.der')
const chainedLeafDer = readFixture('leaf-chained.der')
const intermediateDer = readFixture('intermediate-ca.der')
const rootCaDer = readFixture('root-ca.der')
const aikKey = crypto.createPrivateKey(readFileSync(new URL('leaf-aik.key.pem', FIXTURE_DIR)))
const chainedKey = crypto.createPrivateKey(
  readFileSync(new URL('leaf-chained.key.pem', FIXTURE_DIR))
)
const ROOT_FINGERPRINT = new crypto.X509Certificate(Buffer.from(rootCaDer)).fingerprint256

function packedAttestation(opts: {
  authData: Uint8Array
  challenge: string
  origin: string
  key: crypto.KeyObject
  chain: Uint8Array[] | null
  fmt?: string
  tamperSignature?: boolean
}): Uint8Array {
  const signed = concat(opts.authData, sha256(clientDataFor(opts.challenge, opts.origin)))
  const signature = new Uint8Array(crypto.sign('sha256', signed, opts.key))
  if (opts.tamperSignature) signature[signature.length - 1] ^= 0xff

  const attStmt: Array<[Uint8Array, Uint8Array]> = [
    [cborText('alg'), cborNegInt(-7)],
    [cborText('sig'), cborBytes(signature)]
  ]
  if (opts.chain) attStmt.push([cborText('x5c'), cborArray(opts.chain.map(cborBytes))])
  return buildAttestationObject({ authData: opts.authData, fmt: opts.fmt ?? 'packed', attStmt })
}

test('verifyAttestationChain: real chains pass, violations are detected', () => {
  const ok = verifyAttestationChain([aikLeafDer, rootCaDer])
  assert.deepEqual(ok.failures, [])
  assert.equal(ok.length, 2)
  assert.equal(ok.linked, true)
  assert.equal(ok.topSelfSigned, true)
  assert.equal(ok.withinValidity, true)
  assert.equal(ok.topFingerprint, ROOT_FINGERPRINT)
  assert.ok(ok.leafExtendedKeyUsage.includes(TPM_AIK_EKU_OID), 'the AIK leaf must have the TPM EKU')

  const single = verifyAttestationChain([aikLeafDer])
  assert.ok(single.failures.includes('CHAIN_TOO_SHORT'))

  assert.ok(verifyAttestationChain([rootCaDer, aikLeafDer]).failures.includes('CHAIN_NOT_LINKED'))

  assert.ok(
    verifyAttestationChain([aikLeafDer, rootCaDer], {
      now: new Date('2100-01-01')
    }).failures.includes('CERTIFICATE_EXPIRED')
  )
  assert.ok(
    verifyAttestationChain([aikLeafDer, rootCaDer], {
      now: new Date('2000-01-01')
    }).failures.includes('CERTIFICATE_NOT_YET_VALID')
  )

  const pinnedOk = verifyAttestationChain([aikLeafDer, rootCaDer], {
    trustedRootFingerprints: [ROOT_FINGERPRINT]
  })
  assert.deepEqual(pinnedOk.failures, [])
  assert.equal(pinnedOk.pinnedRootMatch, true)

  const pinnedBad = verifyAttestationChain([aikLeafDer, rootCaDer], {
    trustedRootFingerprints: ['AA:BB:CC:DD']
  })
  assert.equal(pinnedBad.pinnedRootMatch, false)
  assert.ok(pinnedBad.failures.includes('ROOT_NOT_TRUSTED'))

  const plain = verifyAttestationChain([plainLeafDer, rootCaDer])
  assert.deepEqual(plain.failures, [])
  assert.deepEqual(plain.leafExtendedKeyUsage, [])

  assert.deepEqual(verifyAttestationChain([new Uint8Array([1, 2, 3])]).failures, [
    'CHAIN_UNPARSEABLE'
  ])
})

test('verifyNewAccountAttestation: real packed + x5c ACCEPTED as the hardware tier', async () => {
  const authData = buildAuthData({ rpId: RPID })
  const attestationObject = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer, rootCaDer]
  })

  const result = await verifyNewAccountAttestation({
    response: buildRegistrationResponse({
      attestationObject,
      challenge: CHALLENGE,
      origin: ORIGIN
    }),
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })

  assert.equal(result.verified, true, `rejected: ${result.reason}`)
  assert.equal(result.tier, 'hardware')
  assert.equal(result.reason, undefined)
  assert.equal(result.credentialId, b64url(CREDENTIAL_ID))
  assert.ok(result.credentialPublicKey && result.credentialPublicKey.length > 0)
})

test('verifyNewAccountAttestation: pinned root accepts the right root and rejects another root', async () => {
  const authData = buildAuthData({ rpId: RPID })
  const attestationObject = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer, rootCaDer]
  })
  const response = buildRegistrationResponse({
    attestationObject,
    challenge: CHALLENGE,
    origin: ORIGIN
  })

  const trusted = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID,
    policy: { ...DEFAULT_ATTESTATION_POLICY, trustedAttestationRoots: [ROOT_FINGERPRINT] }
  })
  assert.equal(trusted.verified, true, `rejected: ${trusted.reason}`)

  const untrusted = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID,
    policy: { ...DEFAULT_ATTESTATION_POLICY, trustedAttestationRoots: ['AA:BB:CC:DD'] }
  })
  assert.equal(untrusted.verified, false)
  assert.equal(untrusted.reason, 'ROOT_NOT_TRUSTED')
})

test('verifyAttestationChain: x5c without a root accepted when its root is pinned (real device shape)', () => {
  const leafOnly = verifyAttestationChain([aikLeafDer], { trustedRootCerts: [rootCaDer] })
  assert.deepEqual(leafOnly.failures, [])
  assert.equal(leafOnly.anchoredBy, 'pinned-root')
  assert.equal(leafOnly.pinnedRootMatch, true)

  const fingerprintOnly = verifyAttestationChain([aikLeafDer], {
    trustedRootFingerprints: [ROOT_FINGERPRINT]
  })
  assert.ok(fingerprintOnly.failures.includes('CHAIN_TOO_SHORT'))
  assert.equal(fingerprintOnly.pinnedRootMatch, false)

  const wrongRoot = verifyAttestationChain([aikLeafDer], { trustedRootCerts: [plainLeafDer] })
  assert.ok(wrongRoot.failures.includes('ROOT_NOT_TRUSTED'))

  const singlePinned = verifyAttestationChain([rootCaDer], {
    trustedRootFingerprints: [ROOT_FINGERPRINT]
  })
  assert.equal(singlePinned.anchoredBy, 'pinned-root')
  assert.equal(singlePinned.length, 1)
  assert.equal(singlePinned.failures.includes('CHAIN_TOO_SHORT'), false)
  assert.equal(singlePinned.failures.includes('ROOT_NOT_TRUSTED'), false)
  assert.deepEqual(singlePinned.failures, ['LEAF_IS_CA'])
})

test('verifyAttestationChain: 3-level path (leaf→intermediate) with a pinned root', () => {
  const ok = verifyAttestationChain([chainedLeafDer, intermediateDer], {
    trustedRootCerts: [rootCaDer]
  })
  assert.deepEqual(ok.failures, [])
  assert.equal(ok.anchoredBy, 'pinned-root')
  assert.equal(ok.length, 2)

  assert.ok(
    verifyAttestationChain([chainedLeafDer, intermediateDer]).failures.includes(
      'TOP_NOT_SELF_SIGNED'
    )
  )

  assert.ok(
    verifyAttestationChain([chainedLeafDer, intermediateDer], {
      trustedRootCerts: [plainLeafDer]
    }).failures.includes('ROOT_NOT_TRUSTED')
  )

  const full = verifyAttestationChain([chainedLeafDer, intermediateDer, rootCaDer], {
    trustedRootFingerprints: [ROOT_FINGERPRINT]
  })
  assert.deepEqual(full.failures, [])
  assert.equal(full.anchoredBy, 'pinned-root')
})

test('verifyNewAccountAttestation: real device chains (root not in x5c) accepted', async () => {
  const authData = buildAuthData({ rpId: RPID })
  const attestationObject = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: chainedKey,
    chain: [chainedLeafDer, intermediateDer]
  })
  const response = buildRegistrationResponse({
    attestationObject,
    challenge: CHALLENGE,
    origin: ORIGIN
  })

  const accepted = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID,
    policy: { ...DEFAULT_ATTESTATION_POLICY, trustedAttestationRootCerts: [rootCaDer] }
  })
  assert.equal(accepted.verified, true, `rejected: ${accepted.reason}`)
  assert.equal(accepted.tier, 'hardware')

  const rejected = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })
  assert.equal(rejected.verified, false)
  assert.equal(rejected.reason, 'TOP_NOT_SELF_SIGNED')
})

test('verifyNewAccountAttestation: a pinned root closes the path even when x5c has no root', async () => {
  const authData = buildAuthData({ rpId: RPID })
  const attestationObject = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer]
  })
  const response = buildRegistrationResponse({
    attestationObject,
    challenge: CHALLENGE,
    origin: ORIGIN
  })

  const accepted = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID,
    policy: { ...DEFAULT_ATTESTATION_POLICY, trustedAttestationRootCerts: [rootCaDer] }
  })
  assert.equal(accepted.verified, true, `rejected: ${accepted.reason}`)
  assert.equal(accepted.tier, 'hardware')

  const rejected = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })
  assert.equal(rejected.verified, false)
  assert.equal(rejected.reason, 'CHAIN_TOO_SHORT')
})

test('attestationPolicyFromEnv: ABUSE_ATTESTATION_ROOTS_FILE read as DER roots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-attest-roots-'))
  try {
    const pemPath = join(dir, 'roots.pem')
    writeFileSync(pemPath, new crypto.X509Certificate(Buffer.from(rootCaDer)).toString())

    const policy = attestationPolicyFromEnv({
      ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN: 'off',
      ABUSE_ATTESTATION_ROOTS_FILE: pemPath
    })
    assert.equal(policy.requireVerifiedChain, true)
    assert.equal(policy.trustedAttestationRootCerts.length, 1)
    assert.deepEqual(new Uint8Array(policy.trustedAttestationRootCerts[0]!), rootCaDer)

    assert.throws(
      () => attestationPolicyFromEnv({ ABUSE_ATTESTATION_ROOTS_FILE: join(dir, 'missing.pem') }),
      /ABUSE_ATTESTATION_ROOTS_FILE cannot be read/
    )

    const emptyPath = join(dir, 'empty.pem')
    writeFileSync(emptyPath, '# not a certificate\n')
    assert.throws(() => loadAttestationRootCerts(emptyPath), /has no PEM certificate/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyNewAccountAttestation: modified signature / single certificate / unlinked chain rejected', async () => {
  const authData = buildAuthData({ rpId: RPID })

  const tampered = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer, rootCaDer],
    tamperSignature: true
  })
  let tamperedAccepted = false
  try {
    const tamperedResult = await verifyNewAccountAttestation({
      response: buildRegistrationResponse({
        attestationObject: tampered,
        challenge: CHALLENGE,
        origin: ORIGIN
      }),
      expectedChallenge: CHALLENGE,
      expectedOrigin: ORIGIN,
      expectedRPID: RPID
    })
    tamperedAccepted = tamperedResult.verified
  } catch {
    tamperedAccepted = false
  }
  assert.equal(
    tamperedAccepted,
    false,
    'a modified signature was accepted — this is a security failure'
  )

  const singleCert = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer]
  })
  const singleResult = await verifyNewAccountAttestation({
    response: buildRegistrationResponse({
      attestationObject: singleCert,
      challenge: CHALLENGE,
      origin: ORIGIN
    }),
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })
  assert.equal(singleResult.verified, false)
  assert.equal(singleResult.reason, 'CHAIN_TOO_SHORT')

  const unlinked = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: aikKey,
    chain: [aikLeafDer, plainLeafDer]
  })
  const unlinkedResult = await verifyNewAccountAttestation({
    response: buildRegistrationResponse({
      attestationObject: unlinked,
      challenge: CHALLENGE,
      origin: ORIGIN
    }),
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })
  assert.equal(unlinkedResult.verified, false)
  assert.equal(unlinkedResult.reason, 'CHAIN_NOT_LINKED')
})

test('verifyNewAccountAttestation: packed self (no x5c) rejected unless the operator allows it', async () => {
  const credentialKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = credentialKey.publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const cose = coseEc2P256(
    new Uint8Array(Buffer.from(jwk.x, 'base64url')),
    new Uint8Array(Buffer.from(jwk.y, 'base64url'))
  )
  const authData = buildAuthData({ rpId: RPID, coseKey: cose })
  const attestationObject = packedAttestation({
    authData,
    challenge: CHALLENGE,
    origin: ORIGIN,
    key: credentialKey.privateKey,
    chain: null
  })
  const response = buildRegistrationResponse({
    attestationObject,
    challenge: CHALLENGE,
    origin: ORIGIN
  })

  const rejected = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID
  })
  assert.equal(rejected.verified, false)
  assert.equal(rejected.tier, 'self')
  assert.equal(rejected.reason, 'SELF_ATTESTATION_NOT_ALLOWED')

  const allowed = await verifyNewAccountAttestation({
    response,
    expectedChallenge: CHALLENGE,
    expectedOrigin: ORIGIN,
    expectedRPID: RPID,
    policy: { ...DEFAULT_ATTESTATION_POLICY, allowSelfAttestation: true }
  })
  assert.equal(allowed.verified, true, `rejected: ${allowed.reason}`)
  assert.equal(allowed.tier, 'self')
})
