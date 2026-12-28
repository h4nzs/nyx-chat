// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { entropyToMnemonic, mnemonicToEntropy } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { argon2id } from 'hash-wasm'
import { mlDsaKeygen, mlDsaSign, PQ_V2_DOMAINS } from '@nyx/shared'
import { getSodium } from '../lib/sodiumInitializer'
import { createLogger } from '../lib/logger'

const logger = createLogger('kdf-worker')

type SodiumLib = Awaited<ReturnType<typeof getSodium>>
let sodium: SodiumLib

const B64_VARIANT = 'URLSAFE_NO_PADDING'

const ARGON_VAULT_CONFIG = {
  parallelism: 1,
  iterations: 4,
  memorySize: 131072,
  hashLength: 32,
  outputType: 'binary' as const
}

const ARGON_INDEX_CONFIG = {
  parallelism: 1,
  iterations: 3,
  memorySize: 65536,
  hashLength: 32,
  outputType: 'binary' as const
}

function _sanitizeError(error: unknown): string {
  if (!error) return 'Unknown Error'
  const msg = error instanceof Error ? error.message : String(error)
  return msg
    .replace(/\{.*?\}/g, '[REDACTED_OBJ]')
    .replace(/\b[a-zA-Z0-9+/=_-]{32,}\b/g, '[REDACTED_STR]')
    .substring(0, 150)
}

function exportPublicKey(publicKey: Uint8Array): string {
  return sodium.to_base64(publicKey, sodium.base64_variants.URLSAFE_NO_PADDING)
}

async function _deriveKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  return argon2id({
    ...ARGON_VAULT_CONFIG,
    password,
    salt
  })
}

async function _stretchSeed(seed: Uint8Array): Promise<Uint8Array> {
  const password = sodium.to_hex(seed)
  const salt = new TextEncoder().encode('NYX_STRETCH_V1')
  return argon2id({
    ...ARGON_VAULT_CONFIG,
    password,
    salt
  })
}

async function _encryptData(keyBytes: Uint8Array, data: unknown): Promise<string> {
  try {
    const iv = sodium.randombytes_buf(24)
    const encodedData = new TextEncoder().encode(JSON.stringify(data))
    const encryptedContent = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
      encodedData,
      null,
      null,
      iv,
      keyBytes
    )
    return JSON.stringify({
      iv: Array.from(iv),
      data: Array.from(encryptedContent)
    })
  } finally {
    if (keyBytes && keyBytes.length > 0) {
      try {
        sodium.memzero(keyBytes)
      } catch {
        keyBytes.fill(0)
      }
    }
  }
}

async function _decryptData(keyBytes: Uint8Array, encryptedString: string): Promise<unknown> {
  try {
    const parsed = JSON.parse(encryptedString) as { iv: number[]; data: number[] }
    const iv = new Uint8Array(parsed.iv)
    const ciphertext = new Uint8Array(parsed.data)
    const decryptedContent = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      null,
      iv,
      keyBytes
    )
    const decryptedString = new TextDecoder().decode(decryptedContent)
    try {
      return JSON.parse(decryptedString)
    } catch {
      return decryptedString
    }
  } finally {
    if (keyBytes && keyBytes.length > 0) {
      try {
        sodium.memzero(keyBytes)
      } catch {
        keyBytes.fill(0)
      }
    }
  }
}

async function storePrivateKeys(
  keys: {
    pqEncryption: Uint8Array
    pqSignedPreKey: Uint8Array
    signingV2: Uint8Array
    masterSeed?: Uint8Array
  },
  password: string
): Promise<string> {
  const privateKeysObj = {
    pqEncryption: sodium.to_base64(keys.pqEncryption, sodium.base64_variants[B64_VARIANT]),
    pqSignedPreKey: sodium.to_base64(keys.pqSignedPreKey, sodium.base64_variants[B64_VARIANT]),
    signingV2: sodium.to_base64(keys.signingV2, sodium.base64_variants[B64_VARIANT]),
    masterSeed: keys.masterSeed
      ? sodium.to_base64(keys.masterSeed, sodium.base64_variants[B64_VARIANT])
      : undefined
  }
  const salt = sodium.randombytes_buf(16)
  let kek: Uint8Array | null = null
  try {
    kek = await _deriveKey(password, salt)
    const encryptedData = await _encryptData(kek, privateKeysObj)
    return sodium.to_base64(salt, sodium.base64_variants[B64_VARIANT]) + '.' + encryptedData
  } finally {
    if (kek) {
      try {
        sodium.memzero(kek)
      } catch {
        kek.fill(0)
      }
    }
    try {
      sodium.memzero(salt)
    } catch {
      salt.fill(0)
    }
  }
}

