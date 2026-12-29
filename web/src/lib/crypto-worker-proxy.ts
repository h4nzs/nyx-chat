// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import CryptoWorker from '../workers/crypto.worker.ts?worker'
import KdfWorker from '../workers/kdf.worker.ts?worker'
import type { DoubleRatchetState } from '@nyx/shared'
import type {
  CryptoBuffer,
  SodiumKeyPair,
  GroupRatchetState,
  GroupRatchetHeader,
  DoubleRatchetHeader
} from '../types/crypto-common'
const uuidv4 = () => crypto.randomUUID()

let cryptoWorker: Worker | null = null
let kdfWorker: Worker | null = null

const KDF_OPS = new Set([
  'DERIVE_KEY',
  'registerAndGenerateKeys',
  'retrievePrivateKeys',
  'getRecoveryPhrase',
  'restoreFromPhrase',
  'recoverAccountWithSignature',
  'hashUsername',
  'panic_hash',
  'minePoW',
  'reEncryptBundleFromMasterKey'
])

function asBuffer(buffer: CryptoBuffer): Uint8Array {
  return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
}

function asU8(value: unknown): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer)
}

interface PendingRequest {
  resolve: (val: unknown) => void
  reject: (err: unknown) => void
  startedAt: number
  type: string
  timeoutId?: ReturnType<typeof setTimeout>
}
const pendingRequests = new Map<string, PendingRequest>()

function handleWorkerMessage(e: MessageEvent) {
  const { id, success, result, error } = e.data
  const pending = pendingRequests.get(id)
  if (!pending) return
  const { resolve, reject, startedAt, type, timeoutId } = pending
  if (timeoutId) clearTimeout(timeoutId)
  if (import.meta.env.DEV) {
    const duration = performance.now() - startedAt
    if (duration > 50) {
      logger.debug(`[perf:crypto] ${type} roundtrip ${duration.toFixed(1)}ms`)
    }
  }
  if (success) resolve(result)
  else reject(new Error(error))
  pendingRequests.delete(id)
}

function getCryptoWorker(): Worker {
  if (!cryptoWorker) {
    cryptoWorker = new CryptoWorker()
    cryptoWorker.onmessage = handleWorkerMessage
  }
  return cryptoWorker
}

function getKdfWorker(): Worker {
  if (!kdfWorker) {
    kdfWorker = new KdfWorker()
    kdfWorker.onmessage = handleWorkerMessage
  }
  return kdfWorker
}

const DEFAULT_TIMEOUT_MS = 120000

function sendToWorker<T>(
  type: string,
  payload: unknown,
  transfer?: Transferable[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = uuidv4()
    const timeoutId = setTimeout(() => {
      pendingRequests.delete(id)
      reject(new Error(`Crypto worker timeout for ${type} after ${timeoutMs}ms`))
    }, timeoutMs)
    pendingRequests.set(id, {
      resolve: resolve as (val: unknown) => void,
      reject,
      startedAt: performance.now(),
      type,
      timeoutId
    })
    const target = KDF_OPS.has(type) ? getKdfWorker() : getCryptoWorker()
    target.postMessage({ id, type, payload }, transfer || [])
  })
}

export const deriveKeyFromPassword = async (
  password: string,
  salt: CryptoBuffer
): Promise<Uint8Array> => {
  const result = await sendToWorker<Uint8Array>('DERIVE_KEY', { password, salt: asBuffer(salt) })
  return new Uint8Array(result)
}

export const encryptWithKey = async (keyBytes: CryptoBuffer, data: unknown): Promise<string> => {
  return sendToWorker<string>('ENCRYPT_DATA', { keyBytes: asBuffer(keyBytes), data })
}

export const decryptWithKey = async (
  keyBytes: CryptoBuffer,
  encryptedString: string
): Promise<unknown> => {
  return sendToWorker<unknown>('DECRYPT_DATA', { keyBytes: asBuffer(keyBytes), encryptedString })
}

export type RetrievedKeys = {
  pqEncryption: Uint8Array
  pqSignedPreKey: Uint8Array
  signingV2: Uint8Array
  masterSeed?: Uint8Array
}
export type RetrieveKeysResult =
  | { success: true; keys: RetrievedKeys }
  | {
      success: false
      reason:
        | 'incorrect_password'
        | 'incomplete_bundle'
        | 'keys_not_found'
        | 'decryption_failed'
        | 'app_secret_missing'
    }

