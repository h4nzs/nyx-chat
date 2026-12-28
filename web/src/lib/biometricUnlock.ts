// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { isPlainObject } from '@utils/typeGuards'
import {
  startAuthentication,
  startRegistration,
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON
} from '@simplewebauthn/browser'
import { getSodium } from './sodiumInitializer'
import { createLogger } from './logger'

const logger = createLogger('lib/biometricUnlock')

interface PRFClientExtensionResults {
  prf?: {
    enabled?: boolean
    results?: {
      first: ArrayBuffer
      second?: ArrayBuffer
    }
  }
}

export function browserSupportsWebAuthn(): boolean {
  return !!(
    window.PublicKeyCredential &&
    typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
  )
}

async function getPrfSalt(): Promise<Uint8Array> {
  const sodium = await getSodium()
  const encoder = new TextEncoder()
  const data = encoder.encode('NYX_CYPHERPUNK_LOCAL_UNLOCK_SALT_V1')
  return sodium.crypto_generichash(32, data, null)
}

async function randomPrfSalt(): Promise<Uint8Array> {
  const sodium = await getSodium()
  return sodium.randombytes_buf(32)
}

async function deriveVaultKey(prfOutput: ArrayBuffer, credentialId: string): Promise<Uint8Array> {
  const sodium = await getSodium()
  const label = new TextEncoder().encode('NYX_BIO_VAULT_V2|prf|')
  const idBytes = new TextEncoder().encode(credentialId)
  const prfBytes = new Uint8Array(prfOutput)
  const input = new Uint8Array(label.length + idBytes.length + 1 + prfBytes.length)
  input.set(label, 0)
  input.set(idBytes, label.length)
  input[label.length + idBytes.length] = 0
  input.set(prfBytes, label.length + idBytes.length + 1)
  return sodium.crypto_generichash(32, input, null)
}

function base64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

async function encryptData(
  text: string,
  prfOutput: ArrayBuffer,
  credentialId: string
): Promise<{ ciphertext: string; iv: string }> {
  const sodium = await getSodium()
  const finalKey = await deriveVaultKey(prfOutput, credentialId)
  const iv = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES)
  const encodedText = new TextEncoder().encode(text)

  const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    encodedText,
    null,
    null,
    iv,
    finalKey
  )

  return {
    ciphertext: sodium.to_base64(encrypted, sodium.base64_variants.ORIGINAL),
    iv: sodium.to_base64(iv, sodium.base64_variants.ORIGINAL)
  }
}

async function decryptData(
  ciphertextB64: string,
  ivB64: string,
  prfOutput: ArrayBuffer,
  credentialId: string,
  legacyKdf = false
): Promise<string> {
  const sodium = await getSodium()
  const finalKey = legacyKdf
    ? sodium.crypto_generichash(
        sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES,
        new Uint8Array(prfOutput),
        null
      )
    : await deriveVaultKey(prfOutput, credentialId)
  const iv = sodium.from_base64(ivB64, sodium.base64_variants.ORIGINAL)
  const encrypted = sodium.from_base64(ciphertextB64, sodium.base64_variants.ORIGINAL)

  const decrypted = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
    null,
    encrypted,
    null,
    iv,
    finalKey
  )
  return new TextDecoder().decode(decrypted)
}

const BIO_VAULT_KEY = 'nyx_bio_vault_v2'

interface BioVaultEntry {
  ciphertext: string
  iv: string
  salt?: string
}

type BioVaultMap = Record<string, BioVaultEntry>

function readVaultMap(): BioVaultMap {
  const map: BioVaultMap = {}
  try {
    const raw = localStorage.getItem(BIO_VAULT_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (isPlainObject(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (
            typeof k === 'string' &&
            k.length > 0 &&
            isPlainObject(v) &&
            typeof v.ciphertext === 'string' &&
            typeof v.iv === 'string'
          ) {
            map[k] = {
              ciphertext: v.ciphertext,
              iv: v.iv,
              ...(typeof v.salt === 'string' && v.salt.length > 0 ? { salt: v.salt } : {})
            }
          }
        }
      }
    }
  } catch (e) {
    logger.warn('[Biometric] Failed to parse bio vault map, ignoring:', e)
  }

  return map
}

