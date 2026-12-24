// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_SEAL_V2_MAGIC,
  PQ_SEAL_V2_MIN_BYTES,
  SEALED_SENDER_HEADER_BYTES,
  SEALED_SENDER_MAGIC,
  SealedSenderError,
  XWING_PUBLIC_KEY_BYTES,
  encodeSealedSenderPayload,
  mlDsaKeygen,
  mlDsaSign,
  mlDsaVerify,
  packSealedSenderInner,
  packSealedSenderOuter,
  parseSealedSenderInner,
  parseSealedSenderOuter,
  sealedSenderAssertionTranscript,
  sealedSenderBytesToBase64Url,
  sealedSenderReplayTag,
  signSealedSenderAssertion,
  verifySealedSenderAssertion,
  type SealedSenderErrorCode,
  type SealedSenderInnerPayload
} from '@nyx/shared'
import {
  createSealedSenderPayload,
  defaultVerifyTrust,
  openSealedSenderPayload,
  resetSealedSenderReplayStateForTests,
  type CreateSealedSenderInput,
  type SealedSenderCrypto,
  type SealedSenderTrustVerifier
} from '../sealedSender'

const SENDER_USER_ID = '11111111-1111-4111-8111-111111111111'
const CONVERSATION_ID = '22222222-2222-4222-8222-222222222222'
const CONTENT = 'AAECAwQFBgcICQoLDA0ODw'
const BUCKET = 19661250
const NOW_MS = BUCKET * 15 * 60 * 1000
const HANDLE = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const OTHER_HANDLE = Uint8Array.from({ length: 32 }, (_, index) => 0xff - index)
const DEVICE_KEY = new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(0x11)
const SIGNING_KEYS = mlDsaKeygen(new Uint8Array(32).fill(0x42))
const OTHER_SIGNING_KEYS = mlDsaKeygen(new Uint8Array(32).fill(0x43))
const trustFixture = vi.hoisted(() => ({
  record: undefined as Record<string, unknown> | undefined,
  observe: vi.fn(async (..._args: unknown[]) => ({ status: 'unchanged' }))
}))
vi.mock('../peerIdentityTrust', () => ({
  observePeerIdentityKey: (...args: unknown[]) => trustFixture.observe(...args),
  getPeerIdentityTrust: async () => trustFixture.record
}))
vi.mock('../ktBundleProof', () => ({ KT_CONFIRMATION_TTL_MS: 60 * 60 * 1000 }))
const RECIPIENT_PQ_PUBLIC_KEY = new Uint8Array(XWING_PUBLIC_KEY_BYTES).fill(0x22)
const RECIPIENT_PQ_PRIVATE_KEY = new Uint8Array(32).fill(0x77)

const FROZEN_FIELDS = {
  kind: 'MESSAGE' as const,
  conversationId: CONVERSATION_ID,
  recipientHandle: HANDLE,
  content: CONTENT,
  bucket: BUCKET
}

const FROZEN_TRANSCRIPT_HEX =
  '4e59582d5353312d53454e4445522d415353455254494f4e2d5631010000002432323232323232322d323232322d343232322d383232322d323232323232323232323232000000200102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f200000001641414543417751464267634943516f4c4441304f447700000000012c01c2'
const FROZEN_HEADER_HEX =
  '4e59533101010102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f2000000000012c01c20000048c'
const FROZEN_REPLAY_TAG = '03cb30bbfbd15d275d164c9c4190ed7fa552542d9c4ccdfbd90ec2c18ea8e9ec'

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function dummyPqSeal(): Uint8Array {
  const sealed = new Uint8Array(PQ_SEAL_V2_MIN_BYTES)
  new DataView(sealed.buffer).setUint32(0, PQ_SEAL_V2_MAGIC, false)
  return sealed
}

function fakeSeal(message: Uint8Array): Uint8Array {
  const out = new Uint8Array(PQ_SEAL_V2_MIN_BYTES + message.length)
  new DataView(out.buffer).setUint32(0, PQ_SEAL_V2_MAGIC, false)
  out.set(message, PQ_SEAL_V2_MIN_BYTES)
  return out
}

function fakeOpen(sealed: Uint8Array): Uint8Array {
  return sealed.slice(PQ_SEAL_V2_MIN_BYTES)
}

const fakeCrypto: SealedSenderCrypto = {
  sign: async (message, secretKey) => mlDsaSign(message, secretKey),
  verify: async (signature, message, publicKey) => mlDsaVerify(signature, message, publicKey),
  seal: async (message) => fakeSeal(message),
  open: async (sealed) => fakeOpen(sealed)
}

const verifiedTrust: SealedSenderTrustVerifier = async () => ({ verified: true })