export async function getRecoveryPhrase(
  encryptedDataStr: string,
  password: string
): Promise<string> {
  return sendToWorker('getRecoveryPhrase', { encryptedDataStr, password })
}

export async function registerAndGenerateKeys(password: string): Promise<{
  pqEncryptionPublicKeyB64: string
  pqSignedPreKeyPublicKeyB64: string
  signingPublicKeyV2B64: string
  encryptedPrivateKeys: string
  phrase: string
  keys?: RetrievedKeys
}> {
  const result = await sendToWorker<{
    pqEncryptionPublicKeyB64: string
    pqSignedPreKeyPublicKeyB64: string
    signingPublicKeyV2B64: string
    encryptedPrivateKeys: string
    phrase: string
    keys?: {
      pqEncryption: CryptoBuffer
      pqSignedPreKey: CryptoBuffer
      signingV2: CryptoBuffer
      masterSeed?: CryptoBuffer
    }
  }>('registerAndGenerateKeys', { password })
  return {
    pqEncryptionPublicKeyB64: result.pqEncryptionPublicKeyB64,
    pqSignedPreKeyPublicKeyB64: result.pqSignedPreKeyPublicKeyB64,
    signingPublicKeyV2B64: result.signingPublicKeyV2B64,
    encryptedPrivateKeys: result.encryptedPrivateKeys,
    phrase: result.phrase,
    ...(result.keys
      ? {
          keys: {
            pqEncryption: asU8(result.keys.pqEncryption),
            pqSignedPreKey: asU8(result.keys.pqSignedPreKey),
            signingV2: asU8(result.keys.signingV2),
            ...(result.keys.masterSeed ? { masterSeed: asU8(result.keys.masterSeed) } : {})
          }
        }
      : {})
  }
}

export async function generateNewKeys(password: string): Promise<{
  pqEncryptionPublicKeyB64: string
  pqSignedPreKeyPublicKeyB64: string
  signingPublicKeyV2B64: string
  encryptedPrivateKeys: string
}> {
  const {
    pqEncryptionPublicKeyB64,
    pqSignedPreKeyPublicKeyB64,
    signingPublicKeyV2B64,
    encryptedPrivateKeys
  } = await sendToWorker<{
    pqEncryptionPublicKeyB64: string
    pqSignedPreKeyPublicKeyB64: string
    signingPublicKeyV2B64: string
    encryptedPrivateKeys: string
    phrase: string
  }>('registerAndGenerateKeys', { password })
  return {
    pqEncryptionPublicKeyB64,
    pqSignedPreKeyPublicKeyB64,
    signingPublicKeyV2B64,
    encryptedPrivateKeys
  }
}

type WorkerKeysResult = {
  pqEncryption: CryptoBuffer
  pqSignedPreKey: CryptoBuffer
  signingV2: CryptoBuffer
  masterSeed?: CryptoBuffer
}

function convertWorkerKeys(keys: WorkerKeysResult | undefined): RetrievedKeys | undefined {
  if (!keys) return undefined
  return {
    pqEncryption: asU8(keys.pqEncryption),
    pqSignedPreKey: asU8(keys.pqSignedPreKey),
    signingV2: asU8(keys.signingV2),
    ...(keys.masterSeed ? { masterSeed: asU8(keys.masterSeed) } : {})
  }
}

export async function restoreFromPhrase(
  phrase: string,
  password: string
): Promise<{
  pqEncryptionPublicKeyB64: string
  pqSignedPreKeyPublicKeyB64: string
  signingPublicKeyV2B64: string
  encryptedPrivateKeys: string
  keys?: RetrievedKeys
}> {
  const result = await sendToWorker<{
    pqEncryptionPublicKeyB64: string
    pqSignedPreKeyPublicKeyB64: string
    signingPublicKeyV2B64: string
    encryptedPrivateKeys: string
    keys?: WorkerKeysResult
  }>('restoreFromPhrase', { phrase, password })
  return { ...result, keys: convertWorkerKeys(result.keys) }
}

