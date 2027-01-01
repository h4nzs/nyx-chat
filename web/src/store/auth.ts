// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { createWithEqualityFn } from 'zustand/traditional'
import {
  buildBundleV2Message,
  MinimalUserSchema,
  mlDsaGetPublicKey,
  PQ_V2_DOMAINS
} from '@nyx/shared'
import { authFetch, api, ApiError } from '@lib/api'
import {
  attestationErrorKey,
  createRegistrationAttestation,
  isAttestationRequiredError,
  isDeviceUnattestableError,
  type RegistrationAttestation
} from '@lib/registerAttestation'
import { useModalStore } from './modal'
import toast from 'react-hot-toast'
import {
  getEncryptedKeys,
  saveEncryptedKeys,
  clearKeys,
  hasStoredKeys,
  getDeviceAutoUnlockKey,
  getDeviceAutoUnlockKeys,
  saveDeviceAutoUnlockKeys,
  setDeviceAutoUnlockReady,
  setAutoUnlockIdentity,
  saveKtIdentifier,
  getKtIdentifier,
  clearKtIdentifier
} from '@lib/keyStorage'
import type { RetrievedKeys } from '@lib/crypto-worker-proxy'
import { getBrowserFingerprint } from '@utils/fingerprint'
import type { User } from '@nyx/shared'
import i18n from '../i18n'
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText'

const apiErrorText = (error: unknown): string =>
  formatApiOrLocalError(
    error,
    apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)),
    i18n.t('errors:api_unknown')
  )
import { prefetchAppChunks } from '@lib/prefetch'
import { isPushSupported } from '@lib/pushSupport'
import { createLogger } from '../lib/logger'
import { markPerf, measurePerf } from '@lib/perfMarks'

const logger = createLogger('store/auth')

let logoutInFlight: Promise<void> | null = null

export const isLogoutInProgress = (): boolean => logoutInFlight !== null

export const getDeviceName = () => {
  const ua = navigator.userAgent
  let browser = 'Web Browser'
  let os = 'Unknown OS'

  if (ua.includes('Firefox')) browser = 'Firefox'
  else if (ua.includes('Edg')) browser = 'Edge'
  else if (ua.includes('Chrome')) browser = 'Chrome'
  else if (ua.includes('Safari') && !ua.includes('Chrome')) browser = 'Safari'

  if (ua.includes('Win')) os = 'Windows'
  else if (ua.includes('Mac')) os = 'MacOS'
  else if (ua.includes('Linux')) os = 'Linux'
  else if (ua.includes('Android')) os = 'Android'
  else if (ua.includes('like Mac')) os = 'iOS'

  return `${browser} on ${os}`
}

let isSettingUpKeys = false
let lastPrekeySetup = 0

export async function setupAndUploadPreKeyBundle() {
  if (isSettingUpKeys) return
  const now = Date.now()
  if (now - lastPrekeySetup < 60000) return

  isSettingUpKeys = true

  try {
    const { getSodiumLib } = await import('@utils/crypto')

    const { getPqEncryptionKeyPair, getPqSignedPreKeyPair, getSigningV2KeyPair } =
      useAuthStore.getState()

    const sodium = await getSodiumLib()
    const { publicKey: pqIdentityKey } = await getPqEncryptionKeyPair()
    const { publicKey: pqSignedPreKey } = await getPqSignedPreKeyPair()

    const pqIdentityKeyB64 = sodium.to_base64(
      pqIdentityKey,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )

    const signingV2Keys = await getSigningV2KeyPair()
    if (!signingV2Keys) throw new Error('Device ML-DSA verification key is unavailable.')
    const signingKeyV2B64 = sodium.to_base64(
      signingV2Keys.publicKey,
      sodium.base64_variants.URLSAFE_NO_PADDING
    )
    const message = buildBundleV2Message({
      pqIdentityKey,
      pqSignedPreKey,
      signingKeyV2: signingV2Keys.publicKey
    })
    const { workerMlDsaSign } = await import('@lib/crypto-worker-proxy')
    const signatureV2 = await workerMlDsaSign(
      message,
      signingV2Keys.secretKey,
      PQ_V2_DOMAINS.BUNDLE
    )

    const encryptedPrivateKeys = await getEncryptedKeys()

    const ktIdentifier = await getKtIdentifier()

    const bundle = {
      pqIdentityKey: pqIdentityKeyB64,
      signingKeyV2: signingKeyV2B64,
      signatureV2: sodium.to_base64(signatureV2, sodium.base64_variants.URLSAFE_NO_PADDING),
      ...(ktIdentifier ? { usernameHash: ktIdentifier } : {}),
      ...(encryptedPrivateKeys ? { encryptedPrivateKeys } : {}),
      signedPreKey: {
        pqKey: sodium.to_base64(pqSignedPreKey, sodium.base64_variants.URLSAFE_NO_PADDING)
      }
    }
    await authFetch('/api/keys/prekey-bundle', {
      method: 'POST',
      body: JSON.stringify(bundle)
    })

    lastPrekeySetup = Date.now()
    await (await import('@utils/crypto')).checkAndRefillOneTimePreKeys()
  } catch (e) {
    logger.error('Failed to set up and upload pre-key bundle:', e)
    throw e
  } finally {
    isSettingUpKeys = false
  }
}

export type { User }

