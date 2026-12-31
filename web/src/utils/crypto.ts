// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { DoubleRatchetState, ConversationId, UserId, GroupMemberEntry } from '@nyx/shared'
import {
  getParticipantUserId,
  parseGroupEnvelope,
  packGroupEnvelope,
  packGroupEnvelopeUnsigned,
  groupEnvelopeSigningDigest,
  verifyGroupEnvelopeSignature,
  deriveGroupSenderKeyId,
  constantTimeEqual,
  FILE_CRYPTO_ABYTES,
  FILE_CRYPTO_CHUNK_BYTES,
  FILE_CRYPTO_HEADER_BYTES,
  FILE_CRYPTO_SIZE_HEADER_BYTES,
  LIMITS,
  paddedPlaintextSize,
  type GroupEnvelope
} from '@nyx/shared'
import { buildRotatedGroupMetadata, type RotationSourceMetadata } from '@lib/groupMetadataRotation'
import { groupPlaintextSenderMismatch } from '@lib/groupSenderIdentity'
import {
  generatePseudonymMap,
  getPseudonymMap,
  ensureMyPseudonym,
  resolveSenderIdentityForGroup,
  requireGroupSenderIdentity,
  resolvePseudonymToUserId,
  getDeliveryTokenMap,
  getMyAdminToken
} from '@lib/groupPseudonyms'
export {
  generateGroupPseudonym,
  generatePseudonymMap,
  getPseudonymMap,
  getMyPseudonym,
  ensureMyPseudonym,
  resolveSenderIdentityForGroup,
  resolvePseudonymToUserId,
  generateDeliveryToken,
  generateDeliveryTokenMap,
  getDeliveryTokenMap,
  getMyDeliveryToken,
  collectMyDeliveryTokens
} from '@lib/groupPseudonyms'
import { isSameEraDistribution, isArchivedEraReplay } from '@lib/groupEra'
import { resolvePqV2Enabled } from '@lib/pqCapability'
import {
  attachClientProtocolFields,
  getHandshakePayload,
  trimPaddedPlaintext,
  type DrProtocolStateView
} from '@lib/drProtocol'
import {
  buildSpqrHeader,
  decodeSpqrFrames,
  parseSpqrHeader,
  type SpqrDrHeader
} from '@lib/spqrWire'
import {
  deleteSpqrState,
  flushSpqrState,
  loadArchivedSpqrStates,
  loadSpqrState,
  rotateSpqrStateForNewSession,
  saveSpqrState
} from '@lib/spqrState'
import {
  extractTreeHeadField,
  getLocalAnchor,
  recordPeerTreeHead,
  treeHeadField
} from '@lib/ktGossip'
import { authFetch } from '@lib/api'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import {
  addSessionKey,
  getSessionKey as getKeyFromDb,
  getLatestSessionKey,
  storeGroupKey,
  getGroupKey,
  storeOneTimePreKey,
  deleteOneTimePreKey,
  getLastOtpkId,
  storeRatchetSession,
  getRatchetSession,
  storeMessageKey,
  getMessageKey,
  getGroupSenderState,
  saveGroupSenderState,
  getGroupReceiverState,
  findGroupReceiverState,
  listGroupReceiverStates,
  saveGroupReceiverState,
  deleteGroupSenderState,
  deleteConversationKeychain as deleteConversationKeychainAtRest,
  deleteRatchetSession,
  deleteSessionKeys
} from '@lib/keychainDb'

export { deleteRatchetSession, deleteSessionKeys }

export async function deleteConversationKeychain(conversationId: string): Promise<void> {
  await deleteSpqrState(conversationId).catch((error) => {
    logger.warn('[SPQR] Failed to delete braid state when deleting the keychain:', error)
  })
  await deleteConversationKeychainAtRest(conversationId)
}

import {
  emitSessionKeyFulfillment,
  emitSessionKeyRequest,
  emitGroupKeyRequest
} from '@lib/transportClient'
import type { Participant } from '@store/conversation'
import type { OpfsBlobWriter } from '@lib/opfsStorage'
import { AUTO_DECRYPT_MAX_BYTES } from '@lib/fileMetadata'
import { openSealedForDevice, sealForDevice } from '@lib/pqBoxSeal'

import { createLogger } from '../lib/logger'

const logger = createLogger('utils/crypto')
export { openSealedForDevice, sealForDevice }

export async function encryptGroupMetadata(
  metadata: {
    title?: string
    description?: string
    avatarUrl?: string
    avatarKey?: string
    avatarType?: string
    participants?: string[]
    authSecret?: string
    v?: 2 | 3
    generation?: number
    pseudonymMap?: Record<string, string>
    deliveryTokenMap?: Record<string, string>
    members?: GroupMemberEntry[]
    permissions?: import('@nyx/shared').GroupPermissions
  },
  conversationId: string,
  opts?: { pseudonym?: string; forcePairwiseUserIds?: ReadonlySet<string> }
): Promise<string> {
  if ((metadata.v === 2 || metadata.v === 3) && !metadata.pseudonymMap) {
    const prev = getPseudonymMap(conversationId)
    const nextGeneration = ((metadata.generation ?? 0) || 0) + 1
    metadata = {
      ...metadata,
      generation: nextGeneration,
      pseudonymMap: await generatePseudonymMap(metadata.participants ?? [])
    }
    void prev
  }
  if ((metadata.v === 2 || metadata.v === 3) && !metadata.deliveryTokenMap) {
    const prevTokens = getDeliveryTokenMap(conversationId)
    if (prevTokens) metadata = { ...metadata, deliveryTokenMap: prevTokens }
  }
  if (metadata.v === 3 && Array.isArray(metadata.members) && metadata.members.length > 0) {
    const { mergeMyProfileKeyIntoRoster } = await import('@lib/groupProfileKeys')
    await mergeMyProfileKeyIntoRoster(metadata.members).catch(() => {})
  }
  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (conversation) {
    await ensureGroupSession(conversationId, conversation.participants, false, opts)
  }

  const payload = JSON.stringify(metadata)
  const myId = useAuthStore.getState().user?.id
  if (!myId) throw new Error('Cannot encrypt metadata: User not authenticated')

  const sodium = await getSodiumLib()
  const myDeviceKey = await getMyPqIdentityKeyB64()

  const senderState = await getGroupSenderState(conversationId)
  const metaKey = senderState?.metadataKey
  if (senderState?.chainId && metaKey) {
    const { workerXChaChaSeal } = await import('@lib/crypto-worker-proxy')
    const ct = await workerXChaChaSeal(metaKey, payload)
    const ctBytes = sodium.from_base64(ct, sodium.base64_variants.URLSAFE_NO_PADDING)
    const signingV2 = await useAuthStore.getState().getSigningV2KeyPair()
    if (!signingV2) {
      throw new Error('Group metadata requires signingKeyV2 (PQ-only)')
    }
    const { mlDsaSign, PQ_V2_DOMAINS } = await import('@nyx/shared')
    const signature = sodium.to_base64(
      mlDsaSign(ctBytes, new Uint8Array(signingV2.secretKey), PQ_V2_DOMAINS.GROUP),
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
    const sigV = 2
    return JSON.stringify({
      v: 2,
      kind: 'group_metadata',
      sigV,
      chainId: senderState.chainId,
      ct,
      signature,
      senderDeviceKey: myDeviceKey,
      senderKeyId: sodium.to_base64(
        deriveGroupSenderKeyId(signingV2.publicKey),
        sodium.base64_variants.URLSAFE_NO_PADDING
      )
    })
  }

  throw new Error(
    'Cannot encrypt group metadata: sender state lacks chainId/metadataKey (group v2/v3 required)'
  )
}

export async function decryptGroupMetadata(
  encryptedMetadataStr: string,
  conversationId: string
): Promise<{
  title?: string
  description?: string
  avatarUrl?: string
  avatarKey?: string
  avatarType?: string
  participants?: string[]
} | null> {
  try {
    const wrapper = JSON.parse(encryptedMetadataStr)

    if (
      wrapper?.v === 2 &&
      wrapper?.kind === 'group_metadata' &&
      wrapper?.sigV === 2 &&
      typeof wrapper?.senderKeyId === 'string'
    ) {
      const { workerXChaChaOpen } = await import('@lib/crypto-worker-proxy')
      const { findGroupReceiverState, listGroupReceiverStates } = await import('@lib/keychainDb')
      const sodium = await getSodiumLib()
      const ctBytes = sodium.from_base64(wrapper.ct, sodium.base64_variants.URLSAFE_NO_PADDING)
      const signatureBytes = sodium.from_base64(
        wrapper.signature,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )

      type MetadataCandidate = {
        id: string
        metadataKey?: string
        signingKeyV2?: string
        senderUserId?: string
      }
      const requestMetadataEra = () => {
        if (typeof wrapper.senderDeviceKey !== 'string' || typeof wrapper.chainId !== 'string')
          return
        const ref = `${conversationId}_meta_${wrapper.chainId}`
        if (unknownEraKeyRequested.has(ref)) return
        unknownEraKeyRequested.add(ref)
        requestGroupKeyWithTimeout(conversationId, 0, undefined, wrapper.senderDeviceKey)
      }
      const candidates: MetadataCandidate[] = []
      const addCandidate = (s: MetadataCandidate | null | undefined) => {
        if (!s || !s.metadataKey || !s.senderUserId) return
        if (candidates.some((c) => c.id === s.id)) return
        candidates.push(s)
      }
      addCandidate(
        await findGroupReceiverState(
          conversationId,
          { chainId: wrapper.chainId },
          undefined,
          wrapper.senderDeviceKey
        )
      )
      const allStates = await listGroupReceiverStates(conversationId)
      for (const s of allStates) {
        if (typeof wrapper.senderDeviceKey === 'string' && !s.id.includes(wrapper.senderDeviceKey))
          continue
        addCandidate(s)
      }
      if (candidates.length === 0) {
        logger.warn(
          'Group metadata v2: era metadataKey is not available yet (waiting for distribution)',
          wrapper.chainId
        )
        requestMetadataEra()
        return null
      }

      let resolvedKeys: { signingKeyV2?: string } | undefined
      const resolveOnce = async () => {
        if (!resolvedKeys && typeof wrapper.senderDeviceKey === 'string') {
          resolvedKeys = await resolveDeviceSigningKeys(conversationId, wrapper.senderDeviceKey)
        }
        return resolvedKeys ?? {}
      }

      for (const record of candidates) {
        let signingKeyV2ForSender = record.signingKeyV2
        if (!signingKeyV2ForSender) {
          signingKeyV2ForSender = (await resolveOnce()).signingKeyV2
        }
        if (!signingKeyV2ForSender) continue
        const { mlDsaVerify, PQ_V2_DOMAINS } = await import('@nyx/shared')
        const derived = deriveGroupSenderKeyId(
          sodium.from_base64(signingKeyV2ForSender, sodium.base64_variants.URLSAFE_NO_PADDING)
        )
        const claimed = sodium.from_base64(
          wrapper.senderKeyId,
          sodium.base64_variants.URLSAFE_NO_PADDING
        )
        if (!constantTimeEqual(derived, claimed)) continue
        if (
          !mlDsaVerify(
            signatureBytes,
            ctBytes,
            sodium.from_base64(signingKeyV2ForSender, sodium.base64_variants.URLSAFE_NO_PADDING),
            PQ_V2_DOMAINS.GROUP
          )
        ) {
          continue
        }

        try {
          const plaintext = await workerXChaChaOpen(record.metadataKey!, wrapper.ct)
          const parsed = JSON.parse(plaintext)
          await auditGroupReceiverStates(conversationId, parsed)
          // Non-enumerable so the signer never leaks into persisted metadata JSON.
          if (typeof record.senderUserId === 'string' && record.senderUserId.length > 0) {
            Object.defineProperty(parsed, '__signerUserId', {
              value: record.senderUserId,
              enumerable: false
            })
          }
          return parsed
        } catch {
          continue
        }
      }

      logger.warn('Group metadata v2: no matching era state (metadata rejected)', wrapper.chainId)
      requestMetadataEra()
      return null
    }

    logger.warn('Group metadata: format not supported (not v2 group_metadata)')
    return null
  } catch (e) {
    logger.error('Failed to decrypt group metadata', e)
    return null
  }
}

interface SpqrEncryptResult {
  state: DoubleRatchetState
  header: SpqrDrHeader
  ciphertext: Uint8Array
  mk: Uint8Array
}

async function encryptSpqrMessage(input: {
  conversationId: string
  state: DoubleRatchetState
  sealedPayload: string
}): Promise<SpqrEncryptResult> {
  const authKeyB64 = input.state.spqrAuthKey
  const direction = input.state.spqrDirection
  if (!authKeyB64 || !direction) {
    throw new Error('SPQR: this session has no braid root (old X3DH state)')
  }

  const sodium = await getSodiumLib()
  const { worker_spqr_ratchet_init, worker_spqr_ratchet_encrypt } = await getWorkerProxy()

  let spqrState = (await loadSpqrState(input.conversationId))?.state
  if (!spqrState) {
    const init = await worker_spqr_ratchet_init({
      authKey: sodium.from_base64(authKeyB64, sodium.base64_variants.URLSAFE_NO_PADDING),
      direction
    })
    spqrState = init.state
  }

  const result = await worker_spqr_ratchet_encrypt({
    serializedState: spqrState,
    plaintext: input.sealedPayload
  })

  const header = buildSpqrHeader({ frames: result.frames })
  await saveSpqrState({
    sessionId: input.conversationId,
    state: result.state,
    advanced: true
  })

  return { state: input.state, header, ciphertext: result.ciphertext, mk: result.mk }
}

async function decryptSpqrMessage(input: {
  conversationId: string
  messageId?: string
  header: SpqrDrHeader
  actualCipher: string
}): Promise<DecryptResult> {
  const sodium = await getSodiumLib()

  const state = await retrieveRatchetStateSecurely(input.conversationId)
  if (!state) return { status: 'pending', reason: 'waiting_for_ratchet_state' }
  if (!state.spqrAuthKey || !state.spqrDirection) {
    return { status: 'error', error: new Error('spqr: this session has no braid root') }
  }

  const { worker_spqr_ratchet_init, worker_spqr_ratchet_decrypt } = await getWorkerProxy()

  let spqrState = (await loadSpqrState(input.conversationId))?.state
  if (!spqrState) {
    const init = await worker_spqr_ratchet_init({
      authKey: sodium.from_base64(state.spqrAuthKey, sodium.base64_variants.URLSAFE_NO_PADDING),
      direction: state.spqrDirection
    })
    spqrState = init.state
  }

  const frames = decodeSpqrFrames(input.header)
  const combined = sodium.from_base64(input.actualCipher, sodium.base64_variants.URLSAFE_NO_PADDING)
  const decryptWith = (serializedState: Uint8Array) =>
    worker_spqr_ratchet_decrypt({
      serializedState,
      frames,
      ciphertext: combined
    })

  let result: Awaited<ReturnType<typeof decryptWith>>
  let fromArchivedEra = false
  try {
    result = await decryptWith(spqrState)
  } catch (currentEraError) {
    let archivedError: unknown
    for (const era of await loadArchivedSpqrStates(input.conversationId)) {
      try {
        result = await decryptWith(era.state)
        fromArchivedEra = true
        break
      } catch (error) {
        archivedError = error
      }
    }
    if (!fromArchivedEra) {
      void archivedError
      throw currentEraError
    }
  }
  const decodeResult = result!

  if (!fromArchivedEra) {
    await saveSpqrState({
      sessionId: input.conversationId,
      state: decodeResult.state,
      advanced: true
    })
  }

  if (!decodeResult.plaintext || !decodeResult.mk) {
    return { status: 'pending', reason: 'waiting_for_key' }
  }

  if (input.messageId) {
    await storeMessageKeySecurely(input.messageId, decodeResult.mk)
  }

  const plaintext = sodium.to_string(decodeResult.plaintext)
  const peerTreeHead = extractTreeHeadField(plaintext)
  if (peerTreeHead) void recordPeerTreeHead(input.conversationId, peerTreeHead)
  const persisted = attachClientProtocolFields(state, state, { peerSessionConfirmed: true })
  await storeRatchetStateSecurely(input.conversationId, persisted)

  return { status: 'success', value: plaintext }
}

async function getMasterSeedOrThrow(): Promise<Uint8Array> {
  const masterSeed = await useAuthStore.getState().getMasterSeed()
  if (!masterSeed) {
    throw new Error('Master key locked or unavailable. Please unlock your session.')
  }
  return masterSeed
}

export async function storeRatchetStateSecurely(conversationId: string, state: DoubleRatchetState) {
  const masterSeed = await getMasterSeedOrThrow()
  const { worker_encrypt_session_key } = await getWorkerProxy()
  const stateBytes = new TextEncoder().encode(JSON.stringify(state))
  const encryptedState = await worker_encrypt_session_key(stateBytes, masterSeed)
  await storeRatchetSession(conversationId, encryptedState)
}

export async function retrieveRatchetStateSecurely(
  conversationId: string
): Promise<DoubleRatchetState | null> {
  const encryptedState = await getRatchetSession(conversationId)
  if (!encryptedState) return null

  try {
    const masterSeed = await getMasterSeedOrThrow()
    const { worker_decrypt_session_key } = await getWorkerProxy()
    const stateBytes = await worker_decrypt_session_key(encryptedState, masterSeed)
    return JSON.parse(new TextDecoder().decode(stateBytes))
  } catch (error) {
    logger.error(`Failed to decrypt ratchet state for ${conversationId}:`, error)
    return null
  }
}

export async function storeMessageKeySecurely(messageId: string, mk: Uint8Array) {
  const masterSeed = await getMasterSeedOrThrow()
  const { worker_encrypt_session_key } = await getWorkerProxy()
  const encryptedMk = await worker_encrypt_session_key(mk, masterSeed)
  await storeMessageKey(messageId, encryptedMk)
}

export async function retrieveMessageKeySecurely(messageId: string): Promise<Uint8Array | null> {
  const encryptedMk = await getMessageKey(messageId)
  if (!encryptedMk) return null

  try {
    const masterSeed = await getMasterSeedOrThrow()
    const { worker_decrypt_session_key } = await getWorkerProxy()
    return await worker_decrypt_session_key(encryptedMk, masterSeed)
  } catch (error) {
    logger.error(`Failed to decrypt message key for ${messageId}:`, error)
    return null
  }
}

export async function deleteMessageKeySecurely(messageId: string): Promise<void> {
  const { deleteMessageKey } = await import('@lib/keychainDb')
  await deleteMessageKey(messageId)
}

export interface PreKeyBundle {
  deviceId: string
  pqIdentityKey: string
  signingKeyV2: string
  signedPreKey: {
    pqKey: string
  }
  oneTimePreKey?: {
    keyId: number
    pqKey: string
  }
}

export const fetchPublicKeys = async (
  userIds: string[]
): Promise<Record<string, PreKeyBundle[]>> => {
  try {
    if (!userIds || userIds.length === 0) return {}

    const response = await authFetch<Record<string, PreKeyBundle[]>>(`/api/keys/public-keys`, {
      method: 'POST',
      body: JSON.stringify({ userIds })
    })

    return response || {}
  } catch (error) {
    logger.error(`Failed to bulk fetch public keys:`, error)
    throw error
  }
}

export const fetchPreKeyBundle = async (userId: string): Promise<PreKeyBundle> => {
  try {
    const bundle = await authFetch<PreKeyBundle>(`/api/keys/prekey-bundle/${userId}`)

    if (!bundle || !bundle.pqIdentityKey) {
      throw new Error(`No pre-key bundles found for user ${userId}`)
    }
    return bundle
  } catch (error) {
    logger.error(`Failed to fetch pre-key bundles for ${userId}:`, error)
    throw error
  }
}

export const fetchPreKeyBundles = async (
  userIds: string[]
): Promise<Record<string, PreKeyBundle[]>> => {
  try {
    if (!userIds || userIds.length === 0) return {}

    const response = await authFetch<Record<string, PreKeyBundle[]>>(`/api/keys/prekey-bundles`, {
      method: 'POST',
      body: JSON.stringify({ userIds })
    })

    return response || {}
  } catch (error) {
    logger.error(`Failed to bulk fetch pre-key bundles:`, error)
    throw error
  }
}

let isUploadingPrekeys = false
let lastPrekeyRefill = 0
export const OTPK_LOW_STOCK_THRESHOLD = 3

export async function checkAndRefillOneTimePreKeys(opts?: { force?: boolean }): Promise<void> {
  if (isUploadingPrekeys) return
  const now = Date.now()
  if (!opts?.force && now - lastPrekeyRefill < 60000) return

  isUploadingPrekeys = true

  try {
    const { count } = await authFetch<{ count: number }>('/api/keys/count-otpk')
    const OTPK_THRESHOLD = 50
    const OTPK_BATCH_SIZE = 50

    if (count >= OTPK_THRESHOLD) return

    const masterSeed = await getMasterSeedOrThrow()
    let currentStartId = (await getLastOtpkId()) + 1
    let currentCount = count

    const { worker_generate_otpk_batch } = await import('@lib/crypto-worker-proxy')

    while (currentCount < OTPK_THRESHOLD) {
      const batch = await worker_generate_otpk_batch(OTPK_BATCH_SIZE, currentStartId, masterSeed)

      for (const key of batch) {
        await storeOneTimePreKey(Number(key.keyId), key.encryptedPrivateKey)
      }

      const publicKeys = batch.map((k) => ({ keyId: Number(k.keyId), pqPublicKey: k.pqPublicKey }))
      await authFetch('/api/keys/upload-otpk', {
        method: 'POST',
        body: JSON.stringify({ keys: publicKeys })
      })

      currentCount += batch.length
      currentStartId += batch.length
    }
    lastPrekeyRefill = Date.now()
  } catch (error) {
    logger.error('[Crypto] Failed to refill One-Time Pre-Keys:', error)
  } finally {
    isUploadingPrekeys = false
  }
}
export function scheduleOtpkTopUpCheck(): void {
  void (async () => {
    try {
      const { count } = await authFetch<{ count: number }>('/api/keys/count-otpk')
      if (count < OTPK_LOW_STOCK_THRESHOLD) {
        await checkAndRefillOneTimePreKeys({ force: true })
      }
    } catch {}
  })()
}

export function installOtpkMidSessionRefill(): void {
  if (typeof document === 'undefined') return
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleOtpkTopUpCheck()
    } else {
      void flushSpqrState().catch(() => {})
    }
  })
}