export async function recoverAccountWithSignature(
  phrase: string,
  newPassword: string,
  identifier: string,
  timestamp: number,
  nonce: string
): Promise<{
  pqEncryptionPublicKeyB64: string
  pqSignedPreKeyPublicKeyB64: string
  signingPublicKeyV2B64: string
  encryptedPrivateKeys: string
  signatureV2B64: string
  keys?: RetrievedKeys
}> {
  const result = await sendToWorker<{
    pqEncryptionPublicKeyB64: string
    pqSignedPreKeyPublicKeyB64: string
    signingPublicKeyV2B64: string
    encryptedPrivateKeys: string
    signatureV2B64: string
    keys?: WorkerKeysResult
  }>('recoverAccountWithSignature', {
    phrase,
    newPassword,
    identifier,
    timestamp,
    nonce
  })
  return { ...result, keys: convertWorkerKeys(result.keys) }
}

export async function encryptProfile(
  profileJsonString: string,
  profileKeyB64: string
): Promise<string> {
  return sendToWorker('encryptProfile', { profileJsonString, profileKeyB64 })
}

export async function decryptProfile(
  encryptedProfileB64: string,
  profileKeyB64: string
): Promise<string> {
  return sendToWorker('decryptProfile', { encryptedProfileB64, profileKeyB64 })
}

export async function generateProfileKey(): Promise<string> {
  return sendToWorker('generateProfileKey', {})
}

export async function minePoW(
  salt: string,
  difficulty: number
): Promise<{ nonce: number; hash: string }> {
  return sendToWorker('minePoW', { salt, difficulty }, undefined, 300000)
}

const usernameHashCache = new Map<string, string>()
const usernameHashInflight = new Map<string, Promise<string>>()
const USERNAME_HASH_CACHE_MAX = 32

export async function hashUsername(username: string): Promise<string> {
  const key = username.toLowerCase()
  const cached = usernameHashCache.get(key)
  if (cached) {
    usernameHashCache.delete(key)
    usernameHashCache.set(key, cached)
    return cached
  }
  const active = usernameHashInflight.get(key)
  if (active) return active
  const task = sendToWorker<string>('hashUsername', { username }).then(
    (hash) => {
      usernameHashCache.set(key, hash)
      if (usernameHashCache.size > USERNAME_HASH_CACHE_MAX) {
        const oldest = usernameHashCache.keys().next().value
        if (oldest !== undefined) usernameHashCache.delete(oldest)
      }
      return hash
    },
    (error) => {
      throw error
    }
  )
  const cleanup = () => {
    if (usernameHashInflight.get(key) === task) usernameHashInflight.delete(key)
  }
  task.then(cleanup, cleanup)
  usernameHashInflight.set(key, task)
  return task
}

export async function reEncryptBundleFromMasterKey(
  masterKey: Uint8Array,
  newPassword: string
): Promise<{
  encryptedPrivateKeys: string
  pqEncryptionPublicKeyB64: string
  pqSignedPreKeyPublicKeyB64: string
  signingPublicKeyV2B64: string
}> {
  return sendToWorker('reEncryptBundleFromMasterKey', {
    masterKey: asBuffer(masterKey),
    newPassword
  })
}

export async function retrievePrivateKeys(
  encryptedDataStr: string,
  password: string
): Promise<RetrieveKeysResult> {
  const result = await sendToWorker<RetrieveKeysResult>('retrievePrivateKeys', {
    encryptedDataStr,
    password
  })
  if (result.success) {
    return {
      ...result,
      keys: {
        pqEncryption: new Uint8Array(result.keys.pqEncryption),
        pqSignedPreKey: new Uint8Array(result.keys.pqSignedPreKey),
        signingV2: new Uint8Array(result.keys.signingV2),
        masterSeed: result.keys.masterSeed ? new Uint8Array(result.keys.masterSeed) : undefined
      }
    }
  }
  return result
}

export async function generateSafetyNumber(
  myPublicKey: Uint8Array,
  theirPublicKey: Uint8Array
): Promise<string> {
  return sendToWorker('generateSafetyNumber', {
    myPublicKey: asBuffer(myPublicKey),
    theirPublicKey: asBuffer(theirPublicKey)
  })
}