const baseCreateInput: CreateSealedSenderInput = {
  kind: 'MESSAGE',
  senderUserId: SENDER_USER_ID,
  senderDeviceKey: DEVICE_KEY,
  senderSigningKeyV2: SIGNING_KEYS.publicKey,
  signingSecretKey: SIGNING_KEYS.secretKey,
  conversationId: CONVERSATION_ID,
  content: CONTENT,
  recipientHandle: HANDLE,
  recipientPqPublicKey: RECIPIENT_PQ_PUBLIC_KEY,
  bucket: BUCKET
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return null
  } catch (error) {
    return error
  }
}

function syncError(fn: () => unknown): unknown {
  try {
    fn()
    return null
  } catch (error) {
    return error
  }
}

function expectCode(error: unknown, code: SealedSenderErrorCode): void {
  expect(error).toBeInstanceOf(SealedSenderError)
  expect((error as SealedSenderError).code).toBe(code)
}

const create = (overrides: Partial<typeof baseCreateInput> = {}) =>
  createSealedSenderPayload(
    { ...baseCreateInput, ...overrides },
    { crypto: fakeCrypto, now: () => NOW_MS }
  )

const open = (
  payload: string,
  overrides: Partial<Parameters<typeof openSealedSenderPayload>[0]> = {},
  trust: SealedSenderTrustVerifier = verifiedTrust
) =>
  openSealedSenderPayload(
    {
      payload,
      recipientHandle: HANDLE,
      recipientPqPrivateKey: RECIPIENT_PQ_PRIVATE_KEY,
      now: NOW_MS,
      trust,
      ...overrides
    },
    { crypto: fakeCrypto, now: () => NOW_MS }
  )

beforeEach(() => {
  resetSealedSenderReplayStateForTests()
})