type RetrievedKeys = {
  pqEncryption: Uint8Array
  pqSignedPreKey: Uint8Array
  signingV2: Uint8Array
  masterSeed?: Uint8Array
}

type RetrieveKeysResult =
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

async function retrievePrivateKeys(
  encryptedDataWithSaltStr: string,
  password: string
): Promise<RetrieveKeysResult> {
  let kek: Uint8Array | null = null
  try {
    if (!encryptedDataWithSaltStr) return { success: false, reason: 'keys_not_found' }
    const parts = encryptedDataWithSaltStr.split('.')
    if (parts.length !== 2) return { success: false, reason: 'decryption_failed' }
    const saltStr = parts[0]
    const encryptedString = parts[1]
    if (!saltStr || !encryptedString) return { success: false, reason: 'decryption_failed' }

    let salt: Uint8Array
    try {
      salt = sodium.from_base64(saltStr, sodium.base64_variants[B64_VARIANT])
    } catch {
      try {
        salt = sodium.from_base64(saltStr, sodium.base64_variants.ORIGINAL)
      } catch {
        try {
          salt = sodium.from_base64(saltStr, sodium.base64_variants.URLSAFE)
        } catch {
          return { success: false, reason: 'decryption_failed' }
        }
      }
    }

    kek = await _deriveKey(password, salt)

    let privateKeysRaw: unknown
    try {
      privateKeysRaw = await _decryptData(kek, encryptedString)
    } catch (decryptErr: unknown) {
      if (_sanitizeError(decryptErr).includes('decrypted')) {
        return { success: false, reason: 'incorrect_password' }
      }
      throw decryptErr
    }

    const privateKeysObj =
      typeof privateKeysRaw === 'string' ? JSON.parse(privateKeysRaw) : privateKeysRaw
    const keys = privateKeysObj as {
      pqEncryption?: string
      pqSignedPreKey?: string
      signingV2?: string
      masterSeed?: string
    }
    if (!keys.pqEncryption || !keys.pqSignedPreKey || !keys.signingV2) {
      return { success: false, reason: 'incomplete_bundle' }
    }

    const b64v = sodium.base64_variants[B64_VARIANT]
    const fallback = sodium.base64_variants.ORIGINAL
    const safeFromB64 = (str: string | undefined) => {
      if (!str) return undefined
      try {
        return sodium.from_base64(str, b64v)
      } catch {
        return sodium.from_base64(str, fallback)
      }
    }

    return {
      success: true,
      keys: {
        pqEncryption: safeFromB64(keys.pqEncryption)!,
        pqSignedPreKey: safeFromB64(keys.pqSignedPreKey)!,
        signingV2: safeFromB64(keys.signingV2)!,
        masterSeed: safeFromB64(keys.masterSeed)
      }
    }
  } catch (error: unknown) {
    logger.error('Failed to retrieve private keys:', _sanitizeError(error))
    return { success: false, reason: 'decryption_failed' }
  } finally {
    if (kek) {
      try {
        sodium.memzero(kek)
      } catch {
        kek.fill(0)
      }
    }
  }
}

function deriveIdentitySeeds(stretchedSeed: Uint8Array): {
  pqEncryptionSeed: Uint8Array
  pqSignedPreKeySeed: Uint8Array
  signingV2Seed: Uint8Array
} {
  return {
    pqEncryptionSeed: sodium.crypto_generichash(
      32,
      stretchedSeed,
      new TextEncoder().encode('pq-encryption')
    ),
    pqSignedPreKeySeed: sodium.crypto_generichash(
      32,
      stretchedSeed,
      new TextEncoder().encode('pq-signed-pre-key')
    ),
    signingV2Seed: sodium.crypto_generichash(
      32,
      stretchedSeed,
      new TextEncoder().encode('signing-v2')
    )
  }
}