export function worker_generate_random_key(): Promise<Uint8Array> {
  return sendToWorker('generate_random_key', {})
}

export async function workerMlDsaKeygen(
  seed: Uint8Array
): Promise<{ publicKey: Uint8Array; secretKey: Uint8Array }> {
  const result = await sendToWorker<{ publicKey: Uint8Array; secretKey: Uint8Array }>(
    'ml_dsa_keygen',
    { seed: asBuffer(seed) }
  )
  return { publicKey: asU8(result.publicKey), secretKey: asU8(result.secretKey) }
}

export async function workerMlDsaGetPublicKey(secretKey: Uint8Array): Promise<Uint8Array> {
  const result = await sendToWorker<{ publicKey: Uint8Array }>('ml_dsa_get_public_key', {
    secretKey: asBuffer(secretKey)
  })
  return asU8(result.publicKey)
}

export async function workerMlDsaSign(
  message: Uint8Array,
  secretKey: Uint8Array,
  domain?: string
): Promise<Uint8Array> {
  const result = await sendToWorker<{ signature: Uint8Array }>('ml_dsa_sign', {
    message: asBuffer(message),
    secretKey: asBuffer(secretKey),
    domain
  })
  return asU8(result.signature)
}

export async function workerMlDsaVerify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
  domain?: string
): Promise<boolean> {
  const result = await sendToWorker<{ valid: boolean }>('ml_dsa_verify', {
    signature: asBuffer(signature),
    message: asBuffer(message),
    publicKey: asBuffer(publicKey),
    domain
  })
  return result.valid
}

export function worker_crypto_secretbox_xchacha20poly1305_easy(
  message: string | CryptoBuffer,
  nonce: CryptoBuffer,
  key: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('crypto_secretbox_xchacha20poly1305_easy', {
    message: typeof message === 'string' ? message : asBuffer(message),
    nonce: asBuffer(nonce),
    key: asBuffer(key)
  })
}

export function worker_crypto_secretbox_xchacha20poly1305_open_easy(
  ciphertext: CryptoBuffer,
  nonce: CryptoBuffer,
  key: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('crypto_secretbox_xchacha20poly1305_open_easy', {
    ciphertext: asBuffer(ciphertext),
    nonce: asBuffer(nonce),
    key: asBuffer(key)
  })
}

export function worker_pq_box_seal_v2(
  message: CryptoBuffer | string,
  pqPublicKey: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('pq_box_seal_v2', {
    message: typeof message === 'string' ? message : asBuffer(message),
    pqPublicKey: asBuffer(pqPublicKey)
  })
}

export function worker_pq_box_seal_v2_open(
  combinedPayload: CryptoBuffer,
  pqPrivateKey: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('pq_box_seal_v2_open', {
    combinedPayload: asBuffer(combinedPayload),
    pqPrivateKey: asBuffer(pqPrivateKey)
  })
}

export function worker_x3dh_v2_initiator(payload: {
  mySigningV2: { publicKey: CryptoBuffer; secretKey: CryptoBuffer }
  theirPqIdentityKey: CryptoBuffer
  theirPqSignedPreKey: CryptoBuffer
  theirPqOneTimePreKey?: CryptoBuffer
}): Promise<{ sessionKey: Uint8Array; initiatorCiphertexts: Uint8Array }> {
  return sendToWorker<{ sessionKey: ArrayBuffer; initiatorCiphertexts: ArrayBuffer }>(
    'x3dh_v2_initiator',
    {
      mySigningV2: {
        publicKey: asBuffer(payload.mySigningV2.publicKey),
        secretKey: asBuffer(payload.mySigningV2.secretKey)
      },
      theirPqIdentityKey: asBuffer(payload.theirPqIdentityKey),
      theirPqSignedPreKey: asBuffer(payload.theirPqSignedPreKey),
      theirPqOneTimePreKey: payload.theirPqOneTimePreKey
        ? asBuffer(payload.theirPqOneTimePreKey)
        : undefined
    }
  ).then((res) => ({
    sessionKey: asU8(res.sessionKey),
    initiatorCiphertexts: asU8(res.initiatorCiphertexts)
  }))
}