export async function resetOneTimePreKeys(): Promise<void> {
  try {
    await authFetch('/api/keys/otpk', { method: 'DELETE' })
    await checkAndRefillOneTimePreKeys()
  } catch (error) {
    logger.error('[Crypto] Failed to reset OTPKs:', error)
  }
}

export async function storeSessionKeySecurely(
  conversationId: string,
  sessionId: string,
  key: Uint8Array
) {
  const masterSeed = await getMasterSeedOrThrow()
  const { worker_encrypt_session_key } = await getWorkerProxy()
  const encryptedKey = await worker_encrypt_session_key(key, masterSeed)
  await addSessionKey(conversationId, sessionId, encryptedKey)
}

export async function retrieveSessionKeySecurely(
  conversationId: string,
  sessionId: string
): Promise<Uint8Array | null> {
  const encryptedKey = await getKeyFromDb(conversationId, sessionId)
  if (!encryptedKey) return null

  try {
    const masterSeed = await getMasterSeedOrThrow()
    const { worker_decrypt_session_key } = await getWorkerProxy()
    return await worker_decrypt_session_key(encryptedKey, masterSeed)
  } catch (error) {
    logger.error(`Failed to decrypt session key for ${sessionId}:`, error)
    return null
  }
}

export async function storeGroupKeySecurely(conversationId: string, key: Uint8Array) {
  const masterSeed = await getMasterSeedOrThrow()
  const { worker_encrypt_session_key } = await getWorkerProxy()
  const encryptedKey = await worker_encrypt_session_key(key, masterSeed)
  await storeGroupKey(conversationId, encryptedKey)
}

export async function retrieveGroupKeySecurely(conversationId: string): Promise<Uint8Array | null> {
  const encryptedKey = await getGroupKey(conversationId)
  if (!encryptedKey) return null

  try {
    const masterSeed = await getMasterSeedOrThrow()
    const { worker_decrypt_session_key } = await getWorkerProxy()
    return await worker_decrypt_session_key(encryptedKey, masterSeed)
  } catch (error) {
    logger.error(`Failed to decrypt group key for ${conversationId}:`, error)
    return null
  }
}

export async function retrieveLatestSessionKeySecurely(
  conversationId: string
): Promise<{ sessionId: string; key: Uint8Array } | null> {
  const latest = await getLatestSessionKey(conversationId)
  if (!latest) return null

  try {
    const masterSeed = await getMasterSeedOrThrow()
    const { worker_decrypt_session_key } = await getWorkerProxy()
    const key = await worker_decrypt_session_key(latest.key, masterSeed)
    return { sessionId: latest.sessionId, key }
  } catch (error) {
    logger.error(`Failed to decrypt latest session key for ${conversationId}:`, error)
    return null
  }
}

export type DecryptResult =
  | { status: 'success'; value: string }
  | { status: 'pending'; reason: string }
  | { status: 'error'; error: Error }

const pendingGroupKeyRequests = new Map<string, { attempt: number; timerId: number }>()
const unknownEraKeyRequested = new Set<string>()
const MAX_KEY_REQUEST_RETRIES = 2
const KEY_REQUEST_TIMEOUT_MS = 15000

const pendingGroupSessionPromises = new Map<string, Promise<Record<string, unknown>[] | null>>()
const groupSessionLocks = new Set<string>()

export async function generateCallKey(): Promise<string> {
  const { getSodium } = await import('@lib/sodiumInitializer')
  const sodium = await getSodium()
  const key = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES)
  return sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING)
}

export async function encryptCallSignal(payload: object, base64Key: string): Promise<string> {
  const { workerXChaChaSeal } = await import('@lib/crypto-worker-proxy')
  return workerXChaChaSeal(base64Key, JSON.stringify(payload))
}

export async function decryptCallSignal(encryptedStr: string, base64Key: string): Promise<unknown> {
  const { workerXChaChaOpen } = await import('@lib/crypto-worker-proxy')
  const jsonStr = await workerXChaChaOpen(base64Key, encryptedStr)
  return JSON.parse(jsonStr)
}

export async function getWorkerProxy() {
  return import('@lib/crypto-worker-proxy')
}

export async function getSodiumLib() {
  const { getSodium } = await import('@lib/sodiumInitializer')
  return getSodium()
}

export async function getMyPqIdentityKeyB64(): Promise<string> {
  const sodium = await getSodiumLib()
  const { publicKey } = await useAuthStore.getState().getPqEncryptionKeyPair()
  return sodium.to_base64(publicKey, sodium.base64_variants.URLSAFE_NO_PADDING)
}

async function sealSessionKeyForParticipants(
  userIds: string[],
  options: { includeSelf?: boolean } = {}
): Promise<{
  sessionId: string
  sessionKey: Uint8Array
  pqPublicKeysByUser: Record<string, string>
  keys: Array<{
    deviceId: string
    encryptedKey: string
    encryptedKeyBase64: string
    isInitiator: boolean
  }>
}> {
  const sodium = await getSodiumLib()
  const myIdentityKeyB64 = await getMyPqIdentityKeyB64()
  const myId = useAuthStore.getState().user?.id

  const sessionId = sodium.to_hex(sodium.randombytes_buf(16))
  const sessionKey = sodium.randombytes_buf(32)
  const keys: Array<{
    deviceId: string
    encryptedKey: string
    encryptedKeyBase64: string
    isInitiator: boolean
  }> = []

  const bundlesMap = await fetchPreKeyBundles(userIds)
  const pqPublicKeysByUser: Record<string, string> = {}
  const contactUpdates: Array<{ userId: string; pqPublicKey: string }> = []
  for (const uId of userIds) {
    for (const bundle of bundlesMap[uId] || []) {
      if (bundle.pqIdentityKey && !pqPublicKeysByUser[uId]) {
        pqPublicKeysByUser[uId] = bundle.pqIdentityKey
      }
      if (uId !== myId && bundle.pqIdentityKey) {
        contactUpdates.push({ userId: uId, pqPublicKey: bundle.pqIdentityKey })
      }
      if (!options.includeSelf && uId === myId && bundle.pqIdentityKey === myIdentityKeyB64)
        continue

      const theirPqPublicKey = sodium.from_base64(
        bundle.pqIdentityKey,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )
      const encryptedKey = await sealForDevice(sessionKey, theirPqPublicKey)
      keys.push({
        deviceId: bundle.deviceId,
        encryptedKey: sodium.to_base64(encryptedKey, sodium.base64_variants.URLSAFE_NO_PADDING),
        encryptedKeyBase64: sodium.to_base64(encryptedKey, sodium.base64_variants.ORIGINAL),
        isInitiator: uId === myId
      })
    }
  }

  if (contactUpdates.length > 0) {
    try {
      const { upsertContact } = await import('@lib/contactStore')
      for (const update of contactUpdates) {
        await upsertContact(update)
      }
    } catch (error) {
      logger.warn('[Crypto] Failed to cache peer PQ keys:', error)
    }
  }

  return { sessionId, sessionKey, pqPublicKeysByUser, keys }
}