describe('NYX-SS1 sealed sender vectors', () => {
  it('freezes the assertion transcript, outer header, signature and replay tag', async () => {
    const transcript = sealedSenderAssertionTranscript(FROZEN_FIELDS)
    expect(hex(transcript)).toBe(FROZEN_TRANSCRIPT_HEX)

    const signature = signSealedSenderAssertion(FROZEN_FIELDS, SIGNING_KEYS.secretKey)
    expect(signature.length).toBe(ML_DSA_65_SIGNATURE_BYTES)
    expect(verifySealedSenderAssertion(FROZEN_FIELDS, signature, SIGNING_KEYS.publicKey)).toBe(true)

    const envelope = {
      version: 1 as const,
      kind: 'MESSAGE' as const,
      recipientHandle: HANDLE,
      bucket: BUCKET,
      sealed: dummyPqSeal()
    }
    const outer = packSealedSenderOuter(envelope)
    expect(outer.length).toBe(SEALED_SENDER_HEADER_BYTES + PQ_SEAL_V2_MIN_BYTES)
    expect(hex(outer.slice(0, SEALED_SENDER_HEADER_BYTES))).toBe(FROZEN_HEADER_HEX)
    expect(outer[0]).toBe(0x4e)
    expect(new TextDecoder().decode(outer.slice(0, 4))).toBe('NYS1')
    expect(sealedSenderReplayTag(envelope)).toBe(FROZEN_REPLAY_TAG)

    const parsed = parseSealedSenderOuter(outer)
    expect(parsed.version).toBe(1)
    expect(parsed.kind).toBe('MESSAGE')
    expect(parsed.recipientHandle).toEqual(HANDLE)
    expect(parsed.bucket).toBe(BUCKET)
    expect(parsed.sealed).toEqual(envelope.sealed)
  })

  it('round-trips the inner canonical JSON and rejects malformed fields', () => {
    const signature = signSealedSenderAssertion(FROZEN_FIELDS, SIGNING_KEYS.secretKey)
    const inner: SealedSenderInnerPayload = {
      version: 1,
      senderUserId: SENDER_USER_ID,
      senderDeviceKey: DEVICE_KEY,
      senderSigningKeyV2: SIGNING_KEYS.publicKey,
      conversationId: CONVERSATION_ID,
      content: CONTENT,
      signature
    }
    const packed = packSealedSenderInner(inner)
    const parsed = parseSealedSenderInner(packed)
    expect(parsed.senderUserId).toBe(SENDER_USER_ID)
    expect(parsed.senderDeviceKey).toEqual(DEVICE_KEY)
    expect(parsed.senderSigningKeyV2).toEqual(SIGNING_KEYS.publicKey)
    expect(parsed.conversationId).toBe(CONVERSATION_ID)
    expect(parsed.content).toBe(CONTENT)
    expect(parsed.signature).toEqual(signature)

    expectCode(
      syncError(() => parseSealedSenderInner(new TextEncoder().encode('{'))),
      'SEALED_SENDER_MALFORMED'
    )
    expectCode(
      syncError(() =>
        parseSealedSenderInner(
          new TextEncoder().encode(
            JSON.stringify({
              v: 1,
              senderUserId: SENDER_USER_ID,
              senderDeviceKey: 'AAAA',
              senderSigningKeyV2: 'AAAA',
              conversationId: CONVERSATION_ID,
              content: CONTENT,
              sig: 'AAAA',
              extra: true
            })
          )
        )
      ),
      'SEALED_SENDER_MALFORMED'
    )
    expectCode(
      syncError(() => parseSealedSenderInner(new Uint8Array(128 * 1024 + 1))),
      'SEALED_SENDER_OVERSIZED'
    )
    expectCode(
      syncError(() =>
        packSealedSenderInner({
          ...inner,
          senderDeviceKey: new Uint8Array(8)
        })
      ),
      'SEALED_SENDER_MALFORMED'
    )
  })

  it('rejects bad outer magic, version, bounds, trailing bytes and control size', () => {
    const envelope = {
      version: 1 as const,
      kind: 'MESSAGE' as const,
      recipientHandle: HANDLE,
      bucket: BUCKET,
      sealed: dummyPqSeal()
    }
    const outer = packSealedSenderOuter(envelope)

    expectCode(
      syncError(() => parseSealedSenderOuter(new Uint8Array(SEALED_SENDER_HEADER_BYTES))),
      'SEALED_SENDER_MALFORMED'
    )
    const badMagic = outer.slice()
    badMagic[0] = 0
    expectCode(
      syncError(() => parseSealedSenderOuter(badMagic)),
      'SEALED_SENDER_MALFORMED'
    )
    const unsupported = outer.slice()
    unsupported[4] = 2
    expectCode(
      syncError(() => parseSealedSenderOuter(unsupported)),
      'SEALED_SENDER_UNSUPPORTED_VERSION'
    )
    const unknownKind = outer.slice()
    unknownKind[5] = 99
    expectCode(
      syncError(() => parseSealedSenderOuter(unknownKind)),
      'SEALED_SENDER_MALFORMED'
    )
    const trailing = new Uint8Array(outer.length + 1)
    trailing.set(outer)
    expectCode(
      syncError(() => parseSealedSenderOuter(trailing)),
      'SEALED_SENDER_MALFORMED'
    )
    expectCode(
      syncError(() => parseSealedSenderOuter(new Uint8Array(128 * 1024 + 1))),
      'SEALED_SENDER_OVERSIZED'
    )

    const badSealed = dummyPqSeal()
    badSealed[0] = 0
    expectCode(
      syncError(() => packSealedSenderOuter({ ...envelope, sealed: badSealed })),
      'SEALED_SENDER_MALFORMED'
    )
    expectCode(
      syncError(() =>
        packSealedSenderOuter({
          ...envelope,
          kind: 'KEY_ENVELOPE',
          sealed: fakeSeal(new Uint8Array(32 * 1024))
        })
      ),
      'SEALED_SENDER_OVERSIZED'
    )
  })
})