export function worker_x3dh_v2_recipient(payload: {
  myPqIdentityKey: { publicKey: CryptoBuffer; privateKey: CryptoBuffer }
  myPqSignedPreKey: SodiumKeyPair
  theirSigningKeyV2: CryptoBuffer
  initiatorCiphertexts: Uint8Array
  myPqOneTimePreKey?: CryptoBuffer
}): Promise<Uint8Array> {
  const transfer: Transferable[] = [payload.initiatorCiphertexts.buffer]

  return sendToWorker<ArrayBuffer>(
    'x3dh_v2_recipient',
    {
      myPqIdentityKey: {
        publicKey: asBuffer(payload.myPqIdentityKey.publicKey),
        privateKey: asBuffer(payload.myPqIdentityKey.privateKey)
      },
      myPqSignedPreKey: { privateKey: asBuffer(payload.myPqSignedPreKey.privateKey) },
      theirSigningKeyV2: asBuffer(payload.theirSigningKeyV2),
      initiatorCiphertexts: payload.initiatorCiphertexts,
      myPqOneTimePreKey: payload.myPqOneTimePreKey ? asBuffer(payload.myPqOneTimePreKey) : undefined
    },
    transfer
  ).then((res) => new Uint8Array(res))
}

export function worker_x3dh_v2_recipient_regenerate(payload: {
  keyId: number
  masterSeed: CryptoBuffer
  myPqIdentityKey: { publicKey: Uint8Array; privateKey: Uint8Array }
  myPqSignedPreKey: { privateKey: Uint8Array }
  theirSigningKeyV2: CryptoBuffer
  initiatorCiphertexts: Uint8Array
}): Promise<Uint8Array> {
  const transfer: Transferable[] = [payload.initiatorCiphertexts.buffer]

  return sendToWorker<ArrayBuffer>(
    'x3dh_v2_recipient_regenerate',
    {
      keyId: payload.keyId,
      masterSeed: asBuffer(payload.masterSeed),
      myPqIdentityKey: {
        publicKey: asBuffer(payload.myPqIdentityKey.publicKey),
        privateKey: asBuffer(payload.myPqIdentityKey.privateKey)
      },
      myPqSignedPreKey: { privateKey: asBuffer(payload.myPqSignedPreKey.privateKey) },
      theirSigningKeyV2: asBuffer(payload.theirSigningKeyV2),
      initiatorCiphertexts: payload.initiatorCiphertexts
    },
    transfer
  ).then((res) => new Uint8Array(res))
}

export interface FileEncryptSession {
  sessionId: string
  header: Uint8Array
  key: Uint8Array
}

export async function worker_file_encrypt_begin(): Promise<FileEncryptSession> {
  const result = await sendToWorker<{
    sessionId: string
    header: Uint8Array
    key: Uint8Array
  }>('file_encrypt_begin', undefined, undefined, 120000)
  return {
    sessionId: result.sessionId,
    header: asU8(result.header),
    key: asU8(result.key)
  }
}

export async function worker_file_encrypt_push(
  sessionId: string,
  chunk: Uint8Array,
  final: boolean
): Promise<Uint8Array> {
  const result = await sendToWorker<{ chunk: ArrayBuffer | Uint8Array }>(
    'file_encrypt_push',
    { sessionId, chunk, final },
    [chunk.buffer as ArrayBuffer],
    600000
  )
  return asU8(result.chunk)
}

export function worker_file_encrypt_abort(sessionId: string): Promise<unknown> {
  return sendToWorker('file_encrypt_abort', { sessionId })
}

export async function worker_file_decrypt_begin(
  header: Uint8Array,
  keyBytes: Uint8Array
): Promise<string> {
  const result = await sendToWorker<{ sessionId: string }>(
    'file_decrypt_begin',
    { header, keyBytes },
    undefined,
    120000
  )
  return result.sessionId
}

export async function worker_file_decrypt_push(
  sessionId: string,
  chunk: Uint8Array
): Promise<{ plaintext: Uint8Array; final: boolean }> {
  const result = await sendToWorker<{ plaintext: ArrayBuffer | Uint8Array; final: boolean }>(
    'file_decrypt_push',
    { sessionId, chunk },
    [chunk.buffer as ArrayBuffer],
    600000
  )
  return { plaintext: asU8(result.plaintext), final: result.final }
}