export async function buildInitialSessionForConversation(userIds: string[]): Promise<{
  sessionId: string
  sessionKey: Uint8Array
  initialKeysPerDevice: Record<string, string>
  initiatorCiphertextsPerDevice: Record<string, string>
  pqPublicKeysByUser: Record<string, string>
}> {
  const myId = useAuthStore.getState().user?.id
  const participants = Array.from(new Set([...userIds, ...(myId ? [myId] : [])]))
  const sealed = await sealSessionKeyForParticipants(participants, { includeSelf: true })
  const initialKeysPerDevice: Record<string, string> = {}
  for (const key of sealed.keys) {
    initialKeysPerDevice[key.deviceId] = key.encryptedKeyBase64
  }
  return {
    sessionId: sealed.sessionId,
    sessionKey: sealed.sessionKey,
    initialKeysPerDevice,
    initiatorCiphertextsPerDevice: {},
    pqPublicKeysByUser: sealed.pqPublicKeysByUser
  }
}

export async function ensureAndRatchetSession(conversationId: string): Promise<void> {
  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) throw new Error('Conversation not found for ratcheting')

  try {
    const userIds = conversation.participants.map((p) => {
      const withUserId = p as { userId?: string }
      return withUserId.userId || p.id
    })

    const sealed = await sealSessionKeyForParticipants(userIds)
    if (sealed.keys.length === 0) {
      throw new Error('No participant device can receive the new session key')
    }

    await authFetch(`/api/session-keys/${conversationId}/ratchet`, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: sealed.sessionId,
        keys: sealed.keys.map(({ deviceId, encryptedKey, isInitiator }) => ({
          deviceId,
          encryptedKey,
          isInitiator
        }))
      })
    })

    await storeSessionKeySecurely(conversationId, sealed.sessionId, sealed.sessionKey)
  } catch (error) {
    logger.error('Failed to ratchet session for:', conversationId, error)
    const status = (error as { status?: number }).status
    const wrapped = new Error('Could not establish a secure session locally.', { cause: error })
    ;(wrapped as Error & { status?: number }).status = status
    throw wrapped
  }
}

export async function ensureGroupSession(
  conversationId: string,
  participants: Participant[],
  forceRotate: boolean = false,
  opts?: { pseudonym?: string; forcePairwiseUserIds?: ReadonlySet<string> }
): Promise<Record<string, unknown>[] | null> {
  const cacheKey = `${conversationId}:${forceRotate}`
  const pending = pendingGroupSessionPromises.get(cacheKey)
  if (pending) return pending

  if (groupSessionLocks.has(conversationId)) {
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        if (!groupSessionLocks.has(conversationId)) {
          clearInterval(interval)
          ensureGroupSession(conversationId, participants, forceRotate, opts)
            .then(resolve)
            .catch(reject)
        }
      }, 10)
    })
  }

  groupSessionLocks.add(conversationId)

  const promise = (async () => {
    try {
      if (!forceRotate) {
        const existingSenderState = await getGroupSenderState(conversationId)
        if (existingSenderState) return null
      }

      const sodium = await getSodiumLib()
      const { groupInitSenderKey } = await getWorkerProxy()
      const myIdentityKeyB64 = await getMyPqIdentityKeyB64()

      const { senderKeyB64, chainIdB64, metadataKeyB64 } = await groupInitSenderKey()

      const myId = useAuthStore.getState().user?.id
      const missingKeys: string[] = []
      const targetsForDistribution: Array<{
        userId: string
        deviceId?: string
        pqIdentityKey: string
      }> = []

      const userIdsToFetch: string[] = []
      for (const p of participants) {
        const extP = p as Participant
        const uId = extP.userId || extP.user?.id || extP.id
        if (uId) userIdsToFetch.push(uId)
      }

      if (myId && !userIdsToFetch.includes(myId)) {
        userIdsToFetch.push(myId)
      }

      let fetchedBundlesMap: Record<string, PreKeyBundle[]> = {}
      try {
        fetchedBundlesMap = await fetchPreKeyBundles(userIdsToFetch)
      } catch (e) {
        logger.error('Failed to fetch prekey bundles in bulk', e)
      }

      for (const uId of userIdsToFetch) {
        const bundles = fetchedBundlesMap[uId] || []
        if (bundles.length === 0) {
          logger.warn(`Missing or empty keys for user ${uId}`)
          missingKeys.push(uId)
          continue
        }

        for (const bundle of bundles) {
          if (uId === myId && bundle.pqIdentityKey === myIdentityKeyB64) {
            continue
          }

          const { observePeerIdentityKey } = await import('@lib/peerIdentityTrust')
          const observation = await observePeerIdentityKey(uId, bundle.pqIdentityKey ?? '', {
            signingKeyV2: bundle.signingKeyV2
          })
          if (observation.status === 'changed') {
            const { useMessageStore } = await import('@store/message')
            const { t } = await import('i18next')
            const { default: toast } = await import('react-hot-toast')
            const useDynamicIslandStore = (await import('@store/dynamicIsland')).default

            const peer = participants.find((p) => (p.userId || p.user?.id || p.id) === uId)
            const peerName = peer?.name || peer?.user?.name || t('common:defaults.unknown_user')
            const warningText = t('common:security_key_changed', { name: peerName })

            useMessageStore.getState().addSystemMessage(conversationId, warningText)
            toast.error(warningText, { icon: '🛡️', duration: 6000 })
            useDynamicIslandStore.getState().addActivity(
              {
                type: 'notification',
                sender: { name: 'NYX_SHIELD' },
                message: warningText,
                link: `/chat/${conversationId}`
              },
              6000
            )
          }

          const theirPqPublicKey = sodium.from_base64(
            bundle.pqIdentityKey,
            sodium.base64_variants.URLSAFE_NO_PADDING
          )

          if (theirPqPublicKey.length !== sodium.crypto_kem_xwing_PUBLICKEYBYTES) {
            logger.error(
              `Invalid PQ public key length for device ${bundle.deviceId}: expected ${sodium.crypto_kem_xwing_PUBLICKEYBYTES}, got ${theirPqPublicKey.length}`
            )
            continue
          }
          if (uId !== myId) {
            try {
              const { upsertContact } = await import('@lib/contactStore')
              await upsertContact({ userId: uId, pqPublicKey: bundle.pqIdentityKey })
            } catch (error) {
              logger.warn('[Crypto] Failed to cache group peer PQ key:', error)
            }
          }
          targetsForDistribution.push({
            userId: uId,
            deviceId: bundle.deviceId,
            pqIdentityKey: bundle.pqIdentityKey
          })
        }
      }

      try {
        const myPqKeys = await useAuthStore.getState().getPqEncryptionKeyPair()
        const testPt = sodium.from_string('roundtrip_test_payload')
        const testCt = await sealForDevice(testPt, myPqKeys.publicKey)
        await openSealedForDevice(testCt, myPqKeys.privateKey)
      } catch (rtErr) {
        logger.error('Self round-trip FAILED with exception:', rtErr)
      }

      await saveGroupSenderState({
        conversationId: conversationId as ConversationId,
        CK: senderKeyB64,
        N: 0,
        initialCK: senderKeyB64,
        chainId: chainIdB64,
        metadataKey: metadataKeyB64,
        messageCount: 0,
        requiresImmediateRotation: false
      })

      const distributionKeys = await sendGroupSenderKeyDistribution(
        conversationId,
        {
          CK: senderKeyB64,
          N: 0,
          initialCK: senderKeyB64,
          chainId: chainIdB64,
          metadataKey: metadataKeyB64
        },
        targetsForDistribution,
        {
          senderIdOverride: opts?.pseudonym,
          forcePairwiseUserIds: opts?.forcePairwiseUserIds
        }
      )

      const prevSelfState = await getGroupReceiverState(
        conversationId,
        myId as string,
        myIdentityKeyB64
      )
      if (prevSelfState && prevSelfState.chainId && prevSelfState.chainId !== chainIdB64) {
        const { archiveGroupReceiverState } = await import('@lib/keychainDb')
        await archiveGroupReceiverState(prevSelfState)
      }
      await saveGroupReceiverState({
        id: `${conversationId}_${myIdentityKeyB64}`,
        conversationId: conversationId as ConversationId,
        senderId: myId as UserId,
        senderUserId: myId as string,
        CK: senderKeyB64,
        N: 0,
        eraCK: senderKeyB64,
        chainId: chainIdB64,
        metadataKey: metadataKeyB64,
        signingKeyV2: await getMySigningKeyV2B64()
      })

      return distributionKeys.length > 0 ? distributionKeys : []
    } finally {
      groupSessionLocks.delete(conversationId)
    }
  })()

  pendingGroupSessionPromises.set(cacheKey, promise as Promise<Record<string, unknown>[] | null>)

  try {
    return (await promise) as Record<string, unknown>[] | null
  } finally {
    pendingGroupSessionPromises.delete(cacheKey)
  }
}

export type PairwiseKeyDistributionResult = {
  pairwise: number
}

async function getMySigningKeyV2B64(): Promise<string | undefined> {
  if (!resolvePqV2Enabled()) return undefined
  const sodium = await getSodiumLib()
  const keys = await useAuthStore.getState().getSigningV2KeyPair()
  return keys
    ? sodium.to_base64(keys.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING)
    : undefined
}

export async function sendGroupSenderKeyDistribution(
  conversationId: string,
  senderState: {
    CK: string
    N: number
    initialCK?: string
    chainId?: string
    metadataKey?: string
  },
  targets: Array<{ userId: string; deviceId?: string; pqIdentityKey: string }>,
  opts: { senderIdOverride?: string; forcePairwiseUserIds?: ReadonlySet<string> } = {}
): Promise<Array<Record<string, unknown>>> {
  if (!targets.length) return []
  const sodium = await getSodiumLib()
  const myIdentityKeyB64 = await getMyPqIdentityKeyB64()

  const mySigningV2 = await useAuthStore.getState().getSigningV2KeyPair()
  if (!mySigningV2) {
    throw new Error('Group sender-key distribution needs the device signingKeyV2 (PQ-only)')
  }
  const mySigningKeyV2B64 = sodium.to_base64(
    mySigningV2.publicKey,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )

  const ckToSeal = senderState.initialCK ?? senderState.CK
  const iterToSeal = senderState.initialCK ? 0 : senderState.N || 0

  if (!senderState.chainId || !senderState.metadataKey) {
    throw new Error(
      'Cannot distribute sender key: state lacks chainId/metadataKey (group v2/v3 required)'
    )
  }
  const myUserId = useAuthStore.getState().user?.id
  if (!myUserId) {
    throw new Error('Cannot distribute sender key: authenticated account id is missing')
  }
  const b64u = (s: string) => sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING)
  const envelopeFields = {
    senderUserId: myUserId,
    chainId: b64u(senderState.chainId),
    iteration: iterToSeal,
    chainKey: b64u(ckToSeal),
    metadataKey: b64u(senderState.metadataKey),
    senderKeyId: deriveGroupSenderKeyId(mySigningV2.publicKey),
    signingKeyV2: new Uint8Array(mySigningV2.publicKey)
  }
  const { workerMlDsaSign } = await import('@lib/crypto-worker-proxy')
  const { PQ_V2_DOMAINS } = await import('@nyx/shared')
  const signature = await workerMlDsaSign(
    groupEnvelopeSigningDigest(conversationId, packGroupEnvelopeUnsigned(envelopeFields)),
    mySigningV2.secretKey,
    PQ_V2_DOMAINS.GROUP_ENVELOPE
  )
  const packed: Uint8Array = packGroupEnvelope({ version: 5, ...envelopeFields, signature })

  const distributionKeys: Array<Record<string, unknown>> = []
  for (const t of targets) {
    if (t.pqIdentityKey === myIdentityKeyB64) continue
    try {
      const encryptedKey = await sealForDevice(
        packed,
        sodium.from_base64(t.pqIdentityKey, sodium.base64_variants.URLSAFE_NO_PADDING)
      )
      distributionKeys.push({
        userId: t.userId,
        targetDeviceId: t.deviceId,
        targetDeviceKey: t.pqIdentityKey,
        key: sodium.to_base64(encryptedKey, sodium.base64_variants.URLSAFE_NO_PADDING),
        type: 'GROUP_KEY',
        senderId: opts.senderIdOverride ?? (await ensureMyPseudonym(conversationId)),
        senderDeviceKey: myIdentityKeyB64,
        senderSigningKeyV2: mySigningKeyV2B64
      })
    } catch (e) {
      logger.warn(`[Distribution] Seal failed for ${t.userId} device ${t.deviceId}:`, e)
    }
  }
  if (distributionKeys.length > 0) {
    let delivered: Set<string> | undefined
    try {
      const { postGroupKeyEnvelopes } = await import('@lib/groupMailbox')
      const { getKtIdentifier } = await import('@lib/keyStorage')
      const ktIdentifier = await getKtIdentifier().catch(() => undefined)
      const senderUsernameHash =
        typeof ktIdentifier === 'string' && /^[A-Za-z0-9_-]{43}$/.test(ktIdentifier)
          ? ktIdentifier
          : undefined
      delivered = await postGroupKeyEnvelopes(
        conversationId,
        distributionKeys.map((dk) => {
          const entry = dk as {
            userId?: string
            key?: string
            targetDeviceKey?: string
            senderId?: string
            senderDeviceKey?: string
            senderSigningKeyV2?: string
          }
          return {
            userId: String(entry.userId ?? ''),
            key: String(entry.key ?? ''),
            targetDeviceKey: entry.targetDeviceKey,
            senderId: entry.senderId,
            senderDeviceKey: entry.senderDeviceKey,
            senderSigningKeyV2: entry.senderSigningKeyV2
          }
        }),
        opts.forcePairwiseUserIds,
        {
          userId: myUserId,
          signingSecretKey: mySigningV2.secretKey,
          ...(senderUsernameHash ? { senderUsernameHash } : {})
        }
      )
    } catch (e) {
      logger.warn('[Distribution] Mailbox is unavailable, using the old path:', e)
    }

    const remaining = distributionKeys.filter((dk) => {
      const userId = (dk as { userId?: string }).userId
      if (!userId) return true
      if (opts.forcePairwiseUserIds?.has(userId)) return true
      return !delivered?.has(userId)
    })
    if (remaining.length > 0) {
      await sendGroupKeyDistributionPairwise(conversationId, remaining)
    }
  }
  return distributionKeys
}