function writeVaultMap(map: BioVaultMap): void {
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(BIO_VAULT_KEY)
    } else {
      localStorage.setItem(BIO_VAULT_KEY, JSON.stringify(map))
    }
  } catch (e) {
    logger.error('[Biometric] Failed to persist bio vault map:', e)
  }
}

export function hasAnyBioVault(): boolean {
  return Object.keys(readVaultMap()).length > 0
}

export function removeBioVaultEntry(credentialId: string): void {
  const map = readVaultMap()
  delete map[credentialId]
  writeVaultMap(map)
}

export function clearAllBioVaults(): void {
  try {
    localStorage.removeItem(BIO_VAULT_KEY)
  } catch (e) {
    logger.error('[Biometric] Failed to clear bio vaults:', e)
  }
}

function bufferToBase64URL(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomChallenge(): string {
  const challenge = new Uint8Array(32)
  crypto.getRandomValues(challenge)
  return bufferToBase64URL(challenge)
}

function prfEnabled(response: { clientExtensionResults?: unknown }): boolean {
  return (
    (response.clientExtensionResults as PRFClientExtensionResults | undefined)?.prf?.enabled ===
    true
  )
}

function prfFirst(response: { clientExtensionResults?: unknown }): ArrayBuffer | null {
  const first = (response.clientExtensionResults as PRFClientExtensionResults | undefined)?.prf
    ?.results?.first
  return first ?? null
}

async function evaluatePrfAssertion(input: {
  rpId?: string
  credentialId: string
  transports?: string[]
  salt: Uint8Array
}): Promise<ArrayBuffer> {
  const optionsJSON = {
    challenge: randomChallenge(),
    ...(input.rpId ? { rpId: input.rpId } : {}),
    allowCredentials: [
      { id: input.credentialId, type: 'public-key' as const, transports: input.transports }
    ],
    userVerification: 'required' as const,
    timeout: 60000,
    extensions: { prf: { eval: { first: input.salt } } }
  }
  const response = await startAuthentication({
    optionsJSON
  } as unknown as Parameters<typeof startAuthentication>[0])
  const first = prfFirst(response)
  if (!first) throw new Error('PRF_UNAVAILABLE')
  return first
}

async function storeBioVault(
  credentialId: string,
  recoveryPhrase: string,
  prfOutput: ArrayBuffer,
  saltB64: string
): Promise<void> {
  const { ciphertext, iv } = await encryptData(recoveryPhrase, prfOutput, credentialId)
  const map = readVaultMap()
  map[credentialId] = { ciphertext, iv, salt: saltB64 }
  writeVaultMap(map)
}

async function createPrfRegistration(
  rawOptions: Record<string, unknown> | PublicKeyCredentialCreationOptionsJSON,
  recoveryPhrase: string,
  requirePrf: boolean
): Promise<{ attResp: RegistrationResponseJSON; bioVaultStored: boolean }> {
  const sodium = await getSodium()
  const salt = await randomPrfSalt()
  const saltB64 = sodium.to_base64(salt, sodium.base64_variants.ORIGINAL)

  const authOptions = {
    optionsJSON: {
      ...rawOptions,
      extensions: {
        ...(rawOptions.extensions as Record<string, unknown>),
        prf: { eval: { first: salt } }
      } as unknown
    } as PublicKeyCredentialCreationOptionsJSON
  }

  const attResp = await startRegistration(
    authOptions as unknown as Parameters<typeof startRegistration>[0]
  )
  if (!prfEnabled(attResp)) {
    if (requirePrf) throw new Error('Device does not support WebAuthn PRF.')
    return { attResp: attResp as RegistrationResponseJSON, bioVaultStored: false }
  }

  let prf = prfFirst(attResp)
  if (!prf) {
    try {
      prf = await evaluatePrfAssertion({
        rpId: (rawOptions as { rp?: { id?: string } }).rp?.id,
        credentialId: attResp.id,
        transports: attResp.response.transports,
        salt
      })
    } catch (error) {
      if (requirePrf) throw error
      return { attResp: attResp as RegistrationResponseJSON, bioVaultStored: false }
    }
  }
  if (!prf) {
    if (requirePrf) throw new Error('PRF_UNAVAILABLE')
    return { attResp: attResp as RegistrationResponseJSON, bioVaultStored: false }
  }

  try {
    await storeBioVault(attResp.id, recoveryPhrase, prf, saltB64)
  } catch (error) {
    if (requirePrf) throw error
    return { attResp: attResp as RegistrationResponseJSON, bioVaultStored: false }
  }
  return { attResp: attResp as RegistrationResponseJSON, bioVaultStored: true }
}

export async function setupBiometricUnlock(
  rawOptions: Record<string, unknown> | PublicKeyCredentialCreationOptionsJSON,
  recoveryPhrase: string
): Promise<RegistrationResponseJSON> {
  const { attResp } = await createPrfRegistration(rawOptions, recoveryPhrase, true)
  return attResp
}

export async function setupBiometricUnlockForRegistration(
  rawOptions: Record<string, unknown> | PublicKeyCredentialCreationOptionsJSON,
  recoveryPhrase: string
): Promise<{ attResp: RegistrationResponseJSON; bioVaultStored: boolean }> {
  return createPrfRegistration(rawOptions, recoveryPhrase, false)
}

export async function setupBiometricUnlockWithExistingCredentials(
  input: { rpID: string; credentials: Array<{ id: string; transports?: string[] }> },
  recoveryPhrase: string
): Promise<{ credentialId: string }> {
  if (input.credentials.length === 0) throw new Error('NO_WEBAUTHN_CREDENTIAL')

  const sodium = await getSodium()
  const salt = await randomPrfSalt()
  const saltB64 = sodium.to_base64(salt, sodium.base64_variants.ORIGINAL)

  const optionsJSON = {
    challenge: randomChallenge(),
    rpId: input.rpID,
    allowCredentials: input.credentials.map((credential) => ({
      id: credential.id,
      type: 'public-key' as const,
      transports: credential.transports
    })),
    userVerification: 'required' as const,
    timeout: 60000,
    extensions: { prf: { eval: { first: salt } } }
  }

  const response = await startAuthentication({
    optionsJSON
  } as unknown as Parameters<typeof startAuthentication>[0])
  const prf = prfFirst(response)
  if (!prf) throw new Error('PRF_UNAVAILABLE')

  await storeBioVault(response.id, recoveryPhrase, prf, saltB64)
  return { credentialId: response.id }
}

export async function unlockWithBiometric(
  rawOptions: Record<string, unknown> | PublicKeyCredentialRequestOptionsJSON
): Promise<{
  authResp: AuthenticationResponseJSON
  recoveryPhrase: string | null
  credentialId: string | null
}> {
  const vaultMap = readVaultMap()
  const legacySalt = await getPrfSalt()

  const evalByCredential: Record<string, { first: ArrayBuffer }> = {}
  for (const [id, entry] of Object.entries(vaultMap)) {
    evalByCredential[id] = {
      first: entry.salt ? base64ToBuffer(entry.salt) : (legacySalt.buffer as ArrayBuffer)
    }
  }
  const hasPerCredentialSalt = Object.keys(evalByCredential).length > 0

  const authOptions = {
    optionsJSON: {
      ...rawOptions,
      extensions: {
        ...(rawOptions.extensions as Record<string, unknown>),
        prf: hasPerCredentialSalt ? { evalByCredential } : { eval: { first: legacySalt } }
      } as unknown
    } as PublicKeyCredentialRequestOptionsJSON
  }

  const asseResp = await startAuthentication(
    authOptions as unknown as Parameters<typeof startAuthentication>[0]
  )
  let recoveryPhrase: string | null = null

  const credentialId = asseResp.id
  const vault = vaultMap[credentialId]

  if (vault) {
    try {
      const keyBuffer = prfFirst(asseResp)
      if (keyBuffer) {
        recoveryPhrase = await decryptData(
          vault.ciphertext,
          vault.iv,
          keyBuffer,
          credentialId,
          vault.salt === undefined
        )
      }
    } catch (e) {
      logger.error('[Biometric] Decryption failed:', e)
    }
  }

  return { authResp: asseResp as AuthenticationResponseJSON, recoveryPhrase, credentialId }
}