export function worker_file_decrypt_abort(sessionId: string): Promise<unknown> {
  return sendToWorker('file_decrypt_abort', { sessionId })
}

export function worker_encrypt_session_key(
  sessionKey: Uint8Array,
  masterSeed: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('encrypt_session_key', {
    sessionKey: asBuffer(sessionKey),
    masterSeed: asBuffer(masterSeed)
  })
}

export function workerXChaChaSeal(keyB64: string, plaintext: string): Promise<string> {
  return sendToWorker<string>('xchacha_seal', { keyB64, plaintext })
}

export function workerXChaChaOpen(keyB64: string, sealedB64: string): Promise<string> {
  return sendToWorker<string>('xchacha_open', { keyB64, sealedB64 })
}

export function workerXChaChaSealMany(keyB64: string, plaintexts: string[]): Promise<string[]> {
  return sendToWorker<string[]>('xchacha_seal_many', { keyB64, plaintexts })
}

export function workerXChaChaOpenMany(
  keyB64: string,
  sealedB64s: string[]
): Promise<(string | null)[]> {
  return sendToWorker<(string | null)[]>('xchacha_open_many', { keyB64, sealedB64s })
}

export function worker_seal_at_rest_many(
  masterSeed: CryptoBuffer,
  values: string[]
): Promise<string[]> {
  return sendToWorker<string[]>('seal_at_rest_many', {
    masterSeed: asBuffer(masterSeed),
    values
  })
}

export function worker_open_at_rest_many(
  masterSeed: CryptoBuffer,
  values: string[]
): Promise<(string | null)[]> {
  return sendToWorker<(string | null)[]>('open_at_rest_many', {
    masterSeed: asBuffer(masterSeed),
    values
  })
}

export function workerPanicHash(
  password: string,
  saltB64: string,
  iterations: number,
  memorySize: number,
  parallelism: number
): Promise<string> {
  return sendToWorker<string>(
    'panic_hash',
    { password, saltB64, iterations, memorySize, parallelism },
    undefined,
    120000
  )
}

export function worker_decrypt_session_key(
  encryptedKey: Uint8Array,
  masterSeed: CryptoBuffer
): Promise<Uint8Array> {
  return sendToWorker('decrypt_session_key', {
    encryptedKey: asBuffer(encryptedKey),
    masterSeed: asBuffer(masterSeed)
  })
}

export function worker_generate_otpk_batch(
  count: number,
  startId: number,
  masterSeed: CryptoBuffer
): Promise<Array<{ keyId: number; pqPublicKey: string; encryptedPrivateKey: Uint8Array }>> {
  return sendToWorker('generate_otpk_batch', { count, startId, masterSeed: asBuffer(masterSeed) })
}

export function worker_dr_init_alice(payload: {
  sk: Uint8Array
  theirPqSignedPreKeyPublic: Uint8Array
}): Promise<DoubleRatchetState> {
  return sendToWorker('dr_init_alice', {
    sk: asBuffer(payload.sk),
    theirPqSignedPreKeyPublic: asBuffer(payload.theirPqSignedPreKeyPublic)
  })
}

export function worker_dr_init_bob(payload: {
  sk: Uint8Array
  myPqSignedPreKey: { publicKey: Uint8Array; privateKey: Uint8Array }
}): Promise<DoubleRatchetState> {
  return sendToWorker('dr_init_bob', {
    sk: asBuffer(payload.sk),
    myPqSignedPreKey: {
      publicKey: asBuffer(payload.myPqSignedPreKey.publicKey),
      privateKey: asBuffer(payload.myPqSignedPreKey.privateKey)
    }
  })
}
export function worker_dr_ratchet_encrypt(payload: {
  serializedState: DoubleRatchetState
  plaintext: CryptoBuffer | string
}): Promise<{
  state: DoubleRatchetState
  header: DoubleRatchetHeader
  ciphertext: Uint8Array
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: DoubleRatchetState
    header: DoubleRatchetHeader
    ciphertext: ArrayBuffer
    mk: ArrayBuffer
  }>('dr_ratchet_encrypt', {
    serializedState: payload.serializedState,
    plaintext:
      typeof payload.plaintext === 'string' ? payload.plaintext : asBuffer(payload.plaintext)
  }).then((res) => ({
    ...res,
    ciphertext: asU8(res.ciphertext),
    mk: asU8(res.mk)
  }))
}