export async function sendGroupKeyDistributionPairwise(
  conversationId: string,
  distributionKeys: Array<Record<string, unknown>>
): Promise<PairwiseKeyDistributionResult> {
  const result: PairwiseKeyDistributionResult = { pairwise: 0 }
  if (!Array.isArray(distributionKeys) || distributionKeys.length === 0) return result

  const myId = useAuthStore.getState().user?.id

  for (const dk of distributionKeys) {
    const { userId, targetDeviceId, targetDeviceKey, key } = dk as {
      userId: string
      targetDeviceId?: string
      targetDeviceKey?: string
      key: string
    }
    if (!userId || !key) continue

    try {
      const { transportClient } = await import('@lib/transportClient')
      transportClient.sendEvent('group:fulfilled_key', {
        requesterId: userId,
        conversationId,
        encryptedKey: key,
        targetDeviceId,
        targetDeviceKey,
        senderDeviceKey: (dk as { senderDeviceKey?: string }).senderDeviceKey,
        senderSigningKeyV2: (dk as { senderSigningKeyV2?: string }).senderSigningKeyV2,
        senderPseudonym: (dk as { senderId?: string }).senderId ?? myId,
        adminCapabilityToken: getMyAdminToken(conversationId)
      })
      result.pairwise++
    } catch (e) {
      logger.warn(`[T2] Key delivery to ${userId} failed:`, e)
    }
  }
  return result
}

const legacyGroupKeyReported = new Set<string>()

async function reportLegacyGroupKeyIgnored(
  conversationId: string,
  size: number,
  versionByte: number
): Promise<void> {
  logger.warn(
    `[Crypto] Legacy sender-key distribution envelope (v0/v1) ignored (${size} bytes, version 0x${versionByte.toString(16)})`
  )
  if (legacyGroupKeyReported.has(conversationId)) return
  legacyGroupKeyReported.add(conversationId)

  try {
    const { t } = await import('i18next')
    const { useMessageStore } = await import('@store/message')
    const { default: toast } = await import('react-hot-toast')
    const useDynamicIslandStore = (await import('@store/dynamicIsland')).default

    const warningText = t('common:security_legacy_group_key')
    useMessageStore.getState().addSystemMessage(conversationId, warningText)
    toast.error(warningText, { icon: '⚠️', duration: 8000 })
    useDynamicIslandStore.getState().addActivity(
      {
        type: 'notification',
        sender: { name: 'NYX_SHIELD' },
        message: warningText,
        link: `/chat/${conversationId}`
      },
      8000
    )
  } catch (error) {
    logger.warn('[Crypto] Failed to report the legacy envelope to the UI:', error)
  }
}

export function clearLegacyGroupKeyReportForTests(): void {
  legacyGroupKeyReported.clear()
}

const groupSenderMismatchReported = new Set<string>()

async function auditGroupReceiverStates(
  conversationId: string,
  metadata: { pseudonymMap?: Record<string, string> } | null | undefined
): Promise<void> {
  const map = metadata?.pseudonymMap
  if (!map || Object.keys(map).length === 0) return
  try {
    const { listGroupReceiverStates, deleteGroupReceiverState } = await import('@lib/keychainDb')
    let purged = 0
    for (const state of await listGroupReceiverStates(conversationId)) {
      if (!state.senderUserId) continue
      const mappedUserId = map[state.senderId]
      if (mappedUserId && mappedUserId !== state.senderUserId) {
        await deleteGroupReceiverState(state.id)
        purged += 1
      }
    }
    if (purged > 0) {
      logger.warn(`[Crypto] dropped ${purged} group receiver state(s) bound to a foreign pseudonym`)
      await reportGroupSenderIdentityMismatch(conversationId)
    }
  } catch (error) {
    logger.warn('[Crypto] group receiver state audit failed:', error)
  }
}

async function reportGroupSenderIdentityMismatch(conversationId: string): Promise<void> {
  if (groupSenderMismatchReported.has(conversationId)) return
  groupSenderMismatchReported.add(conversationId)
  try {
    const { t } = await import('i18next')
    const { useMessageStore } = await import('@store/message')
    const { default: toast } = await import('react-hot-toast')
    const useDynamicIslandStore = (await import('@store/dynamicIsland')).default

    const warningText = t('common:security_group_sender_mismatch')
    useMessageStore.getState().addSystemMessage(conversationId, warningText)
    toast.error(warningText, { icon: '⚠️', duration: 8000 })
    useDynamicIslandStore.getState().addActivity(
      {
        type: 'notification',
        sender: { name: 'NYX_SHIELD' },
        message: warningText,
        link: `/chat/${conversationId}`
      },
      8000
    )
  } catch (error) {
    logger.warn('[Crypto] failed to report a group sender identity mismatch:', error)
  }
}

export function clearGroupSenderMismatchReportForTests(): void {
  groupSenderMismatchReported.clear()
}

const deviceSigningKeyCache = new Map<string, { value: { signingKeyV2?: string }; at: number }>()

async function resolveDeviceSigningKeys(
  conversationId: string,
  senderDeviceKey: string,
  senderUserId?: string
): Promise<{ signingKeyV2?: string }> {
  if (!senderDeviceKey) return {}
  const cached = deviceSigningKeyCache.get(senderDeviceKey)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value

  const pick = (list: PreKeyBundle[] | undefined) => {
    const match = (list || []).find((b) => b.pqIdentityKey === senderDeviceKey)
    return match ? { signingKeyV2: match.signingKeyV2 } : {}
  }
  const isEmpty = (v: { signingKeyV2?: string }) => !v.signingKeyV2

  let result: { signingKeyV2?: string } = {}
  try {
    if (senderUserId) {
      const map = await fetchPreKeyBundles([senderUserId])
      result = pick(map[senderUserId])
    }
  } catch (e) {
    logger.warn('[Crypto] Failed to fetch the sender bundle via userId:', e)
  }

  if (isEmpty(result)) {
    try {
      const { useConversationStore } = await import('@store/conversation')
      const conv = useConversationStore
        .getState()
        .conversations.find((c) => c.id === conversationId)
      const ids = (conv?.participants ?? [])
        .map((p) => String(getParticipantUserId(p) || ''))
        .filter((id) => id.length > 0)
      const myId = useAuthStore.getState().user?.id
      if (myId && !ids.includes(myId)) ids.push(myId)
      if (ids.length > 0) {
        const all = await fetchPreKeyBundles(ids)
        for (const uid of ids) {
          const found = pick(all[uid])
          if (!isEmpty(found)) {
            result = found
            break
          }
        }
      }
    } catch (e) {
      logger.warn('[Crypto] Failed to scan the participant bundle for the sender key:', e)
    }
  }

  if (!isEmpty(result))
    deviceSigningKeyCache.set(senderDeviceKey, { value: result, at: Date.now() })
  logger.debug(
    `[PQ v4] resolveDeviceSigningKeys device=${senderDeviceKey.slice(0, 8)}… via=${result.signingKeyV2 ? 'bundle' : 'none'}`,
    { signingKeyV2: !!result.signingKeyV2 }
  )
  return result
}

export function clearDeviceSigningKeyCacheForTests(): void {
  deviceSigningKeyCache.clear()
}

const accountDeviceKeyCache = new Map<string, { signingKeyV2: string; at: number }>()

async function resolveAccountDeviceSigningKey(
  senderUserId: string,
  senderDeviceKey: string
): Promise<string | undefined> {
  const cacheKey = `${senderUserId}|${senderDeviceKey}`
  const cached = accountDeviceKeyCache.get(cacheKey)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.signingKeyV2
  try {
    const map = await fetchPreKeyBundles([senderUserId])
    const match = (map[senderUserId] ?? []).find((b) => b.pqIdentityKey === senderDeviceKey)
    if (!match?.signingKeyV2) return undefined
    accountDeviceKeyCache.set(cacheKey, { signingKeyV2: match.signingKeyV2, at: Date.now() })
    return match.signingKeyV2
  } catch (e) {
    logger.warn('[Crypto] failed to fetch the group envelope sender bundle:', e)
    return undefined
  }
}

export function clearAccountDeviceSigningKeyCacheForTests(): void {
  accountDeviceKeyCache.clear()
}

export async function handleGroupKeyDistribution(
  conversationId: string,
  encryptedKey: string,
  senderId: string,
  senderDeviceKey?: string,
  drHeader?: any,
  senderSigningKeyV2?: string
): Promise<{ chainId: string; replay: boolean } | undefined> {
  const { privateKey: pqPrivateKey } = await useAuthStore.getState().getPqEncryptionKeyPair()
  const sodium = await getSodiumLib()

  let senderKeyBytes: Uint8Array | null = null

  try {
    let encryptedKeyBytes: Uint8Array
    try {
      encryptedKeyBytes = sodium.from_base64(
        encryptedKey,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )
    } catch {
      try {
        encryptedKeyBytes = sodium.from_base64(encryptedKey, sodium.base64_variants.ORIGINAL)
      } catch {
        encryptedKeyBytes = sodium.from_base64(encryptedKey, sodium.base64_variants.URLSAFE)
      }
    }

    senderKeyBytes = await openSealedForDevice(encryptedKeyBytes, pqPrivateKey)
  } catch (e) {
    logger.error('[Crypto] FATAL: Failed to unseal Sender Key:', e)
    throw new Error('DECRYPTION_FAILED')
  }

  if (!senderKeyBytes) {
    throw new Error('DECRYPTION_FAILED')
  }

  let envelope: GroupEnvelope
  try {
    envelope = parseGroupEnvelope(senderKeyBytes)
  } catch {
    await reportLegacyGroupKeyIgnored(conversationId, senderKeyBytes.length, senderKeyBytes[0] ?? 0)
    return undefined
  }
  const b64u = (bytes: Uint8Array) =>
    sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING)
  const envelopeChainIdB64 = b64u(envelope.chainId)
  const currentN = envelope.iteration
  const metadataKeyB64 = b64u(envelope.metadataKey)
  const senderKeyB64 = b64u(envelope.chainKey)

  const effectiveSigningKeyV2 = b64u(envelope.signingKeyV2)
  if (senderSigningKeyV2 && senderSigningKeyV2 !== effectiveSigningKeyV2) {
    logger.error('[Crypto] group envelope: event signingKeyV2 differs from the envelope')
    throw new Error('GROUP_KEY_DISTRIBUTION_KEY_MISMATCH')
  }

  const senderKeyIdB64 = b64u(envelope.senderKeyId)
  {
    const claimed = sodium.from_base64(
      effectiveSigningKeyV2,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
    if (!constantTimeEqual(deriveGroupSenderKeyId(claimed), envelope.senderKeyId)) {
      logger.error('[Crypto] group envelope: senderKeyId does not match signingKeyV2')
      throw new Error('GROUP_KEY_DISTRIBUTION_KEY_ID_MISMATCH')
    }
  }

  if (!senderDeviceKey) {
    logger.error('[Crypto] group envelope: missing senderDeviceKey, cannot anchor the sender')
    throw new Error('GROUP_ENVELOPE_SENDER_UNVERIFIED')
  }
  if (!verifyGroupEnvelopeSignature(envelope, conversationId)) {
    logger.error('[Crypto] group envelope: sender signature invalid')
    throw new Error('GROUP_ENVELOPE_SIGNATURE_INVALID')
  }
  {
    const boundKey = await resolveAccountDeviceSigningKey(envelope.senderUserId, senderDeviceKey)
    if (!boundKey || boundKey !== effectiveSigningKeyV2) {
      logger.error(
        '[Crypto] group envelope: sender device key does not belong to the claimed account'
      )
      throw new Error('GROUP_ENVELOPE_SENDER_UNVERIFIED')
    }
  }
  {
    const mappedUserId = resolvePseudonymToUserId(conversationId, senderId)
    if (mappedUserId && mappedUserId !== envelope.senderUserId) {
      logger.error('[Crypto] group envelope: pseudonym does not belong to the signed account')
      throw new Error('GROUP_ENVELOPE_PSEUDONYM_MISMATCH')
    }
  }

  const stateId = senderDeviceKey
    ? `${conversationId}_${senderDeviceKey}`
    : `${conversationId}_${senderId}`

  const existingReceiverState = await getGroupReceiverState(
    conversationId,
    senderId,
    senderDeviceKey || undefined
  )
  const sameEra = isSameEraDistribution(existingReceiverState, senderKeyB64, currentN)
  if (existingReceiverState && sameEra) {
    if (
      existingReceiverState.senderUserId &&
      existingReceiverState.senderUserId !== envelope.senderUserId
    ) {
      logger.warn('[Crypto] group envelope: rebinding receiver state to the verified account')
      await saveGroupReceiverState({
        ...existingReceiverState,
        senderUserId: envelope.senderUserId
      })
      return { chainId: envelopeChainIdB64, replay: true }
    }
    if (
      !existingReceiverState.senderUserId ||
      (effectiveSigningKeyV2 && !existingReceiverState.signingKeyV2) ||
      (senderKeyIdB64 && !existingReceiverState.senderKeyId)
    ) {
      await saveGroupReceiverState({
        ...existingReceiverState,
        senderUserId: envelope.senderUserId,
        signingKeyV2: existingReceiverState.signingKeyV2 || effectiveSigningKeyV2,
        senderKeyId: existingReceiverState.senderKeyId || senderKeyIdB64
      })
    }
    return { chainId: envelopeChainIdB64, replay: true }
  }

  const archivedEraReplay = isArchivedEraReplay(
    await listGroupReceiverStates(conversationId),
    envelopeChainIdB64
  )
  if (archivedEraReplay) {
    return { chainId: envelopeChainIdB64, replay: true }
  }

  if (existingReceiverState && !sameEra) {
    const { archiveGroupReceiverState } = await import('@lib/keychainDb')
    await archiveGroupReceiverState(existingReceiverState)
  }

  const isNewChain = !existingReceiverState || existingReceiverState.CK !== senderKeyB64
  if (
    !existingReceiverState ||
    existingReceiverState.N < currentN ||
    (isNewChain && currentN <= existingReceiverState.N)
  ) {
    const eraCK = (currentN === 0 ? senderKeyB64 : undefined) ?? existingReceiverState?.eraCK
    await saveGroupReceiverState({
      id: stateId,
      conversationId: conversationId as ConversationId,
      senderId: senderId as UserId,
      senderUserId: envelope.senderUserId,
      CK: senderKeyB64,
      N: currentN,
      eraCK,
      chainId: envelopeChainIdB64,
      metadataKey: metadataKeyB64 ?? existingReceiverState?.metadataKey,
      signingKeyV2: effectiveSigningKeyV2 ?? existingReceiverState?.signingKeyV2,
      senderKeyId: senderKeyIdB64 ?? existingReceiverState?.senderKeyId
    })
  }

  return { chainId: envelopeChainIdB64, replay: false }
}
export async function rotateGroupKey(
  conversationId: string,
  reason: 'membership_change' | 'periodic_rotation' = 'membership_change',
  isActive: boolean = false,
  newAuthSecret?: string,
  forcePairwiseUserIds?: ReadonlySet<string>
): Promise<void> {
  await deleteGroupSenderState(conversationId)

  try {
    const { getMyAdminToken } = await import('@lib/groupPseudonyms')
    await authFetch(`/api/conversations/${conversationId}/key-rotation`, {
      method: 'POST',
      headers: {
        'X-Admin-Token': getMyAdminToken(conversationId) ?? ''
      },
      body: JSON.stringify({ reason })
    })
  } catch (error) {
    logger.error(
      `[crypto] Failed to notify server about key rotation for ${conversationId}:`,
      error
    )
  }

  if (reason !== 'membership_change' && !newAuthSecret) return

  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) return

  const existingMeta = conversation.decryptedMetadata as
    | ({ v?: number; authSecret?: string } & RotationSourceMetadata)
    | undefined
  const effectiveAuthSecret = newAuthSecret ?? existingMeta?.authSecret
  if (existingMeta && (existingMeta.v === 2 || existingMeta.v === 3)) {
    try {
      const participantIds = conversation.participants.map(getParticipantUserId)
      const { metadata: rotatedMeta } = buildRotatedGroupMetadata(
        effectiveAuthSecret ? { ...existingMeta, authSecret: effectiveAuthSecret } : existingMeta,
        participantIds
      )
      const newEncrypted = await encryptGroupMetadata(
        rotatedMeta as Parameters<typeof encryptGroupMetadata>[0],
        conversationId,
        { forcePairwiseUserIds }
      )
      if (effectiveAuthSecret) {
        const { getMyAdminToken } = await import('@lib/groupPseudonyms')
        await authFetch(`/api/conversations/${conversationId}/details`, {
          method: 'PUT',
          headers: {
            'X-Group-Token': effectiveAuthSecret,
            'X-Admin-Token': getMyAdminToken(conversationId) ?? ''
          },
          body: JSON.stringify({ encryptedMetadata: newEncrypted })
        })
        await useConversationStore
          .getState()
          .updateConversation(conversationId, { encryptedMetadata: newEncrypted })
        const { emitMetadataUpdated } = await import('@lib/transportClient')
        const myPseudoForMeta = await ensureMyPseudonym(conversationId)
        emitMetadataUpdated(
          conversationId,
          newEncrypted,
          participantIds.filter((uid) => uid !== useAuthStore.getState().user?.id),
          myPseudoForMeta ?? useAuthStore.getState().user?.id,
          getMyAdminToken(conversationId)
        )
        const { sendGroupMetadataNotice } = await import('@lib/groupMetadataEvents')
        await sendGroupMetadataNotice(conversationId).catch((noticeError) =>
          logger.warn('[T1] Metadata notice after rotation failed:', noticeError)
        )
      }
    } catch (e) {
      logger.error('[T1] Metadata re-encryption on rotation failed:', e)
    }
  }

  if (isActive) {
    try {
      let sent = await redistributeCurrentGroupKey(conversationId, forcePairwiseUserIds)
      if (sent === 0) {
        const distributionKeys = await ensureGroupSession(
          conversationId,
          conversation.participants,
          true,
          {
            forcePairwiseUserIds
          }
        )
        sent = distributionKeys?.length ?? 0
      }
      useConversationStore.getState().markKeyRotationNeeded(conversationId, false)
    } catch (e) {
      logger.error('[crypto] Active key distribution on membership change failed:', e)
      useConversationStore.getState().markKeyRotationNeeded(conversationId, true)
    }
  }

  const { getMyAdminToken: getCurrentAdminToken, getGroupMembers } =
    await import('@lib/groupPseudonyms')
  const adminToken = getCurrentAdminToken(conversationId)
  if (adminToken) {
    const myId2 = useAuthStore.getState().user?.id
    const otherAdmins = (getGroupMembers(conversationId) || []).filter(
      (m) => m.userId !== myId2 && (m.role === 'ADMIN' || m.role === 'OWNER')
    )
    for (const admin of otherAdmins) {
      try {
        await distributeAdminToken(conversationId, admin.userId, adminToken)
      } catch (e) {
        logger.warn(`[RBAC] Failed to re-seal admin token to ${admin.userId}:`, e)
      }
    }
  }
}