type State = {
  user: User | null
  accessToken: string | null
  isLoading: boolean
  isBootstrapping: boolean
  isInitializingCrypto: boolean
  sendReadReceipts: boolean
  hasRestoredKeys: boolean
  isUnlocking: boolean
  blockedUserIds: string[]
  // Bumped on every login so a stale force_logout from an earlier session is ignored.
  loginGeneration: number
}

type RegisterResponse = {
  phrase: string
  userId: string
}

type Actions = {
  bootstrap: (force?: boolean) => Promise<void>
  tryAutoUnlock: () => Promise<boolean>
  lockApp: () => void
  login: (usernameHash: string, password: string, restoredNotSynced?: boolean) => Promise<void>
  registerAndGeneratePhrase: (data: {
    encryptedProfile: string
    usernameHash: string
    password: string
    turnstileToken?: string
  }) => Promise<RegisterResponse>

  logout: () => Promise<void>
  emergencyLogout: () => Promise<void>
  getPqEncryptionKeyPair: () => Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }>
  getPqSignedPreKeyPair: () => Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }>
  getSigningV2KeyPair: () => Promise<{ publicKey: Uint8Array; secretKey: Uint8Array } | undefined>
  getMasterSeed: () => Promise<Uint8Array | undefined>
  getMasterSeedIfUnlocked: () => Promise<Uint8Array | undefined>
  setUser: (user: User) => void
  setAccessToken: (token: string | null) => void
  updateProfile: (data: { encryptedProfile: string }) => Promise<void>
  updateAvatar: (avatar: File) => Promise<{ url: string; key: string; type: string }>
  setReadReceipts: (value: boolean) => void
  setHasRestoredKeys: (hasKeys: boolean) => void
  blockUser: (userId: string) => Promise<void>
  unblockUser: (userId: string) => Promise<void>
  loadBlockedUsers: () => Promise<void>
  setDecryptedKeys: (keys: RetrievedKeys, options?: { uploadPrekeyBundle?: boolean }) => void
  silentRefresh: () => Promise<boolean>
}

async function getReadyServiceWorker(timeoutMs = 1500): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
  ])
}