export function worker_dr_ratchet_decrypt(payload: {
  serializedState: DoubleRatchetState
  header: DoubleRatchetHeader
  ciphertext: Uint8Array
}): Promise<{
  state: DoubleRatchetState
  plaintext: Uint8Array
  skippedKeys: { kemPk: string; n: number; mk: string }[]
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: DoubleRatchetState
    plaintext: ArrayBuffer
    skippedKeys: { kemPk: string; n: number; mk: string }[]
    mk: ArrayBuffer
  }>('dr_ratchet_decrypt', {
    serializedState: payload.serializedState,
    header: payload.header,
    ciphertext: asBuffer(payload.ciphertext)
  }).then((res) => ({
    ...res,
    plaintext: asU8(res.plaintext),
    mk: asU8(res.mk)
  }))
}

export function worker_spqr_ratchet_init(payload: {
  authKey: Uint8Array
  direction: 'A2B' | 'B2A'
}): Promise<{ state: Uint8Array }> {
  return sendToWorker<{ state: ArrayBuffer }>('spqr_ratchet_init', {
    authKey: asBuffer(payload.authKey),
    direction: payload.direction
  }).then((res) => ({ state: asU8(res.state) }))
}

export function worker_spqr_ratchet_encrypt(payload: {
  serializedState: Uint8Array
  plaintext: CryptoBuffer | string
}): Promise<{ state: Uint8Array; frames: Uint8Array[]; ciphertext: Uint8Array; mk: Uint8Array }> {
  return sendToWorker<{
    state: ArrayBuffer
    frames: ArrayBuffer[]
    ciphertext: ArrayBuffer
    mk: ArrayBuffer
  }>('spqr_ratchet_encrypt', {
    serializedState: asBuffer(payload.serializedState),
    plaintext:
      typeof payload.plaintext === 'string' ? payload.plaintext : asBuffer(payload.plaintext)
  }).then((res) => ({
    state: asU8(res.state),
    frames: (res.frames ?? []).map(asU8),
    ciphertext: asU8(res.ciphertext),
    mk: asU8(res.mk)
  }))
}

export function worker_spqr_ratchet_decrypt(payload: {
  serializedState: Uint8Array
  frames: Uint8Array[]
  ciphertext: Uint8Array
}): Promise<{ state: Uint8Array; plaintext: Uint8Array | null; mk: Uint8Array | null }> {
  return sendToWorker<{
    state: ArrayBuffer
    plaintext: ArrayBuffer | null
    mk: ArrayBuffer | null
  }>('spqr_ratchet_decrypt', {
    serializedState: asBuffer(payload.serializedState),
    frames: payload.frames.map(asBuffer),
    ciphertext: asBuffer(payload.ciphertext)
  }).then((res) => ({
    state: asU8(res.state),
    plaintext: res.plaintext ? asU8(res.plaintext) : null,
    mk: res.mk ? asU8(res.mk) : null
  }))
}

export async function groupInitSenderKey(): Promise<{
  senderKeyB64: string
  chainIdB64: string
  metadataKeyB64: string
}> {
  return sendToWorker('group_init_sender_key', {})
}

export async function groupRatchetEncrypt(
  serializedState: GroupRatchetState,
  plaintext: string | CryptoBuffer,
  signingV2PrivateKey: CryptoBuffer
): Promise<{
  state: GroupRatchetState
  header: GroupRatchetHeader
  ciphertext: Uint8Array
  signature: string
  signatureVersion: number
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: GroupRatchetState
    header: GroupRatchetHeader
    ciphertext: ArrayBuffer
    signature: string
    signatureVersion: number
    mk: ArrayBuffer
  }>('group_ratchet_encrypt', {
    serializedState,
    plaintext: typeof plaintext === 'string' ? plaintext : asBuffer(plaintext),
    signingV2PrivateKey: asBuffer(signingV2PrivateKey)
  }).then((res) => ({
    ...res,
    ciphertext: asU8(res.ciphertext),
    mk: asU8(res.mk)
  }))
}