export async function redistributeCurrentGroupKey(
  conversationId: string,
  forcePairwiseUserIds?: ReadonlySet<string>
): Promise<number> {
  const senderState = await getGroupSenderState(conversationId)
  if (!senderState) return 0

  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) return 0

  const userIds: string[] = []
  for (const p of conversation.participants) {
    const uId = (p.userId || p.user?.id || p.id) as string
    if (uId) userIds.push(uId)
  }
  const myId = useAuthStore.getState().user?.id
  if (myId && !userIds.includes(myId)) userIds.push(myId)

  let bundlesMap: Record<string, PreKeyBundle[]> = {}
  try {
    bundlesMap = await fetchPreKeyBundles(userIds)
  } catch (e) {
    logger.warn('[redistribute] Failed to fetch prekey bundles:', e)
    return 0
  }

  const targets: Array<{ userId: string; deviceId?: string; pqIdentityKey: string }> = []
  for (const uId of userIds) {
    for (const bundle of bundlesMap[uId] || []) {
      targets.push({
        userId: uId,
        deviceId: bundle.deviceId,
        pqIdentityKey: bundle.pqIdentityKey
      })
    }
  }
  const sent = await sendGroupSenderKeyDistribution(conversationId, senderState, targets, {
    forcePairwiseUserIds
  })
  return sent.length
}

const periodicGroupKeyRotationTimers = new Map<string, NodeJS.Timeout>()

export async function schedulePeriodicGroupKeyRotation(conversationId: string): Promise<void> {
  stopPeriodicGroupKeyRotation(conversationId)

  const rotationInterval = 24 * 60 * 60 * 1000
  const timerId = setInterval(async () => {
    await rotateGroupKey(conversationId, 'periodic_rotation')
  }, rotationInterval)

  periodicGroupKeyRotationTimers.set(conversationId, timerId)
}

export function stopPeriodicGroupKeyRotation(conversationId: string): void {
  const timerId = periodicGroupKeyRotationTimers.get(conversationId)
  if (timerId) {
    clearInterval(timerId)
    periodicGroupKeyRotationTimers.delete(conversationId)
  }
}

async function requestGroupKeyWithTimeout(
  conversationId: string,
  attempt = 0,
  targetSenderId?: string,
  targetDeviceKey?: string
) {
  const reqKey = targetSenderId
    ? `${conversationId}_${targetSenderId}_${targetDeviceKey || ''}`
    : conversationId
  if (pendingGroupKeyRequests.has(reqKey)) return

  const timerId = window.setTimeout(async () => {
    emitGroupKeyRequest(conversationId, targetSenderId, targetDeviceKey)

    const retryTimerId = window.setTimeout(async () => {
      pendingGroupKeyRequests.delete(reqKey)
      if (attempt < MAX_KEY_REQUEST_RETRIES) {
        requestGroupKeyWithTimeout(conversationId, attempt + 1, targetSenderId, targetDeviceKey)
      } else {
        const { useMessageStore } = await import('@store/message')
        useMessageStore.getState().failPendingMessages(conversationId, '[Key request timed out]')
      }
    }, KEY_REQUEST_TIMEOUT_MS)

    pendingGroupKeyRequests.set(reqKey, { attempt, timerId: retryTimerId })
  }, 1500)

  pendingGroupKeyRequests.set(reqKey, { attempt, timerId })
}

const XCHACHA20_NONCE_BYTES = 24

export interface DrHeader {
  kemPk: string
  ct: string
  n: number
  pn: number
}

export async function encryptMessage(
  text: string,
  conversationId: string,
  isGroup: boolean = false,
  existingSession?: { sessionId: string; key: Uint8Array },
  messageId?: string
): Promise<{ ciphertext: string; sessionId?: string; drHeader?: DrHeader; mk?: Uint8Array }> {
  return navigator.locks.request(`ratchet_${conversationId}`, async () => {
    return await doEncryptMessage(text, conversationId, isGroup, existingSession, messageId)
  })
}

async function doEncryptMessage(
  text: string,
  conversationId: string,
  isGroup: boolean = false,
  existingSession?: { sessionId: string; key: Uint8Array },
  messageId?: string
): Promise<{ ciphertext: string; sessionId?: string; drHeader?: DrHeader; mk?: Uint8Array }> {
  const sodium = await getSodiumLib()

  if (!isGroup) {
    let state = await retrieveRatchetStateSecurely(conversationId)
    let x3dhData = null
    const myId = useAuthStore.getState().user?.id

    if (!state) {
      const { useConversationStore } = await import('@store/conversation')
      const conversation = useConversationStore
        .getState()
        .conversations.find((c) => c.id === conversationId)
      if (!conversation) throw new Error('Conversation not found')

      const peer = conversation.participants.find((p) => getParticipantUserId(p) !== myId)
      if (!peer) throw new Error('Peer not found')

      const bundle = await fetchPreKeyBundle(getParticipantUserId(peer))

      const {
        sessionKey,
        initiatorCiphertexts,
        otpkId,
        identityChanged,
        handshakeVersion,
        initiatorSigningKeyV2
      } = await establishSessionFromPreKeyBundle(bundle, peer.id)

      if (identityChanged) {
        const { useMessageStore } = await import('@store/message')
        const { t } = await import('i18next')
        const { default: toast } = await import('react-hot-toast')
        const useDynamicIslandStore = (await import('@store/dynamicIsland')).default

        const peerName = peer.name || peer.user?.name || t('common:defaults.unknown_user')
        const warningText = t('common:security_key_changed', { name: peerName })

        useMessageStore.getState().addSystemMessage(conversationId, warningText)

        toast.error(warningText, { icon: '🛡️', duration: 6000 })

        useDynamicIslandStore.getState().addActivity(
          {
            type: 'notification',
            sender: { name: 'NYX_SHIELD' },
            message: warningText,
            link: `/chat/${conversationId}`
          },
          6000
        )
      }

      const { worker_dr_init_alice } = await getWorkerProxy()

      if (!bundle.signedPreKey.pqKey) {
        throw new Error('Peer does not have PQ keys')
      }

      const theirPqSignedPreKeyPublic = sodium.from_base64(
        bundle.signedPreKey.pqKey,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )

      state = await worker_dr_init_alice({
        sk: sessionKey,
        theirPqSignedPreKeyPublic
      })

      await rotateSpqrStateForNewSession(conversationId)
      state = attachClientProtocolFields(
        state,
        {},
        {
          spqrAuthKey: sodium.to_base64(sessionKey, sodium.base64_variants.URLSAFE_NO_PADDING),
          spqrDirection: 'A2B'
        }
      )

      x3dhData = {
        initiatorCiphertexts: sodium.to_base64(
          initiatorCiphertexts,
          sodium.base64_variants.URLSAFE_NO_PADDING
        ),
        otpkId,
        handshakeVersion,
        initiatorSigningKeyV2
      }
    }

    const myPublicKeyB64 = await getMyPqIdentityKeyB64()
    const sealedPayload = JSON.stringify({
      content: text,
      senderId: myId,
      senderDeviceKey: myPublicKeyB64,
      ...(state?.KEMr ? { ackKem: state.KEMr } : {}),
      ...treeHeadField(getLocalAnchor())
    })

    const clientFieldsPatch: DrProtocolStateView = x3dhData
      ? { pendingHandshake: x3dhData, peerSessionConfirmed: false }
      : {}

    const v2Result = await encryptSpqrMessage({
      conversationId,
      state: state ?? {},
      sealedPayload
    })

    if (messageId && v2Result.mk) {
      await storeMessageKeySecurely(messageId, new Uint8Array(v2Result.mk))
    }
    const persistedV2 = attachClientProtocolFields(v2Result.state, state ?? {}, clientFieldsPatch)
    await storeRatchetStateSecurely(conversationId, persistedV2)

    const handshakeV2 = getHandshakePayload(persistedV2)
    const payloadV2 = JSON.stringify({
      dr: v2Result.header,
      ciphertext: sodium.to_base64(
        new Uint8Array(v2Result.ciphertext),
        sodium.base64_variants.URLSAFE_NO_PADDING
      ),
      ...(handshakeV2 ? { x3dh: handshakeV2 } : {})
    })

    return {
      ciphertext: payloadV2,
      mk: new Uint8Array(v2Result.mk),
      drHeader: v2Result.header as unknown as DrHeader
    }
  }

  const { groupRatchetEncrypt } = await getWorkerProxy()

  let senderState = await getGroupSenderState(conversationId)

  if (senderState) {
    const conversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)

    const MAX_MESSAGES = 25
    const MAX_AGE_MS = isGroup ? 60 * 60 * 1000 : 2 * 60 * 1000

    const now = Date.now()
    const count = senderState.messageCount || 0

    let needsRotation = false
    if (count >= MAX_MESSAGES || (!isGroup && senderState.requiresImmediateRotation)) {
      needsRotation = true
    } else {
      const age = senderState.createdAt ? now - senderState.createdAt : 0
      const idleTime = senderState.lastActivityTime ? now - senderState.lastActivityTime : 0
      if (
        (senderState.createdAt && age >= MAX_AGE_MS) ||
        (senderState.lastActivityTime && idleTime >= MAX_AGE_MS)
      ) {
        needsRotation = true
      }
    }

    if (needsRotation) {
      logger.debug(`[NYX-Shield] Rotating session keys for ${conversationId}...`)
      await forceRotateGroupSenderKey(conversationId)

      if (conversation) {
        const distributionKeys = await ensureGroupSession(
          conversationId,
          conversation.participants,
          true
        )
        if (distributionKeys) {
          const existingMeta = conversation.decryptedMetadata as
            | { v?: number; authSecret?: string }
            | undefined
          const { amIGroupAdmin } = await import('@lib/groupPseudonyms')
          if (
            (existingMeta?.v === 2 || existingMeta?.v === 3) &&
            existingMeta.authSecret &&
            amIGroupAdmin(conversationId)
          ) {
            void encryptGroupMetadata(
              {
                ...existingMeta,
                participants: conversation.participants.map(getParticipantUserId),
                v: existingMeta.v
              },
              conversationId
            )
              .then(async (newEncrypted) => {
                const { getMyAdminToken } = await import('@lib/groupPseudonyms')
                await authFetch(`/api/conversations/${conversationId}/details`, {
                  method: 'PUT',
                  headers: {
                    'X-Group-Token': existingMeta.authSecret as string,
                    'X-Admin-Token': getMyAdminToken(conversationId) ?? ''
                  },
                  body: JSON.stringify({ encryptedMetadata: newEncrypted })
                })
                useConversationStore
                  .getState()
                  .updateConversation(conversationId, { encryptedMetadata: newEncrypted })
                const { emitMetadataUpdated } = await import('@lib/transportClient')
                const { ensureMyPseudonym } = await import('@lib/groupPseudonyms')
                const myPseudoForMeta = await ensureMyPseudonym(conversationId)
                emitMetadataUpdated(
                  conversationId,
                  newEncrypted,
                  conversation.participants
                    .map(getParticipantUserId)
                    .filter((uid) => uid !== useAuthStore.getState().user?.id),
                  myPseudoForMeta ?? useAuthStore.getState().user?.id,
                  getMyAdminToken(conversationId)
                )
                const { sendGroupMetadataNotice } = await import('@lib/groupMetadataEvents')
                await sendGroupMetadataNotice(conversationId).catch((noticeError) =>
                  logger.warn('[T1] Metadata notice after pseudonym rotation failed:', noticeError)
                )
              })
              .catch((e) => logger.warn('[T1] Background pseudonym-map rotation failed:', e))
          }
        } else {
          throw new Error(
            'Security Failure: One or more devices do not support mandatory Post-Quantum encryption. Key rotation aborted.'
          )
        }
      }
      senderState = await getGroupSenderState(conversationId)
    }
  }

  if (!senderState) throw new Error(`No sender key available for conversation ${conversationId}.`)

  const myId = useAuthStore.getState().user?.id
  const myPublicKeyB64 = await getMyPqIdentityKeyB64()

  const sealedPayload = JSON.stringify({
    content: text,
    senderId: myId,
    senderDeviceKey: myPublicKeyB64
  })

  const signingV2Keys = await useAuthStore.getState().getSigningV2KeyPair()
  if (!signingV2Keys) {
    throw new Error('Group messages need the device signingKeyV2 (PQ-only)')
  }

  const result = await groupRatchetEncrypt(
    { CK: senderState.CK, N: senderState.N },
    sealedPayload,
    signingV2Keys.secretKey
  )

  if (messageId && result.mk) {
    await storeMessageKeySecurely(messageId, result.mk)
  }

  const chainId = senderState.chainId
  if (!chainId) {
    throw new Error(
      'Cannot build group message wrapper: sender state lacks chainId (group v2/v3 required)'
    )
  }

  const senderIdForServer = requireGroupSenderIdentity(
    await resolveSenderIdentityForGroup(conversationId),
    conversationId
  )

  const payload = JSON.stringify({
    v: 2,
    header: result.header,
    chainId: chainId,
    ciphertext: sodium.to_base64(result.ciphertext, sodium.base64_variants.URLSAFE_NO_PADDING),
    signature: result.signature,
    sigV: result.signatureVersion,
    senderId: senderIdForServer,
    senderDeviceKey: myPublicKeyB64,
    senderKeyId: sodium.to_base64(
      deriveGroupSenderKeyId(signingV2Keys.publicKey),
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
  })

  await saveGroupSenderState({
    conversationId: conversationId as ConversationId,
    CK: result.state.CK,
    N: result.state.N,
    initialCK: senderState.initialCK,
    chainId: senderState.chainId,
    metadataKey: senderState.metadataKey,
    signingKeyV2:
      senderState.signingKeyV2 ??
      sodium.to_base64(signingV2Keys.publicKey, sodium.base64_variants.URLSAFE_NO_PADDING),
    createdAt: senderState.createdAt || Date.now(),
    messageCount: (senderState.messageCount || 0) + 1,
    lastActivityTime: Date.now(),
    requiresImmediateRotation: senderState.requiresImmediateRotation
  })

  return { ciphertext: payload, mk: result.mk }
}

