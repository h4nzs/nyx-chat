// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  ML_DSA_65_SIGNATURE_BYTES,
  SealedSenderError,
  decodeSealedSenderHandle,
  decodeSealedSenderPayloadBytes,
  encodeSealedSenderPayload,
  packSealedSenderInner,
  packSealedSenderOuter,
  parseSealedSenderInner,
  parseSealedSenderOuter,
  sealedSenderAssertionTranscript,
  sealedSenderBucket,
  sealedSenderBytesToBase64Url,
  sealedSenderReplayTag,
  type SealedSenderEnvelope,
  type SealedSenderInnerPayload,
  type SealedSenderKind
} from '@nyx/shared'

export interface SealedSenderCrypto {
  sign(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean>
  seal(message: Uint8Array, publicKey: Uint8Array): Promise<Uint8Array>
  open(sealed: Uint8Array, privateKey: Uint8Array): Promise<Uint8Array>
}

export interface SealedSenderTrustInput {
  senderUserId: string
  senderDeviceKey: string
  senderSigningKeyV2: string
  senderUsernameHash?: string
}

export interface SealedSenderTrustResult {
  verified: boolean
  code?: 'SEALED_SENDER_UNVERIFIED'
  reason?: string
}

export type SealedSenderTrustVerifier = (
  input: SealedSenderTrustInput
) => Promise<SealedSenderTrustResult>

export interface SealedSenderClientDeps {
  crypto?: SealedSenderCrypto
  verifyTrust?: SealedSenderTrustVerifier
  now?: () => number
}

export interface CreateSealedSenderInput {
  kind: SealedSenderKind
  senderUserId: string
  senderDeviceKey: Uint8Array
  senderSigningKeyV2: Uint8Array
  senderUsernameHash?: string
  signingSecretKey: Uint8Array
  conversationId: string
  content: string
  groupEnvelope?: string
  recipientHandle: Uint8Array | string
  recipientPqPublicKey: Uint8Array
  bucket?: number
  now?: number
}

export interface CreatedSealedSenderPayload {
  payload: string
  outer: Uint8Array
  envelope: SealedSenderEnvelope
  inner: SealedSenderInnerPayload
}

export interface OpenSealedSenderInput {
  payload: string | Uint8Array
  recipientHandle: Uint8Array | string
  recipientPqPrivateKey: Uint8Array
  now?: number
  trust?: SealedSenderTrustVerifier
}

export interface OpenedSealedSenderPayload {
  envelope: SealedSenderEnvelope
  inner: SealedSenderInnerPayload
  senderVerified: boolean
  code?: 'SEALED_SENDER_UNVERIFIED'
  trustReason?: string
}

const REPLAY_MAX = 2000
const replayTags = new Set<string>()

export function resetSealedSenderReplayStateForTests(): void {
  replayTags.clear()
}

function rememberReplayTag(tag: string): void {
  if (replayTags.size >= REPLAY_MAX) {
    const oldest = replayTags.values().next().value
    if (oldest !== undefined) replayTags.delete(oldest)
  }
  replayTags.add(tag)
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= (a[index] ?? 0) ^ (b[index] ?? 0)
  return diff === 0
}

async function loadDefaultCrypto(): Promise<SealedSenderCrypto> {
  const { workerMlDsaSign, workerMlDsaVerify, worker_pq_box_seal_v2, worker_pq_box_seal_v2_open } =
    await import('./crypto-worker-proxy')
  return {
    sign: (message, secretKey) => workerMlDsaSign(message, secretKey),
    verify: (signature, message, publicKey) => workerMlDsaVerify(signature, message, publicKey),
    seal: (message, publicKey) => worker_pq_box_seal_v2(message, publicKey),
    open: (sealed, privateKey) => worker_pq_box_seal_v2_open(sealed, privateKey)
  }
}

function unverified(reason: string): SealedSenderTrustResult {
  return { verified: false, code: 'SEALED_SENDER_UNVERIFIED', reason }
}

// Trust is fail-closed: a valid signature is not enough if the sender key is
// new, pending, mismatched, or its KT confirmation is missing/stale.
export async function defaultVerifyTrust(
  input: SealedSenderTrustInput
): Promise<SealedSenderTrustResult> {
  try {
    const [{ observePeerIdentityKey, getPeerIdentityTrust }, { KT_CONFIRMATION_TTL_MS }] =
      await Promise.all([import('./peerIdentityTrust'), import('./ktBundleProof')])
    await observePeerIdentityKey(input.senderUserId, input.senderDeviceKey, {
      signingKeyV2: input.senderSigningKeyV2,
      ...(input.senderUsernameHash ? { usernameHash: input.senderUsernameHash } : {})
    })
    const record = await getPeerIdentityTrust(input.senderUserId)
    if (!record) return unverified('no_identity_pin')
    if (record.ktMismatch) return unverified('kt_mismatch')
    if (record.trustedKey !== input.senderDeviceKey) return unverified('identity_key_mismatch')
    if (!record.signingKeyV2 || record.signingKeyV2 !== input.senderSigningKeyV2) {
      return unverified('signing_key_mismatch')
    }
    if (record.pendingKey && record.pendingKey !== record.trustedKey) {
      return unverified('pending_identity_change')
    }
    if (
      typeof record.ktVerifiedAt !== 'number' ||
      Date.now() - record.ktVerifiedAt >= KT_CONFIRMATION_TTL_MS
    ) {
      return unverified('kt_not_confirmed')
    }
    return { verified: true }
  } catch (error) {
    return unverified(error instanceof Error ? error.message : 'trust_check_failed')
  }
}

export async function createSealedSenderPayload(
  input: CreateSealedSenderInput,
  deps: SealedSenderClientDeps = {}
): Promise<CreatedSealedSenderPayload> {
  const crypto = deps.crypto ?? (await loadDefaultCrypto())
  const recipientHandle = decodeSealedSenderHandle(input.recipientHandle)
  const bucket = input.bucket ?? sealedSenderBucket(deps.now?.() ?? input.now ?? Date.now())
  const transcript = sealedSenderAssertionTranscript({
    kind: input.kind,
    conversationId: input.conversationId,
    recipientHandle,
    content: input.content,
    bucket
  })
  const signature = await crypto.sign(transcript, input.signingSecretKey)
  if (!(signature instanceof Uint8Array) || signature.length !== ML_DSA_65_SIGNATURE_BYTES) {
    throw new SealedSenderError(
      'SEALED_SENDER_SIGNATURE_INVALID',
      'signer returned an invalid ML-DSA-65 signature length'
    )
  }
  const inner: SealedSenderInnerPayload = {
    version: 1,
    senderUserId: input.senderUserId,
    senderDeviceKey: input.senderDeviceKey,
    senderSigningKeyV2: input.senderSigningKeyV2,
    ...(input.senderUsernameHash ? { senderUsernameHash: input.senderUsernameHash } : {}),
    conversationId: input.conversationId,
    content: input.content,
    ...(input.groupEnvelope ? { groupEnvelope: input.groupEnvelope } : {}),
    signature
  }
  const sealed = await crypto.seal(packSealedSenderInner(inner), input.recipientPqPublicKey)
  const envelope: SealedSenderEnvelope = {
    version: 1,
    kind: input.kind,
    recipientHandle,
    bucket,
    sealed
  }
  const outer = packSealedSenderOuter(envelope)
  return {
    payload: encodeSealedSenderPayload(envelope),
    outer,
    envelope,
    inner
  }
}

export async function openSealedSenderPayload(
  input: OpenSealedSenderInput,
  deps: SealedSenderClientDeps = {}
): Promise<OpenedSealedSenderPayload> {
  const crypto = deps.crypto ?? (await loadDefaultCrypto())
  const payloadBytes = decodeSealedSenderPayloadBytes(input.payload)
  const envelope = parseSealedSenderOuter(payloadBytes)
  const localHandle = decodeSealedSenderHandle(input.recipientHandle)
  if (!equalBytes(localHandle, envelope.recipientHandle)) {
    throw new SealedSenderError(
      'SEALED_SENDER_WRONG_RECIPIENT',
      'envelope handle does not match the local recipient handle'
    )
  }
  // The server rejects non-current buckets on post; mailbox items stay readable for 7 days,
  // so only a future bucket is invalid here.
  const nowMs = deps.now?.() ?? input.now ?? Date.now()
  if (envelope.bucket > sealedSenderBucket(nowMs)) {
    throw new SealedSenderError('SEALED_SENDER_BAD_BUCKET', 'bucket is in the future')
  }
  const replayTag = sealedSenderReplayTag(envelope)
  if (replayTags.has(replayTag)) {
    throw new SealedSenderError('SEALED_SENDER_REPLAY', 'sealed envelope was already processed')
  }

  let innerBytes: Uint8Array
  try {
    innerBytes = await crypto.open(envelope.sealed, input.recipientPqPrivateKey)
  } catch {
    throw new SealedSenderError(
      'SEALED_SENDER_MALFORMED',
      'pq_box_seal_v2 envelope cannot be opened'
    )
  }
  const inner = parseSealedSenderInner(innerBytes)

  let valid = false
  try {
    valid = await crypto.verify(
      inner.signature,
      sealedSenderAssertionTranscript({
        kind: envelope.kind,
        conversationId: inner.conversationId,
        recipientHandle: envelope.recipientHandle,
        content: inner.content,
        bucket: envelope.bucket
      }),
      inner.senderSigningKeyV2
    )
  } catch {
    valid = false
  }
  if (!valid) {
    throw new SealedSenderError(
      'SEALED_SENDER_SIGNATURE_INVALID',
      'sender assertion signature is invalid'
    )
  }

  const trust = input.trust ?? deps.verifyTrust ?? defaultVerifyTrust
  let trustResult: SealedSenderTrustResult
  try {
    trustResult = await trust({
      senderUserId: inner.senderUserId,
      senderDeviceKey: sealedSenderBytesToBase64Url(inner.senderDeviceKey),
      senderSigningKeyV2: sealedSenderBytesToBase64Url(inner.senderSigningKeyV2),
      ...(inner.senderUsernameHash ? { senderUsernameHash: inner.senderUsernameHash } : {})
    })
  } catch (error) {
    trustResult = unverified(error instanceof Error ? error.message : 'trust_check_failed')
  }
  if (!trustResult.verified) {
    // Unverified items stay replayable so the mailbox poller can retry them once KT confirms.
    return {
      envelope,
      inner,
      senderVerified: false,
      code: 'SEALED_SENDER_UNVERIFIED',
      trustReason: trustResult.reason
    }
  }
  rememberReplayTag(replayTag)
  return { envelope, inner, senderVerified: true }
}