export async function groupRatchetDecrypt(
  serializedState: GroupRatchetState,
  header: GroupRatchetHeader,
  ciphertext: CryptoBuffer,
  signature: string,
  senderSigningKeyV2: CryptoBuffer
): Promise<{
  state: GroupRatchetState
  plaintext: Uint8Array
  skippedKeys: { n: number; mk: string }[]
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: GroupRatchetState
    plaintext: ArrayBuffer
    skippedKeys: { n: number; mk: string }[]
    mk: ArrayBuffer
  }>('group_ratchet_decrypt', {
    serializedState,
    header,
    ciphertext: asBuffer(ciphertext),
    signature,
    senderSigningKeyV2: asBuffer(senderSigningKeyV2)
  }).then((res) => ({
    ...res,
    plaintext: asU8(res.plaintext),
    mk: asU8(res.mk)
  }))
}

export async function groupDecryptSkipped(
  mk: string,
  headerN: number,
  ciphertext: CryptoBuffer,
  signature: string,
  senderSigningKeyV2: CryptoBuffer
): Promise<{ plaintext: Uint8Array }> {
  return sendToWorker<{ plaintext: ArrayBuffer }>('group_decrypt_skipped', {
    mk,
    headerN,
    ciphertext: asBuffer(ciphertext),
    signature,
    senderSigningKeyV2: asBuffer(senderSigningKeyV2)
  }).then((res) => ({
    plaintext: asU8(res.plaintext)
  }))
}

import type { BurnerDoubleRatchetState, BurnerDoubleRatchetHeader } from '../workers/crypto.worker'

import { createLogger } from './logger'

const logger = createLogger('lib/crypto-worker-proxy')
export function worker_burner_dr_init_guest(payload: {
  hostPqPk: CryptoBuffer
}): Promise<{ state: BurnerDoubleRatchetState }> {
  return sendToWorker<{ state: BurnerDoubleRatchetState }>('burner_dr_init_guest', {
    hostPqPk: asBuffer(payload.hostPqPk)
  })
}

export function worker_burner_dr_init_host(payload: {
  savedCt: CryptoBuffer
  hostPqSk: CryptoBuffer
}): Promise<{ state: BurnerDoubleRatchetState }> {
  return sendToWorker<{ state: BurnerDoubleRatchetState }>('burner_dr_init_host', {
    savedCt: asBuffer(payload.savedCt),
    hostPqSk: asBuffer(payload.hostPqSk)
  })
}

export function worker_burner_dr_encrypt(payload: {
  state: BurnerDoubleRatchetState
  plaintext: string | CryptoBuffer
}): Promise<{
  state: BurnerDoubleRatchetState
  header: BurnerDoubleRatchetHeader
  ciphertext: Uint8Array
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: BurnerDoubleRatchetState
    header: BurnerDoubleRatchetHeader
    ciphertext: ArrayBuffer
    mk: ArrayBuffer
  }>('burner_dr_encrypt', {
    state: payload.state,
    plaintext:
      typeof payload.plaintext === 'string' ? payload.plaintext : asBuffer(payload.plaintext)
  }).then((res) => ({
    ...res,
    ciphertext: new Uint8Array(res.ciphertext),
    mk: new Uint8Array(res.mk)
  }))
}

export function worker_burner_dr_decrypt(payload: {
  state: BurnerDoubleRatchetState
  header: BurnerDoubleRatchetHeader
  ciphertext: CryptoBuffer
}): Promise<{
  state: BurnerDoubleRatchetState
  plaintext: Uint8Array
  skippedKeys: { kemPk: string; n: number; mk: string }[]
  mk: Uint8Array
}> {
  return sendToWorker<{
    state: BurnerDoubleRatchetState
    plaintext: ArrayBuffer
    skippedKeys: { kemPk: string; n: number; mk: string }[]
    mk: ArrayBuffer
  }>('burner_dr_decrypt', {
    state: payload.state,
    header: payload.header,
    ciphertext: asBuffer(payload.ciphertext)
  }).then((res) => ({
    ...res,
    plaintext: new Uint8Array(res.plaintext),
    mk: new Uint8Array(res.mk)
  }))
}