function groupSenderIdentityError(conversationId: string): Error {
  void reportGroupSenderIdentityMismatch(conversationId)
  return new Error('GROUP_SENDER_IDENTITY_MISMATCH')
}

function assertGroupPlaintextSender(
  plaintext: string,
  verifiedSenderUserId: string | undefined,
  conversationId: string
): void {
  if (groupPlaintextSenderMismatch(plaintext, verifiedSenderUserId)) {
    throw groupSenderIdentityError(conversationId)
  }
}

export async function decryptMessage(
  cipher: string,
  conversationId: string,
  isGroup: boolean,
  sessionId: string | null | undefined,
  messageId?: string,
  options: { persistState?: boolean } = {}
): Promise<DecryptResult> {
  return navigator.locks.request(`ratchet_${conversationId}`, async () => {
    return await doDecryptMessage(cipher, conversationId, isGroup, sessionId, messageId, options)
  })
}

async function doDecryptMessage(
  cipher: string,
  conversationId: string,
  isGroup: boolean,
  sessionId: string | null | undefined,
  messageId?: string,
  _options: { persistState?: boolean } = {}
): Promise<DecryptResult> {
  if (!cipher) return { status: 'success', value: '' }

  const sodium = await getSodiumLib()
  const { worker_crypto_secretbox_xchacha20poly1305_open_easy } = await getWorkerProxy()

  if (messageId) {
    const mk = await retrieveMessageKeySecurely(messageId)
    if (mk) {
      let actualCipher = cipher

      const unwrapCipher = (str: string): string => {
        if (str.trim().startsWith('{')) {
          try {
            const p = JSON.parse(str)
            if (p.ciphertext) return unwrapCipher(p.ciphertext)
          } catch {}
        }
        return str
      }

      actualCipher = unwrapCipher(cipher)

      try {
        const combined = sodium.from_base64(actualCipher, sodium.base64_variants.URLSAFE_NO_PADDING)
        const nonce = combined.slice(0, XCHACHA20_NONCE_BYTES)
        const encrypted = combined.slice(XCHACHA20_NONCE_BYTES)
        const decrypted = await worker_crypto_secretbox_xchacha20poly1305_open_easy(
          encrypted,
          nonce,
          mk
        )
        return { status: 'success', value: sodium.to_string(trimPaddedPlaintext(decrypted)) }
      } catch (_e) {}
    }
  }

  let payloadObj
  try {
    payloadObj = JSON.parse(cipher)
  } catch {}
  const isSenderKeyProtocol =
    payloadObj && payloadObj.signature !== undefined && payloadObj.header !== undefined

  if (isSenderKeyProtocol || isGroup) {
    let senderId = payloadObj && payloadObj.senderId ? payloadObj.senderId : sessionId
    const senderDeviceKey = payloadObj && payloadObj.senderDeviceKey

    let receiverState = null

    receiverState = await findGroupReceiverState(
      conversationId,
      { chainId: (payloadObj && payloadObj.chainId) || undefined },
      senderId || undefined,
      senderDeviceKey || undefined
    )

    if (!receiverState) {
      if (!senderId) {
        return {
          status: 'error',
          error: new Error(
            'Missing senderId for group decryption (Sealed Sender failed to resolve)'
          )
        }
      }
      const unknownEraRef = `${conversationId}_${payloadObj?.chainId || senderDeviceKey || ''}`
      const alreadyRequestedUnknownEra = unknownEraKeyRequested.has(unknownEraRef)
      if (!alreadyRequestedUnknownEra) {
        unknownEraKeyRequested.add(unknownEraRef)
        if (senderId && senderDeviceKey) {
          requestGroupKeyWithTimeout(conversationId, 0, senderId, senderDeviceKey)
        }
      }
      return { status: 'pending', reason: 'waiting_for_key' }
    }

    if (receiverState.senderId && receiverState.senderId !== senderId) {
      senderId = receiverState.senderId
    }

    if (receiverState.senderUserId) {
      const mappedUserId = resolvePseudonymToUserId(conversationId, senderId)
      if (mappedUserId && mappedUserId !== receiverState.senderUserId) {
        logger.error(
          '[Crypto] group message: pseudonym does not belong to the verified sender account'
        )
        return { status: 'error', error: groupSenderIdentityError(conversationId) }
      }
    }

    try {
      const payload = JSON.parse(cipher)
      const { header, ciphertext, signature } = payload
      if (payload.sigV !== 2) {
        return {
          status: 'error',
          error: new Error('Group: signatureVersion is not 2 (old format)')
        }
      }

      const senderUserId = resolvePseudonymToUserId(conversationId, senderId) ?? senderId

      let keyV2ToUse: string | undefined
      {
        keyV2ToUse = receiverState.signingKeyV2
        if (!keyV2ToUse && senderDeviceKey) {
          const resolved = await resolveDeviceSigningKeys(
            conversationId,
            senderDeviceKey,
            senderUserId || undefined
          )
          keyV2ToUse = resolved.signingKeyV2
        }
        if (!keyV2ToUse) {
          const conversation = useConversationStore
            .getState()
            .conversations.find((c) => c.id === conversationId)
          const sender = conversation?.participants.find(
            (p) => getParticipantUserId(p) === senderUserId
          ) as Participant | undefined
          keyV2ToUse = sender?.signingKeyV2 ?? sender?.user?.signingKeyV2 ?? undefined
        }
        if (!keyV2ToUse) {
          return { status: 'error', error: new Error('Missing sender signing key v2') }
        }
      }

      const senderSigningKeyV2Bytes = sodium.from_base64(
        keyV2ToUse,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )

      if (typeof payload.senderKeyId !== 'string') {
        return { status: 'error', error: new Error('Group: senderKeyId is missing (old format)') }
      }
      {
        const claimed = sodium.from_base64(
          payload.senderKeyId,
          sodium.base64_variants.URLSAFE_NO_PADDING
        )
        if (!constantTimeEqual(deriveGroupSenderKeyId(senderSigningKeyV2Bytes), claimed)) {
          return { status: 'error', error: new Error('Group sender key id mismatch') }
        }
      }
      const ciphertextBytes = sodium.from_base64(
        ciphertext,
        sodium.base64_variants.URLSAFE_NO_PADDING
      )

      const { getGroupSkippedKey, deleteGroupSkippedKey, storeGroupSkippedKey } =
        await import('@lib/keychainDb')
      const chainAlias = receiverState.chainId
      if (!chainAlias) {
        return {
          status: 'error',
          error: new Error('Group: receiver state without chainId (old format)')
        }
      }
      let skippedMkB64 = await getGroupSkippedKey(
        conversationId,
        senderId,
        senderDeviceKey,
        header.n,
        chainAlias
      )
      if (!skippedMkB64 && receiverState.skippedKeys) {
        skippedMkB64 = receiverState.skippedKeys[String(header.n)] ?? null
      }

      if (skippedMkB64) {
        const { groupDecryptSkipped } = await getWorkerProxy()
        const result = await groupDecryptSkipped(
          skippedMkB64,
          header.n,
          ciphertextBytes,
          signature,
          senderSigningKeyV2Bytes
        )

        if (messageId) {
          const mkBytes = sodium.from_base64(
            skippedMkB64,
            sodium.base64_variants.URLSAFE_NO_PADDING
          )
          await storeMessageKeySecurely(messageId, mkBytes)
        }

        await deleteGroupSkippedKey(conversationId, senderId, senderDeviceKey, header.n)

        const plaintext = sodium.to_string(result.plaintext)
        assertGroupPlaintextSender(plaintext, receiverState.senderUserId, conversationId)
        return { status: 'success', value: plaintext }
      }

      const { groupRatchetDecrypt } = await getWorkerProxy()
      let result: Awaited<ReturnType<typeof groupRatchetDecrypt>>
      try {
        result = await groupRatchetDecrypt(
          {
            CK: receiverState.CK,
            N: receiverState.N,
            skippedKeys: receiverState.skippedKeys ?? {}
          },
          header,
          ciphertextBytes,
          signature,
          senderSigningKeyV2Bytes
        )
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const eraAnchor = receiverState.eraCK
        const isRatchetAdvanced =
          errMsg.includes('Ratchet Advanced') || errMsg.includes('older than current state')
        if (
          !isRatchetAdvanced ||
          !eraAnchor ||
          eraAnchor === receiverState.CK ||
          header.n >= receiverState.N
        ) {
          throw err
        }
        result = await groupRatchetDecrypt(
          { CK: eraAnchor, N: 0, skippedKeys: {} },
          header,
          ciphertextBytes,
          signature,
          senderSigningKeyV2Bytes
        )
      }

      const chainIdForSkip = chainAlias
      for (const sk of result.skippedKeys) {
        await storeGroupSkippedKey(
          conversationId,
          senderId,
          senderDeviceKey,
          sk.n,
          sk.mk,
          chainIdForSkip
        )
      }

      await saveGroupReceiverState({
        ...receiverState,
        id: receiverState.id,
        conversationId: conversationId as ConversationId,
        senderId: senderId as UserId,
        CK: result.state.CK,
        N: result.state.N,
        skippedKeys: result.state.skippedKeys ?? receiverState.skippedKeys
      })

      if (messageId && result.mk) {
        await storeMessageKeySecurely(messageId, result.mk)
      }

      const localSenderState = await getGroupSenderState(conversationId)
      if (localSenderState) {
        await saveGroupSenderState({
          ...localSenderState,
          lastActivityTime: Date.now()
        })
      }

      const plaintext = sodium.to_string(result.plaintext)
      assertGroupPlaintextSender(plaintext, receiverState.senderUserId, conversationId)
      return { status: 'success', value: plaintext }
    } catch (e: unknown) {
      logger.error(`Group Decryption failed for convo ${conversationId}:`, e)
      return {
        status: 'error',
        error: e instanceof Error ? e : new Error('Failed to decrypt group message')
      }
    }
  } else {
    try {
      let payload
      try {
        payload = JSON.parse(cipher)
      } catch {
        if (!sessionId)
          return {
            status: 'error',
            error: new Error('Cannot decrypt legacy message: Missing session ID.')
          }
        const key = await retrieveSessionKeySecurely(conversationId, sessionId)
        if (!key) {
          const reqKey = `${conversationId}_${sessionId}`
          if (!pendingGroupKeyRequests.has(reqKey)) {
            const timerId = window.setTimeout(() => {
              pendingGroupKeyRequests.delete(reqKey)
              emitSessionKeyRequest(conversationId, sessionId)
            }, 1500)
            pendingGroupKeyRequests.set(reqKey, { attempt: 0, timerId })
          }
          return { status: 'pending', reason: '[Requesting key to decrypt...]' }
        }
        const combined = sodium.from_base64(cipher, sodium.base64_variants.URLSAFE_NO_PADDING)
        const nonce = combined.slice(0, XCHACHA20_NONCE_BYTES)
        const encrypted = combined.slice(XCHACHA20_NONCE_BYTES)
        const decrypted = await worker_crypto_secretbox_xchacha20poly1305_open_easy(
          encrypted,
          nonce,
          key
        )
        return { status: 'success', value: sodium.to_string(decrypted) }
      }

      if (!payload.dr || !payload.ciphertext) {
        if (!sessionId)
          return {
            status: 'error',
            error: new Error('Cannot decrypt legacy message: Missing session ID.')
          }
        const key = await retrieveSessionKeySecurely(conversationId, sessionId)
        if (!key) {
          const reqKey = `${conversationId}_${sessionId}`
          if (!pendingGroupKeyRequests.has(reqKey)) {
            const timerId = window.setTimeout(() => {
              pendingGroupKeyRequests.delete(reqKey)
              emitSessionKeyRequest(conversationId, sessionId)
            }, 1500)
            pendingGroupKeyRequests.set(reqKey, { attempt: 0, timerId })
          }
          return { status: 'pending', reason: '[Requesting key to decrypt...]' }
        }
        const combined = sodium.from_base64(cipher, sodium.base64_variants.URLSAFE_NO_PADDING)
        const nonce = combined.slice(0, XCHACHA20_NONCE_BYTES)
        const encrypted = combined.slice(XCHACHA20_NONCE_BYTES)
        const decrypted = await worker_crypto_secretbox_xchacha20poly1305_open_easy(
          encrypted,
          nonce,
          key
        )
        return { status: 'success', value: sodium.to_string(decrypted) }
      }

      const actualCipher = payload.ciphertext

      if (messageId) {
        const cachedMk = await retrieveMessageKeySecurely(messageId)
        if (cachedMk) {
          const combined = sodium.from_base64(
            actualCipher,
            sodium.base64_variants.URLSAFE_NO_PADDING
          )
          const nonce = combined.slice(0, XCHACHA20_NONCE_BYTES)
          const encrypted = combined.slice(XCHACHA20_NONCE_BYTES)
          try {
            const decrypted = await worker_crypto_secretbox_xchacha20poly1305_open_easy(
              encrypted,
              nonce,
              cachedMk
            )
            return { status: 'success', value: sodium.to_string(trimPaddedPlaintext(decrypted)) }
          } catch (_e) {}
        }
      }

      const spqrHeader = parseSpqrHeader(payload.dr)
      if (!spqrHeader) {
        return { status: 'error', error: new Error('ratchet header is not v2 (old format)') }
      }
      return await decryptSpqrMessage({
        conversationId,
        messageId,
        header: spqrHeader,
        actualCipher
      })
    } catch (e: unknown) {
      logger.error('DR Decryption failed for convo:', conversationId, e)
      return {
        status: 'error',
        error: e instanceof Error ? e : new Error('Failed to decrypt message')
      }
    }
  }
}

