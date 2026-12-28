// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState, useEffect, useRef, Suspense, lazy } from 'react'
import { Link, useNavigate, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { prepareDeviceUnlockKeys, useAuthStore, type User } from '../store/auth'
import { useShallow } from 'zustand/react/shallow'
import { useModalStore } from '../store/modal'
import AuthForm from '../components/AuthForm'
import { IoFingerPrint } from 'react-icons/io5'
import { platformAuthenticatorIsAvailable } from '@simplewebauthn/browser'
import { api } from '@lib/api'
import { retrievePrivateKeys, restoreFromPhrase, hashUsername } from '@lib/crypto-worker-proxy'
import { getEncryptedKeys, checkPanicPassword } from '@lib/keyStorage'
import { unlockWithBiometric, removeBioVaultEntry } from '@lib/biometricUnlock'
import { executeLocalWipe } from '@lib/nukeProtocol'
import { loginNoticeFromSearch } from '@lib/loginNotice'
import toast from 'react-hot-toast'
import { FiLock, FiKey, FiShield, FiSmartphone, FiUpload, FiCpu } from 'react-icons/fi'
import SEO from '../components/SEO'
import LanguageSwitcher from '../components/LanguageSwitcher'
import ModalBase from '../components/ui/ModalBase'
import { createLogger } from '../lib/logger'
import { markPerf, measurePerf } from '@lib/perfMarks'

const logger = createLogger('pages/Login')

const BackupRestoreModal = lazy(() => import('../components/BackupRestoreModal'))

export default function Login() {
  const { t } = useTranslation(['auth', 'common', 'settings'])
  const [error, setError] = useState('')
  const [isBiometricsAvailable, setIsBiometricsAvailable] = useState(false)
  const [showRecoveryOptions, setShowRecoveryOptions] = useState(false)
  const [showBackupRestore, setShowBackupRestore] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()

  const loginNotice = loginNoticeFromSearch(location.search)

  const { login, user, accessToken, hasRestoredKeys, isUnlocking } = useAuthStore(
    useShallow((s) => ({
      login: s.login,
      user: s.user,
      accessToken: s.accessToken,
      hasRestoredKeys: s.hasRestoredKeys,
      isUnlocking: s.isUnlocking
    }))
  )

  const dismissedRecoveryForUserId = useRef<string | null>(null)

  useEffect(() => {
    measurePerf('boot:shell-ready', 'boot:start')
  }, [])

  useEffect(() => {
    // Keys are still unlocking, so the recovery modal must not flash on the same device.
    if (isUnlocking) return

    if (accessToken && user && !hasRestoredKeys && dismissedRecoveryForUserId.current !== user.id) {
      setShowRecoveryOptions(true)
    }

    if (accessToken && user && hasRestoredKeys) {
      setShowRecoveryOptions(false)
    }
  }, [accessToken, user, hasRestoredKeys, isUnlocking])

  const dismissRecoveryOptions = () => {
    if (user) dismissedRecoveryForUserId.current = user.id
    setShowRecoveryOptions(false)
  }

  useEffect(() => {
    platformAuthenticatorIsAvailable().then((available: boolean) => {
      setIsBiometricsAvailable(available)
    })
  }, [])

  const handleLogin = async (data: { a: string; b?: string }) => {
    if (!data.a || !data.b) {
      setError(t('auth:errors.required_both'))
      return
    }
    try {
      const restoredNotSynced = location.state?.restoredNotSynced === true

      const isPanic = await checkPanicPassword(data.b)
      if (isPanic) {
        const toastId = toast.loading(t('auth:status.authenticating'))
        setTimeout(async () => {
          try {
            await executeLocalWipe()
          } catch (e) {
            logger.error('Wipe failed', e)
          } finally {
            toast.dismiss(toastId)
          }
        }, 2000)
        return
      }

      markPerf('login:prepare:start')
      const [usernameHash] = await Promise.all([
        hashUsername(data.a),
        prepareDeviceUnlockKeys(data.b).catch(() => {})
      ])
      markPerf('login:prepare:end')
      measurePerf('login:prepare', 'login:prepare:start', 'login:prepare:end')

      await login(usernameHash, data.b, restoredNotSynced)
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'IDENTITY_RECOVERY_REQUIRED') {
        setShowRecoveryOptions(true)
        return
      }
      setError(
        (err instanceof Error ? err.message : 'Unknown error') || t('auth:messages.login_failed')
      )
    }
  }

  async function handleBiometricLogin() {
    try {
      setError('')

      const options = await api<unknown>('/api/auth/webauthn/login/options')

      const { authResp, recoveryPhrase, credentialId } = await unlockWithBiometric(
        options as Record<string, unknown>
      )

      const { getBrowserFingerprint, getPersistentInstallationId } =
        await import('@utils/fingerprint')
      const [fingerprint, installationId] = await Promise.all([
        getBrowserFingerprint(),
        getPersistentInstallationId()
      ])
      const result = await api<{
        verified: boolean
        user: User
        accessToken: string
        encryptedPrivateKey?: string
      }>('/api/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'X-Nyx-Fingerprint': fingerprint, 'X-Nyx-Installation-Id': installationId },
        body: JSON.stringify(authResp)
      })

      if (result.verified && result.accessToken) {
        useAuthStore.getState().setAccessToken(result.accessToken)
        useAuthStore.getState().setUser(result.user)

        useAuthStore.setState({ isUnlocking: true })

        try {
          if (recoveryPhrase) {
            const { unlockFromRecoveryPhrase } = await import('@lib/biometricUnlockKeys')
            const ok = await unlockFromRecoveryPhrase(recoveryPhrase, {
              restoreFromPhrase,
              retrievePrivateKeys,
              setDecryptedKeys: (keys) => useAuthStore.getState().setDecryptedKeys(keys)
            })
            if (ok) {
              toast.success(t('auth:status.vault_unlocked'))
            }
          } else if (result.encryptedPrivateKey) {
            const { saveEncryptedKeys } = await import('@lib/keyStorage')
            await saveEncryptedKeys(result.encryptedPrivateKey)
          }

          if (useAuthStore.getState().hasRestoredKeys) {
            await useAuthStore.getState().loadBlockedUsers()
            navigate('/chat')
            return
          }

          const autoUnlockSuccess = await useAuthStore.getState().tryAutoUnlock()

          if (!autoUnlockSuccess) {
            if (credentialId && !recoveryPhrase) {
              logger.warn('Biometric PRF key derivation failed or mismatched.')
              toast.error(t('auth:errors.biometric_corrupt'))
              removeBioVaultEntry(credentialId)
            }

            const hasKeys = await getEncryptedKeys()
            if (hasKeys) {
              useModalStore.getState().showPasswordPrompt(async (password) => {
                if (password === null) {
                  await useAuthStore.getState().loadBlockedUsers()
                  navigate('/chat')
                  return
                }
                if (!password) return
                const isPanic = await checkPanicPassword(password)
                if (isPanic) {
                  const toastId = toast.loading(t('auth:status.decrypting'))
                  setTimeout(async () => {
                    try {
                      await executeLocalWipe()
                    } catch (e) {
                      logger.error('Wipe failed', e)
                    } finally {
                      toast.dismiss(toastId)
                    }
                  }, 2000)
                  return
                }

                try {
                  const encryptedKeys = await getEncryptedKeys()
                  if (!encryptedKeys) {
                    toast.error(t('auth:messages.keys_not_found'))
                    return
                  }
                  const result = await retrievePrivateKeys(encryptedKeys, password)
                  if (result.success) {
                    const { saveDeviceAutoUnlockKey, setDeviceAutoUnlockReady } =
                      await import('@lib/keyStorage')
                    await saveDeviceAutoUnlockKey(password)
                    await setDeviceAutoUnlockReady(true)
                    useAuthStore.getState().setDecryptedKeys(result.keys)
                    await useAuthStore.getState().loadBlockedUsers()
                    navigate('/chat')
                  } else {
                    toast.error(t('auth:messages.decrypt_failed'))
                  }
                } catch {
                  toast.error(t('auth:errors.decrypt_failed_unknown'))
                }
              })
              return
            }
          }

          await useAuthStore.getState().loadBlockedUsers()

          if (useAuthStore.getState().hasRestoredKeys) {
            navigate('/chat')
          }
        } finally {
          useAuthStore.setState({ isUnlocking: false })
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'IDENTITY_RECOVERY_REQUIRED') {
        setShowRecoveryOptions(true)
        return
      }
      logger.error('Biometric login error:', err)

      if (
        (err as Error).name === 'NotAllowedError' ||
        (err instanceof Error ? err.message : 'Unknown error')?.includes('cancelled')
      ) {
        setError(t('auth:messages.biometric_cancelled'))
        return
      }

      toast.error(t('auth:errors.biometric_failed'))

      if ((err as Error).name === 'SecurityError') {
        setError(t('auth:errors.biometric_security'))
      } else if ((err as Error).name === 'AbortError') {
        setError(t('auth:errors.biometric_abort'))
      } else if ((err as Error).name === 'InvalidStateError') {
        setError(t('auth:errors.biometric_locked'))
      } else {
        setError(t('auth:errors.biometric_failed'))
      }

      const hasKeys = await getEncryptedKeys()
      if (hasKeys) {
        useModalStore.getState().showPasswordPrompt(async (password) => {
          if (password === null) {
            await useAuthStore.getState().loadBlockedUsers()
            navigate('/chat')
            return
          }
          if (!password) return

          const isPanic = await checkPanicPassword(password)
          if (isPanic) {
            const toastId = toast.loading(t('common:status.decrypting'))
            setTimeout(async () => {
              try {
                await executeLocalWipe()
              } catch (e) {
                logger.error('Wipe failed', e)
              } finally {
                toast.dismiss(toastId)
              }
            }, 2000)
            return
          }

          try {
            const encryptedKeys = await getEncryptedKeys()
            if (!encryptedKeys) return
            const result = await retrievePrivateKeys(encryptedKeys, password)
            if (result.success) {
              const { saveDeviceAutoUnlockKey, setDeviceAutoUnlockReady } =
                await import('@lib/keyStorage')
              await saveDeviceAutoUnlockKey(password)
              await setDeviceAutoUnlockReady(true)
              useAuthStore.getState().setDecryptedKeys(result.keys)
              await useAuthStore.getState().loadBlockedUsers()
              navigate('/chat')
            } else {
              toast.error(t('auth:messages.decrypt_failed'))
            }
          } catch {
            toast.error(t('auth:messages.decrypt_failed'))
          }
        })
      }
    }
  }

  return (
    <div className="min-h-dvh flex flex-col md:flex-row bg-bg-main relative">
      <LanguageSwitcher />
      <SEO
        title={t('auth:seo.login_title')}
        description={t('auth:seo.login_desc')}
        canonicalUrl="/login"
      />

      <ModalBase
        isOpen={showRecoveryOptions}
        onClose={dismissRecoveryOptions}
        title={t('auth:messages.new_device_title')}
      >
        <div className="p-6">
          <p className="text-text-secondary text-sm mb-8 leading-relaxed">
            {t('auth:messages.new_device_message')}
          </p>

          <div className="space-y-4">
            <button
              onClick={() => navigate('/restore', { state: { mode: 'verify' } })}
              className="w-full flex items-center justify-between p-4 rounded-xl bg-bg-main border border-text-secondary/10 shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent transition-all group"
            >
              <div className="flex items-center gap-4">
                <div className="w-10 h-10 rounded-full bg-accent/10 flex items-center justify-center text-accent">
                  <FiKey size={20} />
                </div>
                <div className="text-left">
                  <p className="font-bold text-sm">{t('auth:buttons.restore_phrase')}</p>
                  <p className="text-2xs text-text-secondary uppercase tracking-tight">
                    {t('auth:recovery_options.identity_only')}
                  </p>
                </div>
              </div>
              <FiLock
                size={16}
                className="text-text-secondary opacity-20 group-hover:opacity-100"
              />
            </button>

            <button
              onClick={() => navigate('/link')}
              className="w-full flex items-center justify-between p-4 rounded-xl bg-bg-main border border-text-secondary/10 shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent transition-all group"
            >
              <div className="flex items-center gap-4">
                <div className="w-10 h-10 rounded-full bg-accent/10 flex items-center justify-center text-accent">
                  <FiSmartphone size={20} />
                </div>
                <div className="text-left">
                  <p className="font-bold text-sm">{t('auth:link.entry_title')}</p>
                  <p className="text-2xs text-text-secondary uppercase tracking-tight">
                    {t('auth:link.entry_desc')}
                  </p>
                </div>
              </div>
              <FiCpu size={16} className="text-text-secondary opacity-20 group-hover:opacity-100" />
            </button>

            <button
              onClick={() => {
                setShowRecoveryOptions(false)
                setShowBackupRestore(true)
              }}
              className="w-full flex items-center justify-between p-4 rounded-xl bg-bg-main border border-text-secondary/10 shadow-neu-flat dark:shadow-neu-flat-dark hover:text-accent transition-all group"
              data-testid="login-restore-backup"
            >
              <div className="flex items-center gap-4">
                <div className="w-10 h-10 rounded-full bg-accent/10 flex items-center justify-center text-accent">
                  <FiUpload size={20} />
                </div>
                <div className="text-left">
                  <p className="font-bold text-sm">{t('settings:data.restore_backup')}</p>
                  <p className="text-2xs text-text-secondary uppercase tracking-tight">
                    {t('auth:recovery_options.from_backup_file')}
                  </p>
                </div>
              </div>
              <FiShield
                size={16}
                className="text-text-secondary opacity-20 group-hover:opacity-100"
              />
            </button>
          </div>

          <button
            onClick={dismissRecoveryOptions}
            className="w-full mt-8 py-3 text-xs font-mono text-text-secondary hover:text-red-500 uppercase tracking-widest transition-colors"
          >
            {t('common:actions.cancel_bracket')}
          </button>
        </div>
      </ModalBase>

      {showBackupRestore && (
        <Suspense fallback={null}>
          <BackupRestoreModal
            isOpen={showBackupRestore}
            onClose={() => setShowBackupRestore(false)}
          />
        </Suspense>
      )}

      <div className="w-full md:w-2/5 bg-bg-surface p-8 flex flex-col justify-center shadow-2xl z-10">
        <div className="max-w-md w-full mx-auto">
          <div className="flex items-center justify-center mb-8">
            <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center mr-3 shadow-neu-flat dark:shadow-neu-flat-dark">
              <div className="w-8 h-8 rounded bg-bg-main opacity-50"></div>
            </div>
            <h1 className="text-3xl font-black text-text-primary tracking-tighter">
              {t('auth:titles.secure_vault')}
            </h1>
          </div>

          <div className="mb-8">
            <h2 className="text-2xl font-bold text-text-primary mb-2">
              {t('auth:titles.access_terminal')}
            </h2>
            <p className="text-text-secondary">{t('auth:subtitles.login_desc')}</p>
          </div>

          {loginNotice && (
            <div
              role="status"
              className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-500"
            >
              <p className="font-semibold">{t(loginNotice.key)}</p>
              {loginNotice.detail && (
                <p className="mt-1 break-words text-xs opacity-80">{loginNotice.detail}</p>
              )}
            </div>
          )}

          {error && <p className="text-red-500 text-center mb-4 text-sm">{error}</p>}

          <AuthForm onSubmit={handleLogin} button={t('auth:buttons.login')} />

          {isBiometricsAvailable && (
            <button
              type="button"
              onClick={handleBiometricLogin}
              className="w-full flex items-center justify-center gap-3 mt-6 py-3 px-4 rounded-xl bg-bg-main text-text-primary font-bold transition-all duration-300 shadow-neu-flat dark:shadow-neu-flat-dark active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark hover:text-accent"
            >
              <div className="w-5 h-5 rounded-full bg-accent/20 flex items-center justify-center text-accent">
                <IoFingerPrint size={16} />
              </div>
              <span>{t('auth:buttons.biometric_unlock')}</span>
            </button>
          )}

          <div className="text-center mt-8 pt-6 border-t border-text-secondary/10 dark:border-white/5">
            <p className="text-text-secondary text-sm mb-4">
              {t('auth:links.no_account')}{' '}
              <Link
                to="/register"
                className="font-bold text-text-primary underline decoration-accent decoration-2 underline-offset-4 hover:text-accent"
              >
                {t('auth:links.sign_up')}
              </Link>
            </p>
            <div className="flex justify-center">
              <Link
                to="/restore"
                className="text-sm text-text-primary underline decoration-accent decoration-2 underline-offset-4 hover:text-accent"
              >
                {t('auth:links.restore')}
              </Link>
            </div>
            <div className="mt-4 pt-4 border-t border-text-secondary/10 dark:border-white/5">
              <a
                href="https://nyx.example/privacy"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-text-secondary hover:text-accent transition-colors"
              >
                {t('common:nav.privacy')} & {t('common:nav.terms')}
              </a>
            </div>
          </div>
        </div>
      </div>

      <div className="hidden md:flex w-full md:w-3/5 bg-bg-main relative overflow-hidden items-center justify-center p-8">
        <div className="absolute inset-0 z-0">
          <div className="absolute top-1/4 left-1/4 w-32 h-32 rounded-full bg-accent/10 blur-3xl animate-pulse"></div>
          <div className="absolute bottom-1/3 right-1/3 w-48 h-48 rounded-full bg-accent/5 blur-3xl animate-pulse delay-1000"></div>
        </div>

        <div
          className="absolute inset-0 z-0 opacity-10"
          style={{
            backgroundImage: `linear-gradient(var(--color-text-secondary) 1px, transparent 1px), linear-gradient(to right, var(--color-text-secondary) 1px, transparent 1px)`,
            backgroundSize: '40px 40px'
          }}
        ></div>

        <div className="relative z-10 text-center max-w-lg">
          <div className="inline-block mb-8 relative">
            <div className="w-48 h-48 rounded-full border-4 border-accent/30 flex items-center justify-center">
              <div className="w-32 h-32 rounded-full border-4 border-accent/20 flex items-center justify-center">
                <div className="w-20 h-20 rounded-full border-4 border-accent/10 flex items-center justify-center shadow-neu-pressed dark:shadow-neu-pressed-dark">
                  <div className="w-12 h-12 rounded-full bg-accent flex items-center justify-center shadow-neu-icon">
                    <div className="w-6 h-6 rounded-full bg-bg-main animate-pulse opacity-50"></div>
                  </div>
                </div>
              </div>
            </div>

            <div className="absolute inset-0 rounded-full border-4 border-accent animate-ping opacity-20"></div>
          </div>

          <h2 className="text-3xl font-black text-text-primary mb-4 tracking-tighter">
            {t('auth:marketing.industrial_security')}
          </h2>
          <p className="text-text-secondary mb-6">{t('auth:marketing.industrial_desc')}</p>

          <div className="grid grid-cols-3 gap-4 mt-12">
            <div className="p-4 bg-bg-surface rounded-xl shadow-neu-flat dark:shadow-neu-flat-dark">
              <div className="text-accent mb-2 flex justify-center">
                <FiLock size={24} />
              </div>
              <h3 className="font-bold text-text-primary text-xs uppercase tracking-wider">
                {t('auth:marketing.e2e_encrypted')}
              </h3>
            </div>
            <div className="p-4 bg-bg-surface rounded-xl shadow-neu-flat dark:shadow-neu-flat-dark">
              <div className="text-accent mb-2 flex justify-center">
                <FiKey size={24} />
              </div>
              <h3 className="font-bold text-text-primary text-xs uppercase tracking-wider">
                {t('auth:marketing.key_ownership')}
              </h3>
            </div>
            <div className="p-4 bg-bg-surface rounded-xl shadow-neu-flat dark:shadow-neu-flat-dark">
              <div className="text-accent mb-2 flex justify-center">
                <FiShield size={24} />
              </div>
              <h3 className="font-bold text-text-primary text-xs uppercase tracking-wider">
                {t('auth:marketing.privacy_first')}
              </h3>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
