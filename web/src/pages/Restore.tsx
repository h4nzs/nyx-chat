// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useState } from 'react'
import { Link, useNavigate, useLocation } from 'react-router-dom'
import { FiKey, FiUpload, FiShield } from 'react-icons/fi'
import toast from 'react-hot-toast'
import { Spinner } from '@components/Spinner'
import {
  hashUsername,
  recoverAccountWithSignature,
  restoreFromPhrase
} from '@lib/crypto-worker-proxy'
import { resolveRecoveryIdentifierInput } from '@utils/usernameLink'
import {
  saveEncryptedKeys,
  saveDeviceAutoUnlockKeys,
  setAutoUnlockIdentity,
  setDeviceAutoUnlockReady,
  saveKtIdentifier
} from '@lib/keyStorage'
import { seedPreparedUnlockKeys, setupAndUploadPreKeyBundle, useAuthStore } from '@store/auth'
import { api } from '@lib/api'
import { useTranslation } from 'react-i18next'
import { createLogger } from '../lib/logger'

const logger = createLogger('pages/Restore')

export default function RestorePage() {
  const { t } = useTranslation(['auth', 'common'])
  const location = useLocation()
  const { user, accessToken, login, bootstrap, setAccessToken } = useAuthStore()

  const isVerifyMode = !!accessToken && location.state?.mode === 'verify'

  const [identifier, setIdentifier] = useState(user?.usernameHash || '')
  const [phrase, setPhrase] = useState('')
  const [password, setPassword] = useState('')
  const [isRestoring, setIsRestoring] = useState(false)
  const navigate = useNavigate()

  const handleRestore = async (e: React.FormEvent) => {
    e.preventDefault()

    if ((!isVerifyMode && !identifier) || !phrase.trim() || !password) {
      toast.error(t('auth:restore.error_fill'))
      return
    }

    setIsRestoring(true)
    try {
      const trimmedPhrase = phrase.trim().toLowerCase()

      if (isVerifyMode) {
        const { encryptedPrivateKeys, keys: restoredKeys } = await restoreFromPhrase(
          trimmedPhrase,
          password
        )

        if (!encryptedPrivateKeys) {
          throw new Error(t('auth:restore.error_payload'))
        }

        await saveEncryptedKeys(encryptedPrivateKeys)
        if (restoredKeys) seedPreparedUnlockKeys(password, encryptedPrivateKeys, restoredKeys)

        const currentUsernameHash = user?.usernameHash || identifier
        if (!currentUsernameHash) throw new Error('Username hash missing.')

        await login(currentUsernameHash, password, true)

        toast.success(
          t('auth:restore.verify.success', 'Identity verified! Device unique keys generated.')
        )
        navigate('/chat')
      } else {
        const timestamp = Date.now()

        const parsedIdentifier = resolveRecoveryIdentifierInput(identifier)
        const effectiveIdentifier =
          parsedIdentifier.kind === 'hash-id'
            ? parsedIdentifier.value
            : await hashUsername(parsedIdentifier.value)

        const challengeRes = await api<{ nonce: string }>(
          `/api/auth/recover/challenge?identifier=${encodeURIComponent(effectiveIdentifier)}`,
          { method: 'GET' }
        )
        const nonce = challengeRes.nonce

        const {
          pqEncryptionPublicKeyB64,
          signingPublicKeyV2B64,
          encryptedPrivateKeys,
          signatureV2B64,
          keys: recoveredKeys
        } = await recoverAccountWithSignature(
          trimmedPhrase,
          password,
          effectiveIdentifier,
          timestamp,
          nonce
        )

        if (
          !encryptedPrivateKeys ||
          !signatureV2B64 ||
          !pqEncryptionPublicKeyB64 ||
          !signingPublicKeyV2B64
        ) {
          throw new Error(t('auth:restore.error_payload'))
        }

        const { getFullDeviceIdentity } = await import('@utils/fingerprint')
        const { fingerprint, installationId } = await getFullDeviceIdentity()

        const res = await api<{ accessToken: string }>('/api/auth/recover', {
          method: 'POST',
          headers: {
            'X-Nyx-Fingerprint': fingerprint,
            'X-Nyx-Installation-Id': installationId
          },
          body: JSON.stringify({
            identifier: effectiveIdentifier,
            newPassword: password,
            newEncryptedKeys: encryptedPrivateKeys,
            pqPublicKey: pqEncryptionPublicKeyB64,
            signingKeyV2: signingPublicKeyV2B64,
            signatureV2: signatureV2B64,
            timestamp,
            nonce
          })
        })

        await saveEncryptedKeys(encryptedPrivateKeys)
        if (res.accessToken) setAccessToken(res.accessToken)

        let decryptedKeys = recoveredKeys
        if (!decryptedKeys) {
          const { retrievePrivateKeys } = await import('@lib/crypto-worker-proxy')
          const restoredKeys = await retrievePrivateKeys(encryptedPrivateKeys, password)
          if (!restoredKeys.success) {
            throw new Error(`Failed to decrypt restored keys: ${restoredKeys.reason ?? 'unknown'}`)
          }
          decryptedKeys = restoredKeys.keys
        }
        useAuthStore.getState().setDecryptedKeys(decryptedKeys, { uploadPrekeyBundle: false })

        if (res.accessToken) {
          try {
            await bootstrap(true)
          } catch {
            toast.error(t('auth:restore.error_generic'))
            return
          }
          const restoredUserId = useAuthStore.getState().user?.id
          if (!restoredUserId) throw new Error('Restored user profile missing.')
          setAutoUnlockIdentity(restoredUserId)
          await saveDeviceAutoUnlockKeys(decryptedKeys, restoredUserId)
          await setDeviceAutoUnlockReady(true)
          await saveKtIdentifier(effectiveIdentifier, restoredUserId)
          await setupAndUploadPreKeyBundle().catch((error) =>
            logger.warn('[Restore] Failed to upload pre-key bundle:', error)
          )
        }

        toast.success(t('auth:restore.success'))
        navigate('/')
      }
    } catch (error: unknown) {
      logger.error('Restore/Verify failed:', error)
      const msg = error instanceof Error ? error.message : t('common:errors.unknown')

      if (msg?.includes('mnemonic') || msg?.includes('seed')) {
        toast.error(t('auth:restore.error_mnemonic'))
      } else if (msg?.includes('password')) {
        toast.error(t('auth:messages.decrypt_failed'))
      } else {
        toast.error(
          msg ||
            (isVerifyMode
              ? t('auth:restore.verify.error_generic')
              : t('auth:restore.error_generic'))
        )
      }
    } finally {
      setIsRestoring(false)
    }
  }

  return (
    <div className="min-h-dvh w-full flex flex-col items-center justify-center bg-bg-main text-text-primary p-4 font-mono">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="inline-flex p-4 rounded-full bg-bg-surface shadow-neumorphic-convex mb-4 text-accent">
            {isVerifyMode ? <FiShield size={40} /> : <FiKey size={40} />}
          </div>
          <h1 className="text-2xl font-black uppercase tracking-[0.2em] text-text-primary">
            {isVerifyMode ? t('auth:restore.verify.title') : t('auth:restore.title')}
          </h1>
          <p className="text-xs text-text-secondary mt-2 tracking-widest uppercase px-4">
            {isVerifyMode ? t('auth:restore.verify.subtitle') : t('auth:restore.subtitle')}
          </p>
        </div>

        <form
          onSubmit={handleRestore}
          className="bg-bg-surface p-8 rounded-2xl shadow-neumorphic-convex border border-text-secondary/10 relative overflow-hidden"
        >
          <div
            className={`absolute top-0 left-0 w-full h-1 ${isVerifyMode ? 'bg-accent' : 'bg-orange-500'} opacity-50`}
          ></div>

          <div className="space-y-6">
            {!isVerifyMode && (
              <div className="form-control">
                <label className="label mb-2 block" htmlFor="restore-identifier">
                  <span className="text-2xs font-bold uppercase tracking-widest text-text-secondary">
                    {t('auth:restore.labels.identifier')}
                  </span>
                </label>
                <input
                  id="restore-identifier"
                  name="username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  className="w-full p-4 rounded-xl bg-bg-main text-text-primary font-mono text-sm shadow-neumorphic-concave focus:outline-none focus:ring-1 focus:ring-accent/50"
                  placeholder={t('auth:restore.placeholders.identifier')}
                  required
                />
              </div>
            )}

            <div className="form-control">
              <label className="label mb-2 block" htmlFor="restore-phrase">
                <span className="text-2xs font-bold uppercase tracking-widest text-text-secondary">
                  {t('auth:restore.labels.phrase')}
                </span>
              </label>
              <textarea
                id="restore-phrase"
                name="recovery-phrase"
                autoComplete="off"
                spellCheck={false}
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
                className="w-full h-24 p-4 rounded-xl resize-none bg-bg-main text-text-primary font-mono text-sm shadow-neumorphic-concave focus:outline-none focus:ring-1 focus:ring-accent/50"
                placeholder={t('auth:restore.placeholders.phrase')}
                required
              />
            </div>

            <div className="form-control">
              <label className="label mb-2 block" htmlFor="restore-password">
                <span className="text-2xs font-bold uppercase tracking-widest text-text-secondary">
                  {isVerifyMode
                    ? t('auth:restore.verify.labels.password')
                    : t('auth:restore.labels.new_password')}
                </span>
              </label>
              <input
                id="restore-password"
                name={isVerifyMode ? 'current-password' : 'new-password'}
                autoComplete={isVerifyMode ? 'current-password' : 'new-password'}
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full p-4 rounded-xl bg-bg-main text-text-primary font-mono text-sm shadow-neumorphic-concave focus:outline-none focus:ring-1 focus:ring-accent/50"
                placeholder={
                  isVerifyMode
                    ? t('auth:fields.password')
                    : t('auth:restore.placeholders.new_password')
                }
                required
              />
              {isVerifyMode && (
                <p className="text-2xs text-text-secondary mt-2 leading-relaxed italic">
                  * {t('auth:subtitles.login_desc')}
                </p>
              )}
            </div>
          </div>

          <div className="mt-8">
            <button
              type="submit"
              className="w-full py-4 rounded-xl font-bold uppercase tracking-wider text-sm bg-accent text-white shadow-neumorphic-convex active:shadow-neumorphic-pressed hover:brightness-110 flex items-center justify-center gap-3"
              disabled={isRestoring}
            >
              {isRestoring ? (
                <Spinner size="sm" className="text-white" />
              ) : isVerifyMode ? (
                <FiShield />
              ) : (
                <FiUpload />
              )}
              {isRestoring
                ? t('auth:restore.buttons.verifying')
                : isVerifyMode
                  ? t('auth:restore.verify.buttons.verify')
                  : t('auth:restore.buttons.recover')}
            </button>
          </div>
        </form>

        <div className="mt-8 text-center">
          <Link
            to={isVerifyMode ? '/settings' : '/login'}
            className="text-xs font-mono text-text-secondary hover:text-accent uppercase tracking-widest transition-colors"
          >
            {t('auth:restore.buttons.abort')}
          </Link>
        </div>
      </div>
    </div>
  )
}
