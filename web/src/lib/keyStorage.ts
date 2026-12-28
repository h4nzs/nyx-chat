// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isPlainObject } from '@utils/typeGuards'
import { getKvStore } from './storage/appKv'
import { keyVault } from './storage/idbKv'
import { getSodium } from './sodiumInitializer'
import { createLogger } from './logger'
import type { RetrievedKeys } from './crypto-worker-proxy'

const logger = createLogger('lib/keyStorage')

function hashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

const STORAGE_KEYS = {
  ENCRYPTED_KEYS: 'nyx_encrypted_keys',
  DEVICE_AUTO_UNLOCK_KEY: 'nyx_device_auto_unlock_key',
  DEVICE_AUTO_UNLOCK_READY: 'nyx_device_auto_unlock_ready',
  DEVICE_AUTO_UNLOCK_BUNDLE: 'nyx_device_auto_unlock_bundle',
  DEVICE_AUTO_UNLOCK_SESSION: 'nyx_device_auto_unlock_session',
  PANIC_HASH: 'nyx_panic_hash',
  KT_IDENTIFIER: 'nyx_kt_identifier'
}

const get = async <T>(key: string): Promise<T | undefined> => (await getKvStore()).get<T>(key)

const set = async (key: string, value: unknown) => {
  await (await getKvStore()).put({ key, value })
}

const del = async (key: string) => {
  await (await getKvStore()).delete(key)
}

const arrayBufferToBase64 = (buffer: Uint8Array) => {
  let binary = ''
  const len = buffer.byteLength
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(buffer[i] ?? 0)
  }
  return window.btoa(binary)
}

const getPanicRecord = async (): Promise<string | undefined> => {
  try {
    return await keyVault.get<string>(STORAGE_KEYS.PANIC_HASH)
  } catch (e) {
    logger.warn('[KeyStorage] Panic password hash cannot be read from the IDB vault:', e)
    return undefined
  }
}

const setPanicRecord = (value: string) => keyVault.put({ key: STORAGE_KEYS.PANIC_HASH, value })

const delPanicRecord = () => keyVault.delete(STORAGE_KEYS.PANIC_HASH)

export const setPanicPassword = async (password: string) => {
  if (!password) {
    await delPanicRecord()
    return
  }

  const sodium = await getSodium()
  const saltBytes = sodium.randombytes_buf(16)
  const salt = arrayBufferToBase64(saltBytes)
  const params = {
    iterations: 2,
    memorySize: 19456,
    parallelism: 1,
    hashLength: 32
  }

  const { workerPanicHash } = await import('./crypto-worker-proxy')
  const hash = await workerPanicHash(
    password,
    salt,
    params.iterations,
    params.memorySize,
    params.parallelism
  )

  const record = {
    alg: 'NYX_PANIC_VERIFY_V1',
    salt,
    params,
    hash
  }

  await setPanicRecord(JSON.stringify(record))
}

export const checkPanicPassword = async (password: string): Promise<boolean> => {
  const storedRecordStr = await getPanicRecord()
  if (!storedRecordStr) return false

  try {
    const _parsedRec = JSON.parse(storedRecordStr)
    if (!isPlainObject(_parsedRec)) return false
    const record = _parsedRec as {
      alg: string
      salt: string
      params: { iterations: number; memorySize: number; parallelism: number; hashLength: number }
      hash: string
    }
    if (record.alg !== 'NYX_PANIC_VERIFY_V1') return false

    const { workerPanicHash } = await import('./crypto-worker-proxy')
    const derivedHash = await workerPanicHash(
      password,
      record.salt,
      record.params.iterations,
      record.params.memorySize,
      record.params.parallelism
    )

    return hashesEqual(derivedHash, record.hash)
  } catch (e) {
    logger.error('Error verifying panic password', e)
    return false
  }
}

export const saveEncryptedKeys = async (keysData: string) => {
  try {
    await keyVault.put({ key: STORAGE_KEYS.ENCRYPTED_KEYS, value: keysData })
  } catch (error) {
    logger.error('Failed to save keys to IndexedDB:', error)
    throw new Error('Storage failure')
  }
}

export const getEncryptedKeys = async (): Promise<string | undefined> => {
  try {
    const value = await keyVault.get<string>(STORAGE_KEYS.ENCRYPTED_KEYS)
    return typeof value === 'string' ? value : undefined
  } catch (error) {
    logger.error('Failed to retrieve keys from IndexedDB:', error)
    return undefined
  }
}

const OBFUSCATION_MASK = 'NX_AUTH_MASK_2026'