describe('sealed sender client', () => {
  it('creates and opens a valid envelope, then rejects replay', async () => {
    const created = await create()
    expect(created.envelope.recipientHandle).toEqual(HANDLE)
    expect(created.envelope.bucket).toBe(BUCKET)
    expect(created.inner.senderUserId).toBe(SENDER_USER_ID)

    const opened = await open(created.payload)
    expect(opened.senderVerified).toBe(true)
    expect(opened.code).toBeUndefined()
    expect(opened.inner.content).toBe(CONTENT)
    expect(opened.inner.conversationId).toBe(CONVERSATION_ID)

    expectCode(await capture(open(created.payload)), 'SEALED_SENDER_REPLAY')
  })

  it('rejects a wrong recipient, future bucket, tampered kind and invalid signature', async () => {
    const created = await create()
    expectCode(
      await capture(open(created.payload, { recipientHandle: OTHER_HANDLE })),
      'SEALED_SENDER_WRONG_RECIPIENT'
    )

    // Mailbox items live 7 days, so an old bucket stays openable (the server checks bucket on post).
    const stale = await create({ bucket: BUCKET - 3 })
    const openedStale = await open(stale.payload)
    expect(openedStale.senderVerified).toBe(true)

    const older = await create({ bucket: BUCKET - 2 * 24 * 4 })
    const openedOlder = await open(older.payload)
    expect(openedOlder.senderVerified).toBe(true)

    const future = await create({ bucket: BUCKET + 1 })
    expectCode(await capture(open(future.payload)), 'SEALED_SENDER_BAD_BUCKET')

    const tamperedKind = encodeSealedSenderPayload({
      ...created.envelope,
      kind: 'KEY_ENVELOPE'
    })
    expectCode(await capture(open(tamperedKind)), 'SEALED_SENDER_SIGNATURE_INVALID')

    const wrongKey = await create({
      senderSigningKeyV2: SIGNING_KEYS.publicKey,
      signingSecretKey: OTHER_SIGNING_KEYS.secretKey
    })
    expectCode(await capture(open(wrongKey.payload)), 'SEALED_SENDER_SIGNATURE_INVALID')
  })

  it('round-trips a control envelope with an optional group envelope', async () => {
    const groupEnvelope = sealedSenderBytesToBase64Url(new Uint8Array([1, 2, 3, 4]))
    const created = await create({ kind: 'KEY_ENVELOPE', groupEnvelope })
    const opened = await open(created.payload)
    expect(opened.senderVerified).toBe(true)
    expect(opened.envelope.kind).toBe('KEY_ENVELOPE')
    expect(opened.inner.groupEnvelope).toBe(groupEnvelope)
  })

  it('rejects an oversized base64url payload before decoding', async () => {
    const created = await create()
    const huge = 'A'.repeat(300_000)
    expectCode(await capture(open(huge)), 'SEALED_SENDER_OVERSIZED')
    expect(created.payload.length).toBeLessThan(300_000)
  })

  it('rejects a sealed sender with the pinned device key but a different signing key', async () => {
    trustFixture.record = {
      trustedKey: sealedSenderBytesToBase64Url(DEVICE_KEY),
      signingKeyV2: sealedSenderBytesToBase64Url(SIGNING_KEYS.publicKey),
      firstSeenAt: Date.now() - 1_000,
      ktVerifiedAt: Date.now() - 1_000
    }
    const result = await defaultVerifyTrust({
      senderUserId: SENDER_USER_ID,
      senderDeviceKey: sealedSenderBytesToBase64Url(DEVICE_KEY),
      senderSigningKeyV2: sealedSenderBytesToBase64Url(OTHER_SIGNING_KEYS.publicKey)
    })
    expect(result).toMatchObject({ verified: false, reason: 'signing_key_mismatch' })

    const matching = await defaultVerifyTrust({
      senderUserId: SENDER_USER_ID,
      senderDeviceKey: sealedSenderBytesToBase64Url(DEVICE_KEY),
      senderSigningKeyV2: sealedSenderBytesToBase64Url(SIGNING_KEYS.publicKey)
    })
    expect(matching).toEqual({ verified: true })
  })

  it('returns unverified without throwing when the sender has no confirmed KT pin', async () => {
    const created = await create()
    const opened = await open(created.payload, {}, async () => ({
      verified: false,
      code: 'SEALED_SENDER_UNVERIFIED',
      reason: 'kt_not_confirmed'
    }))
    expect(opened.senderVerified).toBe(false)
    expect(opened.code).toBe('SEALED_SENDER_UNVERIFIED')
    expect(opened.trustReason).toBe('kt_not_confirmed')
    expect(opened.inner.content).toBe(CONTENT)
  })

  it('does not remember a replay tag while sender trust is unverified', async () => {
    const created = await create()
    const unverified = await open(created.payload, {}, async () => ({
      verified: false,
      code: 'SEALED_SENDER_UNVERIFIED',
      reason: 'kt_not_confirmed'
    }))
    expect(unverified.senderVerified).toBe(false)
    const retryUnverified = await open(created.payload, {}, async () => ({
      verified: false,
      code: 'SEALED_SENDER_UNVERIFIED',
      reason: 'kt_not_confirmed'
    }))
    expect(retryUnverified.code).toBe('SEALED_SENDER_UNVERIFIED')
    const verified = await open(created.payload)
    expect(verified.senderVerified).toBe(true)
    expectCode(await capture(open(created.payload)), 'SEALED_SENDER_REPLAY')
  })

  it('fails closed when the PQ seal cannot be opened', async () => {
    const created = await create()
    const brokenCrypto: SealedSenderCrypto = {
      ...fakeCrypto,
      open: async () => {
        throw new Error('bad ciphertext')
      }
    }
    const error = await capture(
      openSealedSenderPayload(
        {
          payload: created.payload,
          recipientHandle: HANDLE,
          recipientPqPrivateKey: RECIPIENT_PQ_PRIVATE_KEY,
          now: NOW_MS,
          trust: verifiedTrust
        },
        { crypto: brokenCrypto, now: () => NOW_MS }
      )
    )
    expectCode(error, 'SEALED_SENDER_MALFORMED')
    expect(SEALED_SENDER_MAGIC).toBe(0x4e595331)
  })
})