async function sealAdminTokenEnvelope(
  adminToken: string,
  theirPqPublicKey: string
): Promise<string> {
  const sodium = await getSodiumLib()
  const sealed = await sealForDevice(
    new TextEncoder().encode(JSON.stringify({ adminToken })),
    sodium.from_base64(theirPqPublicKey, sodium.base64_variants.URLSAFE_NO_PADDING)
  )
  return sodium.to_base64(sealed, sodium.base64_variants.URLSAFE_NO_PADDING)
}

export async function distributeAdminToken(
  conversationId: string,
  targetUserId: string,
  adminToken?: string
): Promise<void> {
  const token = adminToken ?? getMyAdminToken(conversationId)
  if (!token) throw new Error('No admin capability token available to distribute')

  const myIdentityKeyB64 = await getMyPqIdentityKeyB64()

  const bundlesMap = await fetchPreKeyBundles([targetUserId])
  const bundles = bundlesMap[targetUserId] || []
  if (bundles.length === 0) throw new Error(`No prekey bundles for ${targetUserId}`)

  for (const bundle of bundles) {
    if (!bundle.pqIdentityKey) continue
    try {
      const encryptedKey = await sealAdminTokenEnvelope(token, bundle.pqIdentityKey)
      const { transportClient } = await import('@lib/transportClient')
      transportClient.sendEvent('group:fulfilled_key', {
        requesterId: targetUserId,
        conversationId,
        encryptedKey,
        targetDeviceId: bundle.deviceId,
        senderDeviceKey: myIdentityKeyB64,
        adminToken: true,
        adminCapabilityToken: token
      })
    } catch (e) {
      logger.warn(`[RBAC] Failed to seal admin token for device ${bundle.deviceId}:`, e)
    }
  }
}

async function tryReceiveAdminToken(payload: ReceiveKeyPayload): Promise<string | null> {
  if (!(payload as { adminToken?: boolean }).adminToken) return null
  const { conversationId, encryptedKey } = payload
  if (!conversationId || !encryptedKey) return null

  const sodium = await getSodiumLib()
  const { privateKey: pqPrivateKey } = await useAuthStore.getState().getPqEncryptionKeyPair()
  try {
    const sealed = sodium.from_base64(encryptedKey, sodium.base64_variants.URLSAFE_NO_PADDING)
    const opened = await openSealedForDevice(sealed, pqPrivateKey)
    const parsed = JSON.parse(new TextDecoder().decode(opened)) as { adminToken?: string }
    if (!parsed.adminToken) return null
    const { storeMyAdminToken } = await import('@lib/groupPseudonyms')
    storeMyAdminToken(conversationId, parsed.adminToken)
    return parsed.adminToken
  } catch (e) {
    logger.warn('[RBAC] Failed to unseal admin token envelope:', e)
    return null
  }
}

export async function establishSessionFromPreKeyBundle(
  preKeyBundle: PreKeyBundle,
  peerUserId: string
): Promise<{
  sessionKey: Uint8Array
  initiatorCiphertexts: Uint8Array
  otpkId?: number
  identityChanged: boolean
  handshakeVersion: number
  initiatorSigningKeyV2?: string
}> {
  const sodium = await getSodiumLib()
  const { worker_x3dh_v2_initiator } = await getWorkerProxy()

  if (!preKeyBundle.pqIdentityKey || !preKeyBundle.signedPreKey.pqKey) {
    throw new Error('Post-Quantum Handshake Mandatory')
  }

  const { observePeerIdentityKey } = await import('@lib/peerIdentityTrust')
  const observation = await observePeerIdentityKey(peerUserId, preKeyBundle.pqIdentityKey, {
    signingKeyV2: preKeyBundle.signingKeyV2
  })
  const identityChanged = observation.status === 'changed'
  if (identityChanged) {
    logger.warn(
      `[Security] Identity key changed for user ${peerUserId}. Pinned: ${observation.trustedKey.substring(0, 10)}... New: ${observation.pendingKey.substring(0, 10)}...`
    )
    throw new Error('IDENTITY_CHANGED: peer identity key changed and the user has not accepted it')
  }

  const theirPqIdentityKey = sodium.from_base64(
    preKeyBundle.pqIdentityKey,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )
  const theirPqSignedPreKey = sodium.from_base64(
    preKeyBundle.signedPreKey.pqKey,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )

  let theirPqOneTimePreKey: Uint8Array | undefined
  if (!preKeyBundle.oneTimePreKey) {
    scheduleOtpkTopUpCheck()
  } else {
    if (!preKeyBundle.oneTimePreKey.pqKey) {
      throw new Error('Post-Quantum Handshake Mandatory')
    }
    theirPqOneTimePreKey = sodium.from_base64(
      preKeyBundle.oneTimePreKey.pqKey,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
  }

  if (!preKeyBundle.signingKeyV2) {
    throw new Error('X3DH v2 required: peer bundle has no signingKeyV2')
  }
  const signingV2 = await useAuthStore.getState().getSigningV2KeyPair()
  if (!signingV2) {
    throw new Error('X3DH v2 required but the device has no signingKeyV2 key')
  }

  const v2Result = await worker_x3dh_v2_initiator({
    mySigningV2: { publicKey: signingV2.publicKey, secretKey: signingV2.secretKey },
    theirPqIdentityKey: new Uint8Array(theirPqIdentityKey),
    theirPqSignedPreKey: new Uint8Array(theirPqSignedPreKey),
    theirPqOneTimePreKey: theirPqOneTimePreKey ? new Uint8Array(theirPqOneTimePreKey) : undefined
  })

  return {
    sessionKey: v2Result.sessionKey,
    initiatorCiphertexts: v2Result.initiatorCiphertexts,
    otpkId: preKeyBundle.oneTimePreKey?.keyId,
    identityChanged,
    handshakeVersion: 2,
    initiatorSigningKeyV2: sodium.to_base64(
      signingV2.publicKey,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
  }
}

export async function deriveSessionKeyAsRecipient(
  myPqIdentityKeyPair: { publicKey: Uint8Array; privateKey: Uint8Array },
  myPqSignedPreKeyPair: { publicKey: Uint8Array; privateKey: Uint8Array },
  initiatorCiphertextsInput: string | Uint8Array,
  otpkId?: number,
  handshakeVersion?: number,
  initiatorSigningKeyV2?: string
): Promise<Uint8Array> {
  const sodium = await getSodiumLib()

  const initiatorCiphertexts =
    typeof initiatorCiphertextsInput === 'string'
      ? sodium.from_base64(initiatorCiphertextsInput, sodium.base64_variants.URLSAFE_NO_PADDING)
      : initiatorCiphertextsInput

  if (handshakeVersion !== 2) {
    throw new Error('X3DH v2 required: handshake v1 is no longer supported')
  }
  {
    if (!initiatorSigningKeyV2) {
      throw new Error('X3DH v2: initiator verification key (signingKeyV2) is unavailable')
    }
    const theirSigningKeyV2 = sodium.from_base64(
      initiatorSigningKeyV2,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )

    if (otpkId !== undefined) {
      const masterSeed = await getMasterSeedOrThrow()
      try {
        const { worker_x3dh_v2_recipient_regenerate } = await getWorkerProxy()
        const regenerated = await worker_x3dh_v2_recipient_regenerate({
          keyId: otpkId,
          masterSeed,
          myPqIdentityKey: myPqIdentityKeyPair,
          myPqSignedPreKey: myPqSignedPreKeyPair,
          theirSigningKeyV2,
          initiatorCiphertexts
        })
        await deleteOneTimePreKey(otpkId)
        return regenerated
      } catch (e) {
        logger.error('[X3DH v2] Failed to regenerate OTPK:', otpkId, e)
      }
    }

    const { worker_x3dh_v2_recipient } = await getWorkerProxy()
    const sessionKeyV2 = await worker_x3dh_v2_recipient({
      myPqIdentityKey: myPqIdentityKeyPair,
      myPqSignedPreKey: myPqSignedPreKeyPair,
      theirSigningKeyV2,
      initiatorCiphertexts
    })
    if (otpkId !== undefined) {
      await deleteOneTimePreKey(otpkId)
    }
    return sessionKeyV2
  }
}

interface GroupFulfillRequestPayload {
  conversationId: string
  requesterId: string
  requesterPqPublicKey?: string
  requesterDeviceId?: string
}

interface FulfillRequestPayload {
  conversationId: string
  sessionId: string
  requesterId: string
  requesterPqPublicKey: string
}

interface ReceiveKeyPayload {
  conversationId: string
  sessionId?: string
  encryptedKey: string
  type?: 'GROUP_KEY' | 'SESSION_KEY'
  senderId?: string
  senderDeviceKey?: string
  senderSigningKeyV2?: string
  drHeader?: any
  initiatorCiphertextsStr?: string
  initiatorSigningKey?: string
}

export async function fulfillGroupKeyRequest(payload: GroupFulfillRequestPayload): Promise<void> {
  const { conversationId, requesterId, requesterPqPublicKey: requesterPqPublicKeyB64 } = payload
  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) return

  const bundlesMap = await fetchPublicKeys([requesterId])
  const targetDevices = bundlesMap[requesterId] || []

  const isMatched =
    !requesterPqPublicKeyB64 ||
    targetDevices.some(
      (d) => d.pqIdentityKey === requesterPqPublicKeyB64 || d.deviceId === payload.requesterDeviceId
    )
  if (!isMatched && targetDevices.length > 0) {
    logger.warn(
      'Group key fulfillment: Provided keys do not perfectly match registered device keys. Bypassing strict validation as requester is a valid participant.'
    )
  }

  const senderState = await getGroupSenderState(conversationId)
  if (!senderState) return

  const targets = targetDevices
    .filter((d) => !!d.pqIdentityKey)
    .map((d) => ({
      userId: requesterId,
      deviceId: d.deviceId,
      pqIdentityKey: d.pqIdentityKey
    }))
  await sendGroupSenderKeyDistribution(conversationId, senderState, targets, {
    forcePairwiseUserIds: new Set([requesterId])
  })
}

export async function fulfillKeyRequest(payload: FulfillRequestPayload): Promise<void> {
  const {
    conversationId,
    sessionId,
    requesterId,
    requesterPqPublicKey: requesterPqPublicKeyB64
  } = payload
  const key = await retrieveSessionKeySecurely(conversationId, sessionId)
  if (!key) return

  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) return
  const requester = conversation.participants.find((p) => getParticipantUserId(p) === requesterId)
  if (!requester) return

  const userObj = requester.user || requester
  const targetDevices = userObj.devices || requester.devices || []

  const isMatched = targetDevices.some((d) => d.pqPublicKey === requesterPqPublicKeyB64)
  if (!isMatched) {
    logger.warn(
      'Session key fulfillment: Provided keys do not match any registered device keys for requester. Aborting.'
    )
    return
  }

  const sodium = await getSodiumLib()

  if (!requesterPqPublicKeyB64) return
  const requesterPqPublicKey = sodium.from_base64(
    requesterPqPublicKeyB64,
    sodium.base64_variants.URLSAFE_NO_PADDING
  )

  const encryptedKeyForRequester = await sealForDevice(key, requesterPqPublicKey)

  emitSessionKeyFulfillment({
    requesterId,
    conversationId,
    sessionId,
    encryptedKey: sodium.to_base64(
      encryptedKeyForRequester,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
  })
}

export async function storeReceivedSessionKey(payload: ReceiveKeyPayload): Promise<void> {
  if (!payload || typeof payload !== 'object') return
  const {
    conversationId,
    sessionId,
    encryptedKey,
    type,
    senderId,
    senderDeviceKey,
    drHeader,
    initiatorCiphertextsStr,
    initiatorSigningKey
  } = payload
  const senderSigningKeyV2 = payload.senderSigningKeyV2

  if (encryptedKey === 'dummy' || (sessionId && sessionId.startsWith('dummy'))) {
    logger.warn('🛡️ [Crypto] BLOCKED A DUMMY KEY FROM THE SERVER!', { conversationId, sessionId })
    return
  }

  if (type === 'GROUP_KEY') {
    if (!senderId) {
      logger.error('Received GROUP_KEY but missing senderId. Cannot store key.')
      return
    }

    const myId = useAuthStore.getState().user?.id
    const senderUserId = resolvePseudonymToUserId(conversationId, senderId) ?? senderId
    if (senderDeviceKey) {
      const myDeviceKeyB64 = await getMyPqIdentityKeyB64()
      if (senderDeviceKey === myDeviceKeyB64) {
        logger.debug(
          `[storeReceivedSessionKey] Skipping own-device GROUP_KEY distribution for conv=${conversationId}`
        )
        return
      }
    } else if (senderUserId === myId) {
      logger.debug(
        `[storeReceivedSessionKey] Skipping own GROUP_KEY distribution for conv=${conversationId}`
      )
      return
    }

    const adminReceived = await tryReceiveAdminToken(payload)
    if (adminReceived) return

    logger.debug(
      `[storeReceivedSessionKey] conv=${conversationId} senderId=${senderId} senderDeviceKey=${senderDeviceKey} encryptedKeyLen=${encryptedKey?.length}`
    )

    const reqKey = senderDeviceKey
      ? `${conversationId}_${senderId}_${senderDeviceKey}`
      : conversationId
    const pendingRequest =
      pendingGroupKeyRequests.get(reqKey) || pendingGroupKeyRequests.get(conversationId)
    if (pendingRequest) {
      clearTimeout(pendingRequest.timerId)
      pendingGroupKeyRequests.delete(reqKey)
      pendingGroupKeyRequests.delete(conversationId)
    }

    try {
      const distribution = await handleGroupKeyDistribution(
        conversationId,
        encryptedKey,
        senderId,
        senderDeviceKey,
        drHeader,
        senderSigningKeyV2
      )
      const incomingChainId = distribution?.chainId

      let metadataDecrypted = false
      await (async () => {
        const { useConversationStore } = await import('@store/conversation')
        const conv = useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
        if (conv?.isGroup) {
          if (!conv.encryptedMetadata) {
            try {
              const { fetchConversationMetadata } = await import('@lib/conversationAuth')
              const serverConv: any = await fetchConversationMetadata(conversationId)
              if (serverConv?.encryptedMetadata) {
                await useConversationStore.getState().updateConversation(conversationId, {
                  encryptedMetadata: serverConv.encryptedMetadata
                })
                metadataDecrypted = useConversationStore
                  .getState()
                  .conversations.find((c) => c.id === conversationId)?.decryptedMetadata
                  ? true
                  : false
              }
            } catch (e) {
              logger.warn(`[storeReceivedSK] Failed to fetch conversation ${conversationId}`, e)
            }
          } else if (!conv.decryptedMetadata) {
            await useConversationStore.getState().addOrUpdateConversation(conv)
            metadataDecrypted = useConversationStore
              .getState()
              .conversations.find((c) => c.id === conversationId)?.decryptedMetadata
              ? true
              : false
          } else {
            metadataDecrypted = true
            if (incomingChainId && !distribution?.replay) {
              try {
                const localChainId = JSON.parse(conv.encryptedMetadata)?.chainId
                if (localChainId !== incomingChainId) {
                  const { fetchConversationMetadata } = await import('@lib/conversationAuth')
                  const serverConv: any = await fetchConversationMetadata(conversationId)
                  if (serverConv?.encryptedMetadata) {
                    await useConversationStore.getState().updateConversation(conversationId, {
                      encryptedMetadata: serverConv.encryptedMetadata
                    })
                    metadataDecrypted = useConversationStore
                      .getState()
                      .conversations.find((c) => c.id === conversationId)?.decryptedMetadata
                      ? true
                      : false
                  }
                }
              } catch (e) {
                logger.warn(
                  `[storeReceivedSK] Failed to refresh metadata for conv ${conversationId}`,
                  e
                )
              }
            }
          }
        }
      })()

      if (metadataDecrypted) {
        import('@store/message').then(({ useMessageStore }) => {
          useMessageStore.getState().reDecryptPendingMessages(conversationId)
        })
      }
    } catch (e) {
      logger.error('[Crypto] Group key distribution failed:', e)
      const authStore = useAuthStore.getState()
      const myId = authStore.user?.id
      if (senderId && myId !== senderUserId) {
        import('@lib/transportClient').then(({ emitGroupKeyRequest }) => {
          emitGroupKeyRequest(conversationId, senderId, senderDeviceKey).catch(() => {})
        })
      }
      throw new Error('DECRYPTION_FAILED')
    }
  } else if (sessionId) {
    let newSessionKey: Uint8Array | undefined

    if (encryptedKey.startsWith('{') && encryptedKey.includes('"x3dh":true')) {
      try {
        const metadata = JSON.parse(encryptedKey)
        if (metadata.x3dh && initiatorCiphertextsStr && initiatorSigningKey) {
          if (metadata.handshakeVersion === 2 && metadata.initiatorSigningKeyV2) {
            const myIdForV2 = useAuthStore.getState().user?.id
            const convForV2 = useConversationStore
              .getState()
              .conversations.find((c) => c.id === conversationId)
            const peerIdForV2 =
              convForV2?.participants.find((p) => getParticipantUserId(p) !== myIdForV2)?.userId ||
              senderId
            if (peerIdForV2) {
              const peerBundle = await fetchPreKeyBundle(peerIdForV2)
              if (
                peerBundle.signingKeyV2 &&
                peerBundle.signingKeyV2 !== metadata.initiatorSigningKeyV2
              ) {
                throw new Error(
                  'X3DH v2: initiator verification key does not match the peer bundle'
                )
              }
            }
          }
          const { getPqEncryptionKeyPair, getPqSignedPreKeyPair } = useAuthStore.getState()
          const myPqIdentityKeyPair = await getPqEncryptionKeyPair()
          const myPqSignedPreKeyPair = await getPqSignedPreKeyPair()

          newSessionKey = await deriveSessionKeyAsRecipient(
            myPqIdentityKeyPair,
            myPqSignedPreKeyPair,
            initiatorCiphertextsStr,
            metadata.otpkId,
            metadata.handshakeVersion,
            metadata.initiatorSigningKeyV2
          )
        } else {
          throw new Error('Invalid X3DH payload')
        }
      } catch (e) {
        logger.error('X3DH v2 derivation failed (no legacy fallback):', e)
        return
      }
    } else {
      logger.warn('[Crypto] Session key is not an X3DH v2 payload — ignored (PQ-only).')
      return
    }

    if (newSessionKey) {
      await storeSessionKeySecurely(conversationId, sessionId, newSessionKey)

      const reqKey = `${conversationId}_${sessionId}`
      const pendingRequest = pendingGroupKeyRequests.get(reqKey)
      if (pendingRequest) {
        clearTimeout(pendingRequest.timerId)
        pendingGroupKeyRequests.delete(reqKey)
      }

      import('@store/message').then(({ useMessageStore }) => {
        useMessageStore.getState().reDecryptPendingMessages(conversationId)
      })
    }
  }
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer
  }
  return bytes.slice().buffer
}