async function dispatch(type: string, payload: Record<string, unknown>): Promise<unknown> {
  let result: unknown
  switch (type) {
    case 'DERIVE_KEY': {
      return _deriveKey(payload.password as string, new Uint8Array(payload.salt as ArrayBuffer))
    }
    case 'registerAndGenerateKeys': {
      const masterSeed = sodium.randombytes_buf(32)
      const stretchedSeed = await _stretchSeed(masterSeed)
      const { pqEncryptionSeed, pqSignedPreKeySeed, signingV2Seed } =
        deriveIdentitySeeds(stretchedSeed)
      const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqEncryptionSeed)
      const pqSignedPreKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqSignedPreKeySeed)
      const signingV2KeyPair = mlDsaKeygen(signingV2Seed)
      try {
        const encryptedPrivateKeys = await storePrivateKeys(
          {
            pqEncryption: pqEncryptionKeyPair.privateKey,
            pqSignedPreKey: pqSignedPreKeyPair.privateKey,
            signingV2: signingV2KeyPair.secretKey,
            masterSeed
          },
          payload.password as string
        )
        return {
          pqEncryptionPublicKeyB64: exportPublicKey(pqEncryptionKeyPair.publicKey),
          pqSignedPreKeyPublicKeyB64: exportPublicKey(pqSignedPreKeyPair.publicKey),
          signingPublicKeyV2B64: exportPublicKey(signingV2KeyPair.publicKey),
          encryptedPrivateKeys,
          phrase: entropyToMnemonic(masterSeed, wordlist),
          keys: {
            pqEncryption: pqEncryptionKeyPair.privateKey.slice(),
            pqSignedPreKey: pqSignedPreKeyPair.privateKey.slice(),
            signingV2: signingV2KeyPair.secretKey.slice(),
            masterSeed: masterSeed.slice()
          }
        }
      } finally {
        sodium.memzero(masterSeed)
        sodium.memzero(stretchedSeed)
        sodium.memzero(pqEncryptionSeed)
        sodium.memzero(pqSignedPreKeySeed)
        sodium.memzero(signingV2Seed)
        sodium.memzero(pqEncryptionKeyPair.privateKey)
        sodium.memzero(pqSignedPreKeyPair.privateKey)
        sodium.memzero(signingV2KeyPair.secretKey)
      }
    }
    case 'retrievePrivateKeys': {
      return retrievePrivateKeys(payload.encryptedDataStr as string, payload.password as string)
    }
    case 'getRecoveryPhrase': {
      const resultData = await retrievePrivateKeys(
        payload.encryptedDataStr as string,
        payload.password as string
      )
      if (resultData.success && resultData.keys.masterSeed) {
        const mnemonic = entropyToMnemonic(resultData.keys.masterSeed, wordlist)
        if (!mnemonic || mnemonic.trim().length === 0) {
          throw new Error(`Mnemonic generation failed. Output length: ${mnemonic?.length}`)
        }
        return mnemonic
      }
      throw new Error('Failed to retrieve master seed. Incorrect password or invalid bundle.')
    }
    case 'restoreFromPhrase': {
      const masterSeed = mnemonicToEntropy(payload.phrase as string, wordlist)
      const stretchedSeed = await _stretchSeed(masterSeed)
      const { pqEncryptionSeed, pqSignedPreKeySeed, signingV2Seed } =
        deriveIdentitySeeds(stretchedSeed)
      const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqEncryptionSeed)
      const pqSignedPreKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqSignedPreKeySeed)
      const signingV2KeyPair = mlDsaKeygen(signingV2Seed)
      try {
        const encryptedPrivateKeys = await storePrivateKeys(
          {
            pqEncryption: pqEncryptionKeyPair.privateKey,
            pqSignedPreKey: pqSignedPreKeyPair.privateKey,
            signingV2: signingV2KeyPair.secretKey,
            masterSeed
          },
          payload.password as string
        )
        return {
          pqEncryptionPublicKeyB64: exportPublicKey(pqEncryptionKeyPair.publicKey),
          pqSignedPreKeyPublicKeyB64: exportPublicKey(pqSignedPreKeyPair.publicKey),
          signingPublicKeyV2B64: exportPublicKey(signingV2KeyPair.publicKey),
          encryptedPrivateKeys,
          keys: {
            pqEncryption: pqEncryptionKeyPair.privateKey.slice(),
            pqSignedPreKey: pqSignedPreKeyPair.privateKey.slice(),
            signingV2: signingV2KeyPair.secretKey.slice(),
            masterSeed: masterSeed.slice()
          }
        }
      } finally {
        sodium.memzero(masterSeed)
        sodium.memzero(stretchedSeed)
        sodium.memzero(pqEncryptionSeed)
        sodium.memzero(pqSignedPreKeySeed)
        sodium.memzero(signingV2Seed)
        sodium.memzero(pqEncryptionKeyPair.privateKey)
        sodium.memzero(pqSignedPreKeyPair.privateKey)
        sodium.memzero(signingV2KeyPair.secretKey)
      }
    }
    case 'recoverAccountWithSignature': {
      const masterSeed = mnemonicToEntropy(payload.phrase as string, wordlist)
      const stretchedSeed = await _stretchSeed(masterSeed)
      const { pqEncryptionSeed, pqSignedPreKeySeed, signingV2Seed } =
        deriveIdentitySeeds(stretchedSeed)
      const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqEncryptionSeed)
      const pqSignedPreKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqSignedPreKeySeed)
      const signingV2KeyPair = mlDsaKeygen(signingV2Seed)
      try {
        const newPassword = payload.newPassword as string
        const encryptedPrivateKeys = await storePrivateKeys(
          {
            pqEncryption: pqEncryptionKeyPair.privateKey,
            pqSignedPreKey: pqSignedPreKeyPair.privateKey,
            signingV2: signingV2KeyPair.secretKey,
            masterSeed
          },
          newPassword
        )
        const pubPqEnc = exportPublicKey(pqEncryptionKeyPair.publicKey)
        const signingKeyV2B64 = exportPublicKey(signingV2KeyPair.publicKey)
        const messageString = `${payload.identifier}:${payload.timestamp}:${payload.nonce}:${newPassword}:${encryptedPrivateKeys}:${pubPqEnc}:${signingKeyV2B64}`
        const messageBytes = new TextEncoder().encode(messageString)
        const signatureV2 = mlDsaSign(
          messageBytes,
          signingV2KeyPair.secretKey,
          PQ_V2_DOMAINS.RECOVERY
        )
        sodium.memzero(messageBytes)
        return {
          pqEncryptionPublicKeyB64: pubPqEnc,
          pqSignedPreKeyPublicKeyB64: exportPublicKey(pqSignedPreKeyPair.publicKey),
          signingPublicKeyV2B64: signingKeyV2B64,
          encryptedPrivateKeys,
          signatureV2B64: sodium.to_base64(signatureV2, sodium.base64_variants.URLSAFE_NO_PADDING),
          keys: {
            pqEncryption: pqEncryptionKeyPair.privateKey.slice(),
            pqSignedPreKey: pqSignedPreKeyPair.privateKey.slice(),
            signingV2: signingV2KeyPair.secretKey.slice(),
            masterSeed: masterSeed.slice()
          }
        }
      } finally {
        sodium.memzero(masterSeed)
        sodium.memzero(stretchedSeed)
        sodium.memzero(pqEncryptionSeed)
        sodium.memzero(pqSignedPreKeySeed)
        sodium.memzero(signingV2Seed)
        sodium.memzero(pqEncryptionKeyPair.privateKey)
        sodium.memzero(pqSignedPreKeyPair.privateKey)
        sodium.memzero(signingV2KeyPair.secretKey)
      }
    }
    case 'hashUsername': {
      const SALT = new TextEncoder().encode('NYX_BLIND_IDX_V1')
      const hashBytes = await argon2id({
        password: (payload.username as string).toLowerCase(),
        salt: SALT,
        ...ARGON_INDEX_CONFIG
      })
      return sodium.to_base64(hashBytes, sodium.base64_variants.URLSAFE_NO_PADDING)
    }
    case 'panic_hash': {
      const saltBytes = sodium.from_base64(
        payload.saltB64 as string,
        sodium.base64_variants.ORIGINAL
      )
      try {
        const hashHex = await argon2id({
          password: payload.password as string,
          salt: saltBytes,
          iterations: payload.iterations as number,
          memorySize: payload.memorySize as number,
          parallelism: payload.parallelism as number,
          hashLength: 32
        })
        const hashBytes = new Uint8Array(hashHex.length / 2)
        for (let i = 0; i < hashBytes.length; i++) {
          hashBytes[i] = parseInt(hashHex.slice(i * 2, i * 2 + 2), 16)
        }
        return sodium.to_base64(hashBytes, sodium.base64_variants.ORIGINAL)
      } finally {
        sodium.memzero(saltBytes)
      }
    }
    case 'minePoW': {
      const targetPrefix = '0'.repeat(Math.max(1, Math.floor((payload.difficulty as number) / 2)))
      let nonce = 0
      let hash = ''
      const saltBytes = new TextEncoder().encode(payload.salt as string)
      while (true) {
        const nonceBytes = new TextEncoder().encode(nonce.toString())
        const combinedSalt = new Uint8Array(saltBytes.length + nonceBytes.length)
        combinedSalt.set(saltBytes)
        combinedSalt.set(nonceBytes, saltBytes.length)
        const hashBuffer = await argon2id({
          password: 'nyx_pow_sequence',
          salt: combinedSalt,
          parallelism: 1,
          iterations: 1,
          memorySize: 16384,
          hashLength: 32,
          outputType: 'binary'
        })
        hash = Array.from(hashBuffer)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
        if (hash.startsWith(targetPrefix)) {
          result = { nonce, hash }
          break
        }
        nonce++
        if (nonce % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 0))
      }
      break
    }
    case 'reEncryptBundleFromMasterKey': {
      const masterKey =
        payload.masterKey instanceof Uint8Array
          ? payload.masterKey
          : new Uint8Array(payload.masterKey as ArrayBuffer)
      const stretchedSeed = await _stretchSeed(masterKey)
      const { pqEncryptionSeed, pqSignedPreKeySeed, signingV2Seed } =
        deriveIdentitySeeds(stretchedSeed)
      const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqEncryptionSeed)
      const pqSignedPreKeyPair = sodium.crypto_kem_xwing_seed_keypair(pqSignedPreKeySeed)
      const signingV2KeyPair = mlDsaKeygen(signingV2Seed)
      try {
        const encryptedPrivateKeys = await storePrivateKeys(
          {
            pqEncryption: pqEncryptionKeyPair.privateKey,
            pqSignedPreKey: pqSignedPreKeyPair.privateKey,
            signingV2: signingV2KeyPair.secretKey,
            masterSeed: masterKey
          },
          payload.newPassword as string
        )
        result = {
          encryptedPrivateKeys,
          pqEncryptionPublicKeyB64: exportPublicKey(pqEncryptionKeyPair.publicKey),
          pqSignedPreKeyPublicKeyB64: exportPublicKey(pqSignedPreKeyPair.publicKey),
          signingPublicKeyV2B64: exportPublicKey(signingV2KeyPair.publicKey)
        }
      } finally {
        try {
          sodium.memzero(masterKey)
        } catch {}
        sodium.memzero(stretchedSeed)
        sodium.memzero(pqEncryptionSeed)
        sodium.memzero(pqSignedPreKeySeed)
        sodium.memzero(signingV2Seed)
        sodium.memzero(pqEncryptionKeyPair.privateKey)
        sodium.memzero(pqSignedPreKeyPair.privateKey)
        sodium.memzero(signingV2KeyPair.secretKey)
      }
      break
    }
    default:
      throw new Error(`Unknown KDF worker command: ${type}`)
  }
  return result
}

const scope = self as unknown as DedicatedWorkerGlobalScope

scope.onmessage = async (event: MessageEvent) => {
  const { type, payload, id } = event.data as {
    type: string
    payload: Record<string, unknown>
    id: string
  }
  try {
    if (!sodium) sodium = await getSodium()
    const result = await dispatch(type, payload ?? {})
    scope.postMessage({ success: true, id, result })
  } catch (error: unknown) {
    const sanitizedError = _sanitizeError(error)
    logger.error('Error in KDF worker for type:', type, sanitizedError)
    scope.postMessage({ success: false, id, error: sanitizedError })
  }
}