const obfuscate = (text: string): string => {
  const chars = text
    .split('')
    .map((c, i) =>
      String.fromCharCode(
        c.charCodeAt(0) ^ OBFUSCATION_MASK.charCodeAt(i % OBFUSCATION_MASK.length)
      )
    )
  return btoa(chars.join(''))
}

const deobfuscate = (b64: string): string => {
  try {
    const chars = atob(b64)
      .split('')
      .map((c, i) =>
        String.fromCharCode(
          c.charCodeAt(0) ^ OBFUSCATION_MASK.charCodeAt(i % OBFUSCATION_MASK.length)
        )
      )
    return chars.join('')
  } catch {
    return ''
  }
}

const isPrintableAscii = (s: string): boolean =>
  s.length > 0 &&
  [...s].every((c) => {
    const code = c.charCodeAt(0)
    return code >= 32 && code <= 126
  })

const resolveStoredAutoUnlockKey = (stored: string): string | undefined => {
  const deobf = deobfuscate(stored)
  if (deobf && isPrintableAscii(deobf)) return deobf
  return isPrintableAscii(stored) ? stored : undefined
}

const getActiveUserId = (): string | null => {
  try {
    const mod = (globalThis as Record<string, unknown>).__nyxAuthStore as
      | { getState: () => { user?: { id?: string } | null } }
      | undefined
    const uid = mod?.getState?.().user?.id
    if (uid) return uid
  } catch {}
  try {
    const raw = localStorage.getItem('user')
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (isPlainObject(parsed) && typeof parsed.id === 'string' && parsed.id) return parsed.id
    }
  } catch {}
  return null
}

let pendingIdentity: string | null = null
export const setAutoUnlockIdentity = (userId: string) => {
  pendingIdentity = userId
}

export const __resetAutoUnlockIdentityForTest = () => {
  pendingIdentity = null
}
const consumeScopedKey = (base: string): string => {
  if (pendingIdentity) {
    const uid = pendingIdentity
    pendingIdentity = null
    return `${base}:${uid}`
  }
  const uid = getActiveUserId() ?? 'anon'
  return `${base}:${uid}`
}

const ktIdentifierSlot = (scope: string) => `${STORAGE_KEYS.KT_IDENTIFIER}:${scope}`

const ktIdentifierScope = (): string => getActiveUserId() ?? 'anon'

const sealAtRest = async (value: string): Promise<string> =>
  (await import('./keychainDb')).encryptValueAtRest(value)
const openAtRest = async (value: string): Promise<string | null> =>
  (await import('./keychainDb')).decryptValueAtRest(value)

export const saveKtIdentifier = async (usernameHash: string, userId?: string): Promise<void> => {
  if (!usernameHash) return
  try {
    await set(ktIdentifierSlot(userId ?? ktIdentifierScope()), await sealAtRest(usernameHash))
  } catch (e) {
    logger.warn('[KeyStorage] KT identifier not saved (at-rest seal unavailable):', e)
  }
}

export const getKtIdentifier = async (): Promise<string | undefined> => {
  const stored = await get<unknown>(ktIdentifierSlot(ktIdentifierScope()))
  if (typeof stored !== 'string' || stored.length === 0) return undefined
  const plain = await openAtRest(stored)
  return plain && plain.length > 0 ? plain : undefined
}

export const clearKtIdentifier = async (): Promise<void> => {
  await del(ktIdentifierSlot(ktIdentifierScope()))
}

export const saveDeviceAutoUnlockKey = async (key: string) => {
  try {
    const obfKey = obfuscate(key)
    sessionStorage.setItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY), obfKey)
  } catch {
    logger.error('Failed to save device auto unlock key')
    throw new Error('Storage failure')
  }
}

export const getDeviceAutoUnlockKey = async (): Promise<string | undefined> => {
  try {
    const scopedReadKey = `${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY}:${getActiveUserId() ?? 'anon'}`
    const stored = sessionStorage.getItem(scopedReadKey)
    if (!stored) {
      const legacy = sessionStorage.getItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY)
      if (!legacy) return undefined
      return resolveStoredAutoUnlockKey(legacy)
    }

    return resolveStoredAutoUnlockKey(stored)
  } catch {
    logger.error('Failed to retrieve device auto unlock key')
    return undefined
  }
}

interface StoredAutoUnlockBundle {
  key: CryptoKey
  iv: number[]
  data: number[]
}