function assertZeroBytes(bytes: Uint8Array, label: string): void {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) throw new Error(`File decryption failed: ${label}`)
  }
}

async function encryptFileStreaming(blob: Blob): Promise<{ encryptedBlob: Blob; key: string }> {
  const sodium = await getSodiumLib()
  const { worker_file_encrypt_begin, worker_file_encrypt_push, worker_file_encrypt_abort } =
    await getWorkerProxy()
  const { createOpfsBlobWriter } = await import('@lib/opfsStorage')

  const session = await worker_file_encrypt_begin()
  const writer = await createOpfsBlobWriter('enc')
  const parts: Blob[] = []
  try {
    const writeChunk = async (bytes: Uint8Array) => {
      if (writer) await writer.write(bytes)
      else parts.push(new Blob([exactArrayBuffer(bytes)]))
    }

    await writeChunk(session.header)

    const paddedSize = paddedPlaintextSize(blob.size)
    const totalChunks = Math.max(1, Math.ceil(paddedSize / FILE_CRYPTO_CHUNK_BYTES))
    const sizeHeader = new Uint8Array(FILE_CRYPTO_SIZE_HEADER_BYTES)
    new DataView(sizeHeader.buffer).setUint32(0, blob.size, false)
    let fileOffset = 0

    for (let i = 0; i < totalChunks; i += 1) {
      const start = i * FILE_CRYPTO_CHUNK_BYTES
      const chunkLength = Math.min(FILE_CRYPTO_CHUNK_BYTES, paddedSize - start)
      const chunk = new Uint8Array(chunkLength)
      let position = 0
      if (i === 0) {
        chunk.set(sizeHeader, 0)
        position = FILE_CRYPTO_SIZE_HEADER_BYTES
      }
      const copyLength = Math.min(blob.size - fileOffset, chunkLength - position)
      if (copyLength > 0) {
        const bytes = new Uint8Array(
          await blob.slice(fileOffset, fileOffset + copyLength).arrayBuffer()
        )
        if (bytes.length !== copyLength) throw new Error('File read failed: unexpected EOF')
        chunk.set(bytes, position)
        fileOffset += copyLength
      }
      const encrypted = await worker_file_encrypt_push(
        session.sessionId,
        chunk,
        i === totalChunks - 1
      )
      await writeChunk(encrypted)
    }

    const key = sodium.to_base64(session.key, sodium.base64_variants.URLSAFE_NO_PADDING)
    sodium.memzero(session.key)
    const encryptedBlob = writer
      ? await writer.close()
      : new Blob(parts, { type: 'application/octet-stream' })
    return { encryptedBlob, key }
  } catch (error) {
    await worker_file_encrypt_abort(session.sessionId).catch(() => {})
    if (writer) await writer.abort().catch(() => {})
    throw error
  }
}

export async function encryptFile(blob: Blob): Promise<{ encryptedBlob: Blob; key: string }> {
  return encryptFileStreaming(blob)
}

export async function encryptFileViaWorker(
  blob: Blob
): Promise<{ encryptedBlob: Blob; key: string }> {
  return encryptFileStreaming(blob)
}

export async function decryptFile(
  encryptedBlob: Blob,
  keyB64: string,
  originalType: string,
  options: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {}
): Promise<Blob> {
  const sodium = await getSodiumLib()
  const { worker_file_decrypt_begin, worker_file_decrypt_push, worker_file_decrypt_abort } =
    await getWorkerProxy()

  if (encryptedBlob.size <= FILE_CRYPTO_HEADER_BYTES) {
    throw new Error('File decryption failed: Invalid or missing ciphertext')
  }
  const header = new Uint8Array(
    await encryptedBlob.slice(0, FILE_CRYPTO_HEADER_BYTES).arrayBuffer()
  )
  if (header.length !== FILE_CRYPTO_HEADER_BYTES) {
    throw new Error('File decryption failed: Invalid or missing ciphertext')
  }

  const keyBytes = sodium.from_base64(keyB64, sodium.base64_variants.URLSAFE_NO_PADDING)
  const sessionId = await worker_file_decrypt_begin(header, keyBytes)
  sodium.memzero(keyBytes)
  let writer: OpfsBlobWriter | null = null
  let trackTemp: ((alias: Blob, source: Blob) => void) | null = null
  let writerInitialized = false
  const parts: Blob[] = []

  try {
    const writeChunk = async (bytes: Uint8Array) => {
      if (bytes.length === 0) return
      if (writer) await writer.write(bytes)
      else parts.push(new Blob([exactArrayBuffer(bytes)]))
    }

    const cipherChunkSize = FILE_CRYPTO_CHUNK_BYTES + FILE_CRYPTO_ABYTES
    let offset = FILE_CRYPTO_HEADER_BYTES
    let declaredSize: number | null = null
    let totalPlaintext = 0
    let written = 0
    let sawFinal = false

    while (offset < encryptedBlob.size) {
      if (options.signal?.aborted) {
        const abort = new Error('Decrypt aborted')
        abort.name = 'AbortError'
        throw abort
      }
      const end = Math.min(offset + cipherChunkSize, encryptedBlob.size)
      const ciphertext = new Uint8Array(await encryptedBlob.slice(offset, end).arrayBuffer())
      offset = end
      options.onProgress?.(offset, encryptedBlob.size)
      const { plaintext, final } = await worker_file_decrypt_push(sessionId, ciphertext)
      totalPlaintext += plaintext.length
      let bytes = plaintext
      if (declaredSize === null) {
        if (bytes.length < FILE_CRYPTO_SIZE_HEADER_BYTES) {
          throw new Error('File decryption failed: Invalid size header')
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, FILE_CRYPTO_SIZE_HEADER_BYTES)
        declaredSize = view.getUint32(0, false)
        bytes = bytes.subarray(FILE_CRYPTO_SIZE_HEADER_BYTES)
        if (declaredSize > LIMITS.FILE_UPLOAD.FREE) {
          throw new Error('File decryption failed: Declared size exceeds limit')
        }
      }
      if (!writerInitialized) {
        writerInitialized = true
        const opfs = await import('@lib/opfsStorage')
        trackTemp = opfs.trackOpfsTempBlob
        if (declaredSize > AUTO_DECRYPT_MAX_BYTES) {
          writer = await opfs.createOpfsBlobWriter('dec')
        }
      }
      const remaining = declaredSize - written
      const take = remaining > 0 ? Math.min(remaining, bytes.length) : 0
      if (take > 0) {
        await writeChunk(bytes.subarray(0, take))
        written += take
      }
      if (take < bytes.length) {
        assertZeroBytes(bytes.subarray(take), 'Invalid padding')
      }
      if (final) {
        sawFinal = true
        if (offset < encryptedBlob.size) {
          throw new Error('File decryption failed: Trailing data')
        }
        break
      }
    }

    if (!sawFinal) throw new Error('File truncation detected: Missing TAG_FINAL')
    if (declaredSize === null) throw new Error('File decryption failed: Invalid size header')
    if (written !== declaredSize) throw new Error('File decryption failed: Size mismatch')
    if (totalPlaintext !== paddedPlaintextSize(declaredSize)) {
      throw new Error('File decryption failed: Invalid padding size')
    }

    const decrypted = writer ? await writer.close() : new Blob(parts)
    if (decrypted.type === originalType) return decrypted
    const result = new Blob([decrypted], { type: originalType })
    if (writer) trackTemp?.(result, decrypted)
    return result
  } catch (error) {
    await worker_file_decrypt_abort(sessionId).catch(() => {})
    if (writer) await writer.abort().catch(() => {})
    throw error
  }
}

export async function generateSafetyNumber(
  myPublicKey: Uint8Array,
  theirPublicKey: Uint8Array
): Promise<string> {
  const { generateSafetyNumber } = await getWorkerProxy()
  return generateSafetyNumber(myPublicKey, theirPublicKey)
}

export async function forceRotateGroupSenderKey(conversationId: string) {
  try {
    const { deleteGroupSenderState } = await import('../lib/keychainDb')
    await deleteGroupSenderState(conversationId)
  } catch (e) {
    logger.error('Failed to rotate group key:', e)
  }
}