async function settleWithin<T>(
  promise: Promise<T>,
  label: string,
  ms = 5000
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          logger.warn(`[logout] ${label} exceeded ${ms} ms; continuing`)
          resolve(undefined)
        }, ms)
      })
    ])
  } catch (e) {
    logger.warn(`[logout] ${label} failed:`, e)
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function logoutMark(step: string): void {
  if (import.meta.env.DEV) logger.debug(`[logout] ${step}`)
}

let privateKeysCache: RetrievedKeys | null = null
type PqKeyPair = { publicKey: Uint8Array; privateKey: Uint8Array }
let pqEncryptionKeyPairCache: { seed: Uint8Array; keyPair: PqKeyPair } | null = null
let pqSignedPreKeyPairCache: { seed: Uint8Array; keyPair: PqKeyPair } | null = null

let preparedUnlock: { password: string; encryptedKeys: string; keys: RetrievedKeys } | null = null

// Runs in parallel with the username hash so only one Argon2 derivation blocks login.
export async function prepareDeviceUnlockKeys(password: string): Promise<void> {
  if (!password) return
  try {
    const encryptedKeys = await getEncryptedKeys()
    if (!encryptedKeys) return
    if (
      preparedUnlock &&
      preparedUnlock.password === password &&
      preparedUnlock.encryptedKeys === encryptedKeys
    ) {
      return
    }
    const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')
    markPerf('login:kdf:start')
    const result = await retrievePrivateKeys(encryptedKeys, password)
    markPerf('login:kdf:end')
    measurePerf('login:kdf', 'login:kdf:start', 'login:kdf:end')
    if (result.success && result.keys) {
      preparedUnlock = { password, encryptedKeys, keys: result.keys }
    }
  } catch {}
}

export function seedPreparedUnlockKeys(
  password: string,
  encryptedKeys: string,
  keys: RetrievedKeys
): void {
  preparedUnlock = { password, encryptedKeys, keys }
}

function takePreparedUnlockKeys(password: string, encryptedKeys: string): RetrievedKeys | null {
  if (!preparedUnlock) return null
  if (preparedUnlock.password !== password || preparedUnlock.encryptedKeys !== encryptedKeys) {
    return null
  }
  const keys = preparedUnlock.keys
  preparedUnlock = null
  return keys
}

function clearPrivateKeyMaterial(): void {
  privateKeysCache = null
  pqEncryptionKeyPairCache = null
  pqSignedPreKeyPairCache = null
}

let refreshPromise: Promise<boolean> | null = null
let keysRetrievalPromise: Promise<RetrievedKeys> | null = null

// Only 'auth' may log out: a network or 5xx failure must not revoke the token family.
let lastRefreshFailureKind: 'auth' | 'transient' | null = null

export function getLastRefreshFailureKind(): 'auth' | 'transient' | null {
  return lastRefreshFailureKind
}

export const useAuthStore = createWithEqualityFn<State & Actions>((set, get) => {
  const savedUser = localStorage.getItem('user')
  const savedReadReceipts = localStorage.getItem('sendReadReceipts')

  let initialUser: User | null = null
  if (savedUser) {
    try {
      const parsedData = JSON.parse(savedUser)
      const validated = MinimalUserSchema.safeParse(parsedData)
      if (validated.success) {
        initialUser = validated.data
      } else {
        logger.warn('[Zustand Persist] Corrupted user data in localStorage, dropping...')
        localStorage.removeItem('user')
      }
    } catch {
      logger.warn('[Zustand Persist] Invalid JSON in localStorage, dropping...')
      localStorage.removeItem('user')
    }
  }

  const retrieveAndCacheKeys = async (): Promise<RetrievedKeys> => {
    if (privateKeysCache) {
      return privateKeysCache
    }
    if (keysRetrievalPromise) {
      return keysRetrievalPromise
    }

    keysRetrievalPromise = (async () => {
      try {
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')

        const unlockedKeys = await getDeviceAutoUnlockKeys().catch(() => null)
        if (unlockedKeys) {
          privateKeysCache = unlockedKeys
          return unlockedKeys
        }

        let autoUnlockKey: string | undefined | null = null
        let encryptedKeys: string | undefined | null = null

        try {
          autoUnlockKey = await getDeviceAutoUnlockKey()
          encryptedKeys = await getEncryptedKeys()
        } catch (_e) {
          logger.error('Failed to read keys/auto-unlock info:', _e)
        }

        if (autoUnlockKey && encryptedKeys) {
          try {
            const result = await retrievePrivateKeys(encryptedKeys, autoUnlockKey)
            if (result.success) {
              privateKeysCache = result.keys
              return result.keys
            }
          } catch {}
        }

        const promptForPassword = async (
          retrieveFn: typeof retrievePrivateKeys
        ): Promise<RetrievedKeys> => {
          return new Promise((resolve, reject) => {
            let isSubmissionStarted = false
            let isResolvedOrRejected = false

            const unsubscribe = useModalStore.subscribe((state) => {
              if (!state.isPasswordPromptOpen && !isSubmissionStarted && !isResolvedOrRejected) {
                isResolvedOrRejected = true
                unsubscribe()
                setTimeout(() => {
                  reject(new Error('Password prompt closed without input.'))
                }, 100)
              }
            })

            const cleanup = () => {
              isResolvedOrRejected = true
              unsubscribe()
            }

            useModalStore.getState().showPasswordPrompt(async (password) => {
              if (isResolvedOrRejected) return

              if (password === null || password === undefined) {
                if (privateKeysCache) {
                  cleanup()
                  resolve(privateKeysCache)
                  return
                }
                cleanup()
                reject(new Error('Password not provided.'))
                return
              }

              if (!password) {
                cleanup()
                reject(new Error('Password not provided.'))
                return
              }

              isSubmissionStarted = true

              try {
                const keysInner = await getEncryptedKeys()
                if (!keysInner) {
                  cleanup()
                  reject(new Error('Encrypted private keys not found.'))
                  return
                }

                const result = await retrieveFn(keysInner, password)
                if (!result.success) {
                  const reason =
                    result.reason === 'incorrect_password'
                      ? 'Incorrect password.'
                      : `Failed to retrieve keys: ${result.reason}`
                  cleanup()
                  reject(new Error(reason))
                  return
                }

                cleanup()
                privateKeysCache = result.keys
                resolve(result.keys)
              } catch (e) {
                cleanup()
                reject(e)
              }
            })
          })
        }

        return await promptForPassword(retrievePrivateKeys)
      } finally {
        keysRetrievalPromise = null
      }
    })()

    return keysRetrievalPromise
  }

  return {
    user: initialUser,
    accessToken: null,
    isLoading: false,
    isBootstrapping: true,
    isInitializingCrypto: false,
    sendReadReceipts: savedReadReceipts ? JSON.parse(savedReadReceipts) : true,
    hasRestoredKeys: false,
    isUnlocking: false,
    blockedUserIds: [],
    loginGeneration: 0,

    setHasRestoredKeys: async (_hasKeys) => set({ hasRestoredKeys: await hasStoredKeys() }),
    setAccessToken: (token) => set({ accessToken: token }),
    setReadReceipts: (value) => {
      set({ sendReadReceipts: value })
      localStorage.setItem('sendReadReceipts', JSON.stringify(value))
    },

    tryAutoUnlock: async () => {
      let unlockedKeys: RetrievedKeys | null = null
      let autoUnlockKey: string | undefined | null = null
      let encryptedKeys: string | undefined | null = null
      try {
        unlockedKeys = await getDeviceAutoUnlockKeys().catch(() => null)
        if (!unlockedKeys) {
          autoUnlockKey = await getDeviceAutoUnlockKey()
          encryptedKeys = await getEncryptedKeys()
        }
      } catch (e) {
        logger.warn('[tryAutoUnlock] Failed to read stored unlock material:', e)
        return false
      }

      if (!unlockedKeys && (!autoUnlockKey || !encryptedKeys)) {
        return false
      }

      const finishUnlock = async (keys: RetrievedKeys): Promise<boolean> => {
        privateKeysCache = keys
        set({ hasRestoredKeys: true })
        await setDeviceAutoUnlockReady(true)

        import('./auth').then(({ setupAndUploadPreKeyBundle }) => {
          setupAndUploadPreKeyBundle().catch((e) =>
            logger.warn('[Auto-Heal] Failed to upload keys:', e)
          )
        })

        return true
      }

      set({ isInitializingCrypto: true })
      try {
        if (unlockedKeys) return await finishUnlock(unlockedKeys)
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')
        const result = await retrievePrivateKeys(encryptedKeys!, autoUnlockKey!)
        if (result.success) return await finishUnlock(result.keys)
        const reason = result.reason ?? 'unknown'
        logger.warn(`[tryAutoUnlock] Auto-unlock failed (decrypt): ${reason}`)
        toast.error(i18n.t('errors:auto_unlock_failed'), { id: 'auto-unlock-failed' })
        return false
      } catch (e) {
        logger.warn('[tryAutoUnlock] Error during auto-unlock:', e)
        toast.error(i18n.t('errors:auto_unlock_failed'), { id: 'auto-unlock-failed' })
        return false
      } finally {
        set({ isInitializingCrypto: false })
      }
    },

    lockApp: async () => {
      clearPrivateKeyMaterial()
      preparedUnlock = null
      set({ hasRestoredKeys: false })

      const { clearKeys, setDeviceAutoUnlockReady } = await import('@lib/keyStorage')
      await clearKeys()
      await setDeviceAutoUnlockReady(false)
    },

    setDecryptedKeys: async (keys: RetrievedKeys, options) => {
      pqEncryptionKeyPairCache = null
      pqSignedPreKeyPairCache = null
      privateKeysCache = keys
      set({ hasRestoredKeys: true })
      await setDeviceAutoUnlockReady(true)

      if (options?.uploadPrekeyBundle === false) return
      import('./auth').then(({ setupAndUploadPreKeyBundle }) => {
        setupAndUploadPreKeyBundle().catch((e) =>
          logger.warn('[Auto-Heal] Failed to upload keys:', e)
        )
      })
    },

    bootstrap: async (force = false) => {
      if (!force && get().accessToken && get().user) {
        set({ isBootstrapping: false })
        return
      }

      markPerf('bootstrap:start')
      set({ isBootstrapping: true })
      try {
        // Local unlock does not need the network; start it beside the session refresh.
        const hasStoredUser = !!localStorage.getItem('user')
        const preUnlock = hasStoredUser ? get().tryAutoUnlock() : null
        const ok = await get().silentRefresh()
        if (ok) {
          const me = await authFetch<User>('/api/users/me')
          set({ user: me })
          localStorage.setItem('user', JSON.stringify(me))
          if (preUnlock) await preUnlock
          else await get().tryAutoUnlock()
          set({ hasRestoredKeys: await hasStoredKeys() })
          get().loadBlockedUsers()

          prefetchAppChunks()
        } else if (getLastRefreshFailureKind() === 'auth') {
          await preUnlock?.catch(() => false)
          throw new ApiError(401, 'No session')
        } else {
          const me = await api<User>('/api/users/me')
          set({ user: me })
          localStorage.setItem('user', JSON.stringify(me))
          if (preUnlock) await preUnlock
          else await get().tryAutoUnlock()
          set({ hasRestoredKeys: await hasStoredKeys() })
          get().loadBlockedUsers()
          prefetchAppChunks()
        }
      } catch (error: unknown) {
        logger.debug(
          'Bootstrap failed (No session):',
          error instanceof Error ? error.message : error
        )

        const status = (error as { status?: unknown } | null)?.status
        const transient =
          status === undefined ||
          status === null ||
          status === 0 ||
          (typeof status === 'number' && status >= 500) ||
          lastRefreshFailureKind === 'transient'
        if (transient && (get().user || localStorage.getItem('user'))) {
          logger.warn('[Bootstrap] Network problem — local session kept, try again later.')
          set({ isBootstrapping: false })
          return
        }

        clearPrivateKeyMaterial()
        set({ user: null, accessToken: null, blockedUserIds: [] })
        localStorage.removeItem('user')
      } finally {
        markPerf('bootstrap:end')
        measurePerf('auth:bootstrap', 'bootstrap:start', 'bootstrap:end')
        set({ isBootstrapping: false })
      }
    },

    login: async (usernameHash, password, restoredNotSynced = false) => {
      markPerf('login:start')
      clearPrivateKeyMaterial()
      set({ isInitializingCrypto: true })

      try {
        let newPqPublicKey: string | undefined = undefined
        let newSigningKeyV2: string | undefined = undefined
        let newEncryptedPrivateKey: string | undefined = undefined

        const alreadyHasKeys = await hasStoredKeys()
        const existingDeviceId = localStorage.getItem('deviceId') || undefined
        let preloadedKeys: RetrievedKeys | null = null
        let preloadedEncryptedKeys: string | null = null

        if (alreadyHasKeys && !restoredNotSynced) {
          const localEncryptedKeys = await getEncryptedKeys()
          if (!localEncryptedKeys) throw new Error('Local keys missing unexpectedly.')

          const prepared = takePreparedUnlockKeys(password, localEncryptedKeys)
          let result: { success: true; keys: RetrievedKeys } | { success: false; reason?: string }
          if (prepared) {
            result = { success: true as const, keys: prepared }
          } else {
            markPerf('login:kdf:start')
            result = await (
              await import('@lib/crypto-worker-proxy')
            ).retrievePrivateKeys(localEncryptedKeys, password)
            markPerf('login:kdf:end')
            measurePerf('login:kdf', 'login:kdf:start', 'login:kdf:end')
          }
          if (result.success) {
            const { getSodiumLib } = await import('@utils/crypto')
            const sodium = await getSodiumLib()

            const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(
              result.keys.pqEncryption
            )

            newPqPublicKey = sodium.to_base64(
              pqEncryptionKeyPair.publicKey,
              sodium.base64_variants.URLSAFE_NO_PADDING
            )
            newSigningKeyV2 = sodium.to_base64(
              mlDsaGetPublicKey(result.keys.signingV2),
              sodium.base64_variants.URLSAFE_NO_PADDING
            )
            newEncryptedPrivateKey = localEncryptedKeys
            preloadedKeys = result.keys
            preloadedEncryptedKeys = localEncryptedKeys
          } else {
            throw new Error('Invalid password for local keys. Please recover your account.')
          }
        } else if (restoredNotSynced) {
          const localEncryptedKeys = await getEncryptedKeys()
          if (!localEncryptedKeys) throw new Error('Local keys missing unexpectedly after restore.')

          const prepared = takePreparedUnlockKeys(password, localEncryptedKeys)
          const result = prepared
            ? { success: true as const, keys: prepared }
            : await (
                await import('@lib/crypto-worker-proxy')
              ).retrievePrivateKeys(localEncryptedKeys, password)
          if (result.success) {
            const { getSodiumLib } = await import('@utils/crypto')
            const sodium = await getSodiumLib()

            const pqEncryptionKeyPair = sodium.crypto_kem_xwing_seed_keypair(
              result.keys.pqEncryption
            )

            newPqPublicKey = sodium.to_base64(
              pqEncryptionKeyPair.publicKey,
              sodium.base64_variants.URLSAFE_NO_PADDING
            )
            newSigningKeyV2 = sodium.to_base64(
              mlDsaGetPublicKey(result.keys.signingV2),
              sodium.base64_variants.URLSAFE_NO_PADDING
            )
            newEncryptedPrivateKey = localEncryptedKeys
            preloadedKeys = result.keys
            preloadedEncryptedKeys = localEncryptedKeys
          } else {
            throw new Error('Failed to read restored keys. Please restore your account again.')
          }
        }

        const fingerprint = await getBrowserFingerprint()
        const { getPersistentInstallationId } = await import('@utils/fingerprint')
        const installationId = await getPersistentInstallationId()
        markPerf('login:network:start')
        const res = await api<{
          user: User
          accessToken: string
          encryptedPrivateKey?: string
          deviceId?: string
        }>('/api/auth/login', {
          method: 'POST',
          headers: { 'X-Nyx-Fingerprint': fingerprint, 'X-Nyx-Installation-Id': installationId },
          body: JSON.stringify({
            usernameHash,
            password,
            deviceName: getDeviceName(),
            deviceId: existingDeviceId,
            pqPublicKey: newPqPublicKey,
            signingKeyV2: newSigningKeyV2,
            encryptedPrivateKey: newEncryptedPrivateKey
          })
        })
        markPerf('login:network:end')
        measurePerf('login:network', 'login:network:start', 'login:network:end')

        set({ isUnlocking: true, loginGeneration: get().loginGeneration + 1 })

        try {
          if (res.deviceId) {
            localStorage.setItem('deviceId', res.deviceId)
          }

          if (res.encryptedPrivateKey && !alreadyHasKeys) {
            await saveEncryptedKeys(res.encryptedPrivateKey)
          }

          const hasKeysNow = await hasStoredKeys()

          if (!hasKeysNow) {
            throw new Error('IDENTITY_RECOVERY_REQUIRED')
          }

          if (hasKeysNow) {
            try {
              const storedEncryptedKeys = await getEncryptedKeys()
              if (storedEncryptedKeys) {
                let unlockedKeys: RetrievedKeys | null = null
                if (preloadedKeys && storedEncryptedKeys === preloadedEncryptedKeys) {
                  unlockedKeys = preloadedKeys
                } else {
                  const prepared = takePreparedUnlockKeys(password, storedEncryptedKeys)
                  if (prepared) {
                    unlockedKeys = prepared
                  } else {
                    const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')
                    const result = await retrievePrivateKeys(storedEncryptedKeys, password)
                    if (!result.success) {
                      throw new Error(
                        `Login successful, but failed to decrypt keys: ${result.reason}`
                      )
                    }
                    unlockedKeys = result.keys
                  }
                }

                privateKeysCache = unlockedKeys
                await saveDeviceAutoUnlockKeys(unlockedKeys, res.user.id)
                await setDeviceAutoUnlockReady(true)
              }
            } catch (e) {
              logger.error('Failed to decrypt keys on login:', e)
              toast.error(
                i18n.t(
                  'errors:could_not_decrypt_your_stored_keys_pleas',
                  'Could not decrypt your stored keys. Please restore your account if the password has changed.'
                )
              )
            }
          }

          await saveKtIdentifier(usernameHash, res.user.id)

          set({
            user: res.user,
            accessToken: res.accessToken,
            hasRestoredKeys: hasKeysNow,
            blockedUserIds: []
          })
          localStorage.setItem('user', JSON.stringify(res.user))

          get().loadBlockedUsers()
          prefetchAppChunks()

          if (restoredNotSynced) {
            try {
              await setupAndUploadPreKeyBundle()
            } catch (e) {
              logger.error('Failed to sync restored keys:', e)
            }
          } else if (get().hasRestoredKeys) {
            setupAndUploadPreKeyBundle().catch((e) =>
              logger.error('Failed to upload pre-key bundle on login:', e)
            )
          } else {
            toast(
              'To enable secure messaging, restore your account from your recovery phrase in Settings.',
              { duration: 7000 }
            )
          }
        } finally {
          set({ isUnlocking: false })
        }

        try {
          await (await import('@utils/crypto')).resetOneTimePreKeys()
        } catch (e) {
          logger.error('Reset OTPK failed:', e)
        }
        const { connectSocket } = await import('@lib/transportClient')
        connectSocket()
        markPerf('login:end')
        measurePerf('login:total', 'login:start', 'login:end')
      } catch (error: unknown) {
        logger.error('Login error:', error)
        set({ user: null, accessToken: null })
        throw error
      } finally {
        set({ isInitializingCrypto: false })
      }
    },

    registerAndGeneratePhrase: async ({
      encryptedProfile,
      usernameHash,
      password,
      turnstileToken
    }) => {
      set({ isInitializingCrypto: true })
      try {
        const { registerAndGenerateKeys, retrievePrivateKeys } =
          await import('@lib/crypto-worker-proxy')
        markPerf('register:kdf:start')
        const {
          pqEncryptionPublicKeyB64,
          signingPublicKeyV2B64,
          encryptedPrivateKeys,
          phrase,
          keys: generatedKeys
        } = await registerAndGenerateKeys(password)
        markPerf('register:kdf:end')
        measurePerf('register:kdf', 'register:kdf:start', 'register:kdf:end')

        const { getFullDeviceIdentity } = await import('@utils/fingerprint')
        const { fingerprint, installationId } = await getFullDeviceIdentity()
        const registerOnce = (attestation?: RegistrationAttestation, unattested = false) =>
          api<{
            accessToken: string
            user: User
            deviceId?: string
            attestationTier?: string | null
          }>('/api/auth/register', {
            method: 'POST',
            headers: {
              'X-Nyx-Fingerprint': fingerprint,
              'X-Nyx-Installation-Id': installationId
            },
            body: JSON.stringify({
              usernameHash,
              password,
              encryptedProfile,
              pqPublicKey: pqEncryptionPublicKeyB64,
              signingKeyV2: signingPublicKeyV2B64,
              encryptedPrivateKeys,
              deviceName: getDeviceName(),
              turnstileToken,
              ...(attestation ? { attestation } : {}),
              ...(unattested ? { attestationUnavailable: true } : {})
            })
          })

        let res: Awaited<ReturnType<typeof registerOnce>>
        markPerf('register:network:start')
        try {
          res = await registerOnce()
        } catch (error) {
          if (!isAttestationRequiredError(error)) throw error
          try {
            res = await registerOnce(await createRegistrationAttestation())
          } catch (attestationError) {
            if (!isDeviceUnattestableError(attestationError)) {
              toast.error(
                i18n.t(
                  `errors:${attestationErrorKey(attestationError)}`,
                  'Registration was rejected: this device could not provide the required hardware attestation.'
                )
              )
              throw attestationError
            }
            try {
              res = await registerOnce(undefined, true)
            } catch (unattestedError) {
              toast.error(
                i18n.t(
                  `errors:${attestationErrorKey(attestationError)}`,
                  'Registration requires device verification, which this device cannot provide.'
                )
              )
              throw unattestedError
            }
          }
        }

        markPerf('register:network:end')
        measurePerf('register:network', 'register:network:start', 'register:network:end')
        if (res.deviceId) {
          localStorage.setItem('deviceId', res.deviceId)
        }

        setAutoUnlockIdentity(res.user.id)
        await saveEncryptedKeys(encryptedPrivateKeys)

        let unlockedKeys: RetrievedKeys | null = generatedKeys ?? null
        if (!unlockedKeys) {
          try {
            const result = await retrievePrivateKeys(encryptedPrivateKeys, password)
            if (result.success) unlockedKeys = result.keys
          } catch (_e) {}
        }
        if (unlockedKeys) {
          privateKeysCache = unlockedKeys
          await saveDeviceAutoUnlockKeys(unlockedKeys, res.user.id)
        }
        await setDeviceAutoUnlockReady(true)
        set({ hasRestoredKeys: true })

        await saveKtIdentifier(usernameHash, res.user.id)

        set({
          user: res.user,
          accessToken: res.accessToken,
          loginGeneration: get().loginGeneration + 1
        })
        localStorage.setItem('user', JSON.stringify(res.user))

        setupAndUploadPreKeyBundle().catch((e) =>
          logger.error('Failed to upload initial pre-key bundle:', e)
        )
        prefetchAppChunks()

        return { phrase, userId: res.user.id }
      } finally {
        set({ isInitializingCrypto: false })
      }
    },

    logout: async () => {
      if (logoutInFlight) return logoutInFlight
      logoutInFlight = (async () => {
        let pushEndpoint: string | null = null
        logoutMark('start')
        try {
          if (isPushSupported()) {
            const registration = await getReadyServiceWorker(1500)
            if (registration) {
              const subscription = await settleWithin(
                registration.pushManager.getSubscription(),
                'pushManager.getSubscription',
                3000
              )
              pushEndpoint = subscription?.endpoint ?? null
            }
          }
        } catch (e) {
          logger.warn('Push subscription cannot be read on logout:', e)
        }
        logoutMark(`push done (endpoint ${pushEndpoint ? 'present' : 'absent'})`)

        try {
          logoutMark('POST /api/auth/logout')
          await settleWithin(
            api('/api/auth/logout', {
              method: 'POST',
              ...(pushEndpoint ? { body: JSON.stringify({ endpoint: pushEndpoint }) } : {})
            }),
            'POST /api/auth/logout',
            8000
          )
          logoutMark('POST done')
          if (pushEndpoint) {
            const registration = await getReadyServiceWorker(1500)
            if (registration) {
              await registration.pushManager
                .getSubscription()
                .then((subscription) => subscription?.unsubscribe())
                .catch(() => {})
            }
          }
        } catch (e) {
          logger.error('Logout error', e)
        } finally {
          clearPrivateKeyMaterial()
          preparedUnlock = null

          localStorage.removeItem('user')
          set({ user: null, accessToken: null, hasRestoredKeys: false })
          try {
            const { disconnectSocket } = await import('@lib/transportClient')
            disconnectSocket()
          } catch (e) {
            logger.warn('disconnectSocket on logout failed:', e)
          }
          const [{ useConversationStore }, { useMessageStore }, { useStoryStore }] =
            await Promise.all([import('./conversation'), import('./message'), import('./story')])
          useConversationStore.getState().reset()
          useMessageStore.getState().reset()
          useStoryStore.getState().reset()
          logoutMark('sync state reset done')

          await settleWithin(
            (async () => {
              logoutMark('local cleanup start')
              await clearKeys()
              logoutMark('clearKeys done')
              const { resetSessionCaches } = await import('@lib/sessionCaches')
              await resetSessionCaches()
              logoutMark('session caches cleared')
              await clearKtIdentifier()
              logoutMark('clearKtIdentifier done')
              logoutMark('clearKtStates start')
              const { clearKtStates } = await import('../lib/ktMonitoring')
              await clearKtStates()
              logoutMark('clearKtStates done')
              const { clearPrivacyEvidence } = await import('../lib/privacyEvidence')
              await clearPrivacyEvidence()
              logoutMark('clearPrivacyEvidence done')
              const { clearReconnectTimer } = await import('./connection')
              clearReconnectTimer()
              logoutMark('clearReconnectTimer done')
              const { clearBlobCache } = await import('../utils/blobCache')
              clearBlobCache()
              logoutMark('clearBlobCache done')
            })(),
            'local session cleanup',
            10000
          )
          logoutMark('done')
        }
      })().finally(() => {
        logoutInFlight = null
      })
      return logoutInFlight
    },

    emergencyLogout: async () => {
      try {
        await api('/api/auth/logout-all', { method: 'POST' }).catch((e) =>
          logger.error('Server kill failed:', e)
        )

        if (isPushSupported()) {
          const registration = await getReadyServiceWorker(1500)
          if (registration) {
            const subscription = await registration.pushManager.getSubscription()
            if (subscription) await subscription.unsubscribe()
          }
        }
      } catch (e) {
        logger.error('Emergency logout error', e)
      } finally {
        clearPrivateKeyMaterial()
        preparedUnlock = null

        const { executeLocalWipe } = await import('@lib/nukeProtocol')
        await executeLocalWipe('/login')

        set({ user: null, accessToken: null })
        const { disconnectSocket } = await import('@lib/transportClient')
        disconnectSocket()
        const { clearBlobCache } = await import('../utils/blobCache')
        clearBlobCache()

        const [{ useConversationStore }, { useMessageStore }] = await Promise.all([
          import('./conversation'),
          import('./message')
        ])
        useConversationStore.getState().reset()
        useMessageStore.getState().reset()
      }
    },

    updateProfile: async (data) => {
      const updatedUser = await authFetch<User>('/api/users/me', {
        method: 'PUT',
        body: JSON.stringify(data)
      })
      set((state) => {
        const newUser = { ...state.user!, ...updatedUser }
        localStorage.setItem('user', JSON.stringify(newUser))
        return { user: newUser }
      })
      toast.success(i18n.t('common:profile_updated', 'Profile updated!'))
    },

    updateAvatar: async (avatar: File) => {
      const toastId = toast.loading(i18n.t('common:processing_avatar', 'Processing avatar...'))
      try {
        const { uploadEncryptedAvatar } = await import('@lib/encryptedAvatar')
        toast.loading(i18n.t('common:uploading_to_cloud', 'Uploading to Cloud...'), { id: toastId })
        const uploaded = await uploadEncryptedAvatar(avatar, 'avatars')
        toast.success(
          i18n.t('common:avatar_uploaded', 'Avatar uploaded! (Profile update required)'),
          { id: toastId }
        )
        return uploaded
      } catch (e: unknown) {
        logger.error(e)
        const sanitizeFailed = e instanceof Error && e.name === 'MediaSanitizationError'
        toast.error(
          sanitizeFailed
            ? i18n.t(
                'errors:image_sanitization_failed',
                'This image could not be cleaned before sending. Try a different image.'
              )
            : i18n.t('errors:update_failed', { error: apiErrorText(e) }),
          { id: toastId }
        )
        throw e
      }
    },

    async getMasterSeed() {
      const keys = await retrieveAndCacheKeys()
      return keys.masterSeed
    },
    async getMasterSeedIfUnlocked() {
      if (privateKeysCache) return privateKeysCache.masterSeed
      try {
        const unlockedKeys = await getDeviceAutoUnlockKeys().catch(() => null)
        if (unlockedKeys) {
          privateKeysCache = unlockedKeys
          return unlockedKeys.masterSeed
        }
        const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')
        const autoUnlockKey = await getDeviceAutoUnlockKey()
        if (!autoUnlockKey) return undefined
        const encryptedKeys = await getEncryptedKeys()
        if (!encryptedKeys) return undefined
        const result = await retrievePrivateKeys(encryptedKeys, autoUnlockKey)
        if (!result.success) return undefined
        privateKeysCache = result.keys
        return result.keys.masterSeed
      } catch {
        return undefined
      }
    },
    async getPqEncryptionKeyPair() {
      const keys = await retrieveAndCacheKeys()
      if (!keys.pqEncryption) throw new Error('PQ Encryption key missing')
      if (pqEncryptionKeyPairCache?.seed === keys.pqEncryption) {
        return pqEncryptionKeyPairCache.keyPair
      }
      const { getSodiumLib } = await import('@utils/crypto')
      const sodium = await getSodiumLib()
      const keyPair = sodium.crypto_kem_xwing_seed_keypair(keys.pqEncryption) as PqKeyPair
      pqEncryptionKeyPairCache = { seed: keys.pqEncryption, keyPair }
      return keyPair
    },
    async getPqSignedPreKeyPair() {
      const keys = await retrieveAndCacheKeys()
      if (!keys.pqSignedPreKey) throw new Error('PQ Signed PreKey missing')
      if (pqSignedPreKeyPairCache?.seed === keys.pqSignedPreKey) {
        return pqSignedPreKeyPairCache.keyPair
      }
      const { getSodiumLib } = await import('@utils/crypto')
      const sodium = await getSodiumLib()
      const keyPair = sodium.crypto_kem_xwing_seed_keypair(keys.pqSignedPreKey) as PqKeyPair
      pqSignedPreKeyPairCache = { seed: keys.pqSignedPreKey, keyPair }
      return keyPair
    },
    async getSigningV2KeyPair() {
      const keys = await retrieveAndCacheKeys()
      if (!keys.signingV2) return undefined
      return { publicKey: mlDsaGetPublicKey(keys.signingV2), secretKey: keys.signingV2 }
    },
    setUser: (user) => {
      set({ user })
      localStorage.setItem('user', JSON.stringify(user))
    },

    blockUser: async (userId) => {
      const toastId = toast.loading(i18n.t('common:blocking_user', 'Blocking user...'))
      try {
        await authFetch(`/api/users/${userId}/block`, { method: 'POST' })
        const { rotateOwnMailboxHandlesForBlockedUser } = await import('@lib/mailboxRotation')
        const rotationFailures = await rotateOwnMailboxHandlesForBlockedUser(userId)
        if (rotationFailures.length > 0) {
          toast.error(
            i18n.t(
              'common:user_blocked_handle_rotation_failed',
              'User blocked, but mailbox handle rotation failed. Messages may still arrive on the old handle.'
            ),
            { id: toastId }
          )
        } else {
          toast.success(i18n.t('common:user_blocked', 'User blocked'), { id: toastId })
        }
        set((state) => ({ blockedUserIds: [...state.blockedUserIds, userId] }))
      } catch (error: unknown) {
        toast.error(i18n.t('errors:block_failed', { error: apiErrorText(error) }), { id: toastId })
        throw error
      }
    },

    unblockUser: async (userId) => {
      const toastId = toast.loading(i18n.t('common:unblocking_user', 'Unblocking user...'))
      try {
        await authFetch(`/api/users/${userId}/block`, { method: 'DELETE' })
        const { clearOwnMailboxHandlesForUnblockedUser } = await import('@lib/mailboxRotation')
        await clearOwnMailboxHandlesForUnblockedUser(userId).catch(() => {})
        toast.success(i18n.t('common:user_unblocked_plain', 'User unblocked'), { id: toastId })
        set((state) => ({ blockedUserIds: state.blockedUserIds.filter((id) => id !== userId) }))
      } catch (error: unknown) {
        toast.error(i18n.t('errors:unblock_failed', { error: apiErrorText(error) }), {
          id: toastId
        })
        throw error
      }
    },

    loadBlockedUsers: async () => {
      try {
        const blockedUsers = await authFetch<{ id: string }[]>('/api/users/me/blocked')
        const blockedIds = blockedUsers.map((user) => user.id)
        set({ blockedUserIds: blockedIds })
      } catch (error) {
        logger.error('Failed to load blocked users:', error)
      }
    },

    silentRefresh: async () => {
      const currentUser = get().user
      if (currentUser?.role === 'GUEST' || currentUser?.id?.startsWith('guest_')) return false

      if (refreshPromise) return refreshPromise
      lastRefreshFailureKind = null

      refreshPromise = (async () => {
        try {
          const { api } = await import('@lib/api')
          const { runExclusive } = await import('@lib/refreshLock')
          const { refreshWithRetry } = await import('@lib/refreshRetry')

          const doRefresh = async () => {
            const data = await refreshWithRetry(
              async () =>
                runExclusive(async () => {
                  try {
                    await api('/api/users/me')
                    return { accessToken: get().accessToken ?? undefined }
                  } catch {}
                  return await api<Record<string, unknown>>('/api/auth/refresh', {
                    method: 'POST'
                  })
                }),
              3,
              400,
              (kind) => {
                lastRefreshFailureKind = kind
              }
            )
            if (data && typeof data.accessToken === 'string') {
              set({ accessToken: data.accessToken })
              return true
            }
            return false
          }

          try {
            await api('/api/users/me')
            return true
          } catch {}
          if (typeof navigator !== 'undefined' && navigator.locks?.request) {
            return await navigator.locks.request('nyx-silent-refresh', async () => {
              try {
                await api('/api/users/me')
                return true
              } catch {
                return await doRefresh()
              }
            })
          }

          return await doRefresh()
        } finally {
          refreshPromise = null
        }
      })()

      return refreshPromise
    }
  }
}, Object.is)

;(globalThis as Record<string, unknown>).__nyxAuthStore = useAuthStore