// Reload unlock uses a non-extractable AES-GCM key instead of re-deriving Argon2 in a worker.
export const saveDeviceAutoUnlockKeys = async (
  keys: RetrievedKeys,
  userId?: string
): Promise<void> => {
  const uid = userId ?? getActiveUserId() ?? pendingIdentity
  if (!uid) return
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt'
    ])
    const payload = JSON.stringify({
      pqEncryption: Array.from(keys.pqEncryption ?? new Uint8Array()),
      pqSignedPreKey: Array.from(keys.pqSignedPreKey ?? new Uint8Array()),
      signingV2: Array.from(keys.signingV2 ?? new Uint8Array()),
      masterSeed: keys.masterSeed ? Array.from(keys.masterSeed) : undefined
    })
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(payload)
    )
    const bundle: StoredAutoUnlockBundle = {
      key,
      iv: Array.from(iv),
      data: Array.from(new Uint8Array(ciphertext))
    }
    await keyVault.put({ key: `${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_BUNDLE}:${uid}`, value: bundle })
    sessionStorage.setItem(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_SESSION}:${uid}`, '1')
  } catch (e) {
    logger.warn('[KeyStorage] Device auto-unlock bundle not saved:', e)
  }
}

export const getDeviceAutoUnlockKeys = async (userId?: string): Promise<RetrievedKeys | null> => {
  const uid = userId ?? getActiveUserId()
  if (!uid) return null
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return null
    const active = sessionStorage.getItem(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_SESSION}:${uid}`)
    if (!active) return null
    const bundle = await keyVault.get<StoredAutoUnlockBundle>(
      `${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_BUNDLE}:${uid}`
    )
    if (!bundle?.key) return null
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(bundle.iv) },
      bundle.key,
      new Uint8Array(bundle.data)
    )
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as {
      pqEncryption?: number[]
      pqSignedPreKey?: number[]
      signingV2?: number[]
      masterSeed?: number[]
    }
    return {
      pqEncryption: new Uint8Array(parsed.pqEncryption ?? []),
      pqSignedPreKey: new Uint8Array(parsed.pqSignedPreKey ?? []),
      signingV2: new Uint8Array(parsed.signingV2 ?? []),
      ...(parsed.masterSeed ? { masterSeed: new Uint8Array(parsed.masterSeed) } : {})
    }
  } catch (e) {
    logger.warn('[KeyStorage] Device auto-unlock bundle cannot be opened:', e)
    return null
  }
}

// Derive the phrase from the unlock bundle so backup/passkey do not need a stored password.
export const getAutoUnlockRecoveryPhrase = async (): Promise<string | undefined> => {
  const keys = await getDeviceAutoUnlockKeys().catch(() => null)
  if (!keys?.masterSeed) return undefined
  const { entropyToMnemonic } = await import('@scure/bip39')
  const { wordlist } = await import('@scure/bip39/wordlists/english.js')
  return entropyToMnemonic(keys.masterSeed, wordlist)
}

export const clearDeviceAutoUnlockKeys = async (userId?: string): Promise<void> => {
  const uid = userId ?? getActiveUserId() ?? pendingIdentity
  if (!uid) return
  try {
    sessionStorage.removeItem(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_SESSION}:${uid}`)
    await keyVault.delete(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_BUNDLE}:${uid}`)
  } catch {}
}

export const setDeviceAutoUnlockReady = async (isReady: boolean) => {
  try {
    sessionStorage.setItem(
      consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY),
      isReady ? 'true' : 'false'
    )
  } catch (error) {
    logger.error('Failed to set device auto unlock ready status to sessionStorage:', error)
  }
}

export const getDeviceAutoUnlockReady = async (): Promise<boolean> => {
  try {
    const isReady = sessionStorage.getItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY))
    if (isReady === null) {
      return sessionStorage.getItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY) === 'true'
    }
    return isReady === 'true'
  } catch (error) {
    logger.error('Failed to get device auto unlock ready status from sessionStorage:', error)
    return false
  }
}

export const clearKeys = async () => {
  try {
    const uid = getActiveUserId() ?? pendingIdentity
    sessionStorage.removeItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY))
    sessionStorage.removeItem(consumeScopedKey(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY))
    await keyVault.delete(STORAGE_KEYS.ENCRYPTED_KEYS)
    sessionStorage.removeItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_KEY)
    sessionStorage.removeItem(STORAGE_KEYS.DEVICE_AUTO_UNLOCK_READY)
    if (uid) {
      sessionStorage.removeItem(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_SESSION}:${uid}`)
      await keyVault.delete(`${STORAGE_KEYS.DEVICE_AUTO_UNLOCK_BUNDLE}:${uid}`)
    }
  } catch (error) {
    logger.error('Failed to clear session keys:', error)
  }
}

export const hasStoredKeys = async (): Promise<boolean> => {
  const keys = await getEncryptedKeys()
  return !!keys
}
