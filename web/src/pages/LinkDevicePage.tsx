// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import toast from 'react-hot-toast'
import { FiCheck, FiLink, FiShield, FiSmartphone, FiX } from 'react-icons/fi'

import { registerAndGenerateKeys } from '@lib/crypto-worker-proxy'
import { saveEncryptedKeys } from '@lib/keyStorage'
import { replaceContactBundleWithLocal } from '@lib/contactStore'
import {
  LINK_TOKEN_QUERY_PARAM,
  claimDeviceLink,
  completeDeviceLink,
  getDeviceLinkStatus,
  parseDeviceLinkSecret,
  parseDeviceLinkSignerPin,
  parseDeviceLinkToken
} from '@lib/deviceLinking'
import { receiveLinkedHistory, type HistoryImportProgress } from '@lib/linkHistoryImport'
import { computeLinkTag } from '@lib/deviceLinkTag'
import { clearHistoryImportPending, markHistoryImportPending } from '@lib/linkHistoryRetry'
import { saveHistorySignerPin } from '@lib/historySignerPinStore'
import { useAuthStore, getDeviceName } from '@store/auth'
import { createLogger } from '../lib/logger'

const logger = createLogger('pages/LinkDevicePage')

const POLL_INTERVAL_MS = 2000
const WAIT_TIMEOUT_MS = 5 * 60 * 1000
const MIN_PASSWORD_LENGTH = 8

const HISTORY_WAIT_MS = 60_000

type Phase = 'form' | 'claiming' | 'waiting' | 'finishing' | 'importing'

export default function LinkDevicePage() {
  const { t } = useTranslation(['auth', 'common'])
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const tokenFromLink = parseDeviceLinkToken(searchParams.get(LINK_TOKEN_QUERY_PARAM))

  const [phase, setPhase] = useState<Phase>('form')
  const [manualLink, setManualLink] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [importProgress, setImportProgress] = useState<HistoryImportProgress | null>(null)

  const token = tokenFromLink ?? parseDeviceLinkToken(manualLink)
  const linkSecret =
    parseDeviceLinkSecret(typeof window === 'undefined' ? null : window.location.hash) ??
    parseDeviceLinkSecret(manualLink)
  const signerKeyPin =
    parseDeviceLinkSignerPin(typeof window === 'undefined' ? null : window.location.hash) ??
    parseDeviceLinkSignerPin(manualLink)

  const generatedKeys = useRef<{ encryptedPrivateKeys: string } | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const finishLink = useCallback(
    async (pendingId: string) => {
      setPhase('finishing')
      const keys = generatedKeys.current
      if (!keys) throw new Error(t('auth:link.error_generic'))
      // Save the pin before login: a crash after the session exists must not let a swapped signer key in.
      if (signerKeyPin) await saveHistorySignerPin(signerKeyPin)

      const { deviceId, usernameHash } = await completeDeviceLink(pendingId, password)

      localStorage.setItem('deviceId', deviceId)
      await saveEncryptedKeys(keys.encryptedPrivateKeys)

      await useAuthStore.getState().login(usernameHash, password)

      await replaceContactBundleWithLocal()

      setPhase('importing')
      try {
        const imported = await receiveLinkedHistory({
          ...(signerKeyPin ? { signerKeyPin } : {}),
          onProgress: (progress) => {
            if (mounted.current) setImportProgress(progress)
          }
        })
        await clearHistoryImportPending()
        if (imported && imported.records > 0) {
          toast.success(t('auth:link.import_done', { count: imported.records }))
        }
      } catch (e) {
        logger.error('[Link] History import failed:', e)
        await markHistoryImportPending()
        toast.error(t('auth:link.import_failed'))
      }
    },
    [password, signerKeyPin, t]
  )

  const waitForApproval = useCallback(
    async (pendingId: string) => {
      const deadline = Date.now() + WAIT_TIMEOUT_MS
      while (mounted.current) {
        const status = await getDeviceLinkStatus(pendingId)
        if (!mounted.current) return
        if (status.state === 'approved') {
          let history = status.history
          const historyDeadline = Date.now() + HISTORY_WAIT_MS
          while (history === 'preparing' && mounted.current && Date.now() < historyDeadline) {
            if (mounted.current) setPhase('waiting')
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
            history = (await getDeviceLinkStatus(pendingId)).history
          }
          await finishLink(pendingId)
          if (mounted.current) navigate('/', { replace: true })
          return
        }
        if (status.state === 'expired') throw new Error(t('auth:link.error_expired'))
        if (Date.now() > deadline) throw new Error(t('auth:link.error_timeout'))
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      }
    },
    [finishLink, navigate, t]
  )

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')

    if (!token) {
      setError(t('auth:link.error_missing_token'))
      return
    }
    if (!linkSecret) {
      setError(t('auth:link.error_incomplete_link'))
      return
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(t('auth:link.error_password_short'))
      return
    }
    if (password !== confirmPassword) {
      setError(t('auth:link.error_password_mismatch'))
      return
    }

    setPhase('claiming')
    try {
      const keys = await registerAndGenerateKeys(password)
      generatedKeys.current = { encryptedPrivateKeys: keys.encryptedPrivateKeys }

      const linkTag = await computeLinkTag(linkSecret, {
        token,
        pqPublicKey: keys.pqEncryptionPublicKeyB64,
        signingKeyV2: keys.signingPublicKeyV2B64
      })

      const { pendingId } = await claimDeviceLink({
        token,
        pqPublicKey: keys.pqEncryptionPublicKeyB64,
        signingKeyV2: keys.signingPublicKeyV2B64,
        encryptedPrivateKey: keys.encryptedPrivateKeys,
        deviceName: getDeviceName(),
        linkTag
      })

      setPhase('waiting')
      await waitForApproval(pendingId)
    } catch (e) {
      if (!mounted.current) return
      setError(e instanceof Error && e.message ? e.message : t('auth:link.error_generic'))
      setPhase('form')
    }
  }

  const busy =
    phase === 'claiming' || phase === 'waiting' || phase === 'finishing' || phase === 'importing'

  return (
    <div className="min-h-dvh flex items-center justify-center bg-bg-main p-4">
      <div className="w-full max-w-md bg-bg-surface rounded-2xl p-8 shadow-2xl border border-text-secondary/10">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-12 h-12 rounded-lg bg-accent flex items-center justify-center text-white">
            <FiLink size={22} />
          </div>
          <div>
            <h1 className="text-xl font-black tracking-tight text-text-primary">
              {t('auth:link.title')}
            </h1>
            <p className="text-xs text-text-secondary">{t('auth:link.subtitle')}</p>
          </div>
        </div>

        {!tokenFromLink && (
          <div className="mb-5">
            <label
              className="block text-xs font-bold uppercase tracking-widest text-text-secondary mb-1"
              htmlFor="link-manual"
            >
              {t('auth:link.manual_label')}
            </label>
            <input
              id="link-manual"
              name="linkUrl"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://…/link?t=…"
              value={manualLink}
              onChange={(e) => setManualLink(e.target.value)}
              disabled={busy}
              className="w-full rounded-xl bg-bg-main border border-text-secondary/10 px-4 py-3 text-sm text-text-primary focus:outline-none focus:border-accent disabled:opacity-50"
            />
            <p className="mt-1 text-2xs text-text-secondary">{t('auth:link.manual_hint')}</p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-5 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              className="block text-xs font-bold uppercase tracking-widest text-text-secondary mb-1"
              htmlFor="link-password"
            >
              {t('auth:link.password_label')}
            </label>
            <input
              id="link-password"
              name="current-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              className="w-full rounded-xl bg-bg-main border border-text-secondary/10 px-4 py-3 text-text-primary focus:outline-none focus:border-accent disabled:opacity-50"
            />
            <p className="mt-1 text-2xs text-text-secondary">{t('auth:link.password_hint')}</p>
          </div>

          <div>
            <label
              className="block text-xs font-bold uppercase tracking-widest text-text-secondary mb-1"
              htmlFor="link-password-confirm"
            >
              {t('auth:link.confirm_label')}
            </label>
            <input
              id="link-password-confirm"
              name="confirm-current-password"
              type="password"
              autoComplete="current-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={busy}
              className="w-full rounded-xl bg-bg-main border border-text-secondary/10 px-4 py-3 text-text-primary focus:outline-none focus:border-accent disabled:opacity-50"
            />
          </div>

          <button
            type="submit"
            disabled={busy || !token || !linkSecret}
            className="w-full rounded-xl bg-accent px-4 py-3 font-bold text-white shadow-neu-flat dark:shadow-neu-flat-dark transition-all hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {busy ? <FiSmartphone className="animate-pulse" /> : <FiShield />}
            {phase === 'waiting'
              ? t('auth:link.waiting_approval')
              : phase === 'finishing'
                ? t('auth:link.finishing')
                : phase === 'importing'
                  ? importProgress && importProgress.messages > 0
                    ? t('auth:link.import_progress', { messages: importProgress.messages })
                    : t('auth:link.importing_history')
                  : phase === 'claiming'
                    ? t('auth:link.claiming')
                    : t('auth:link.submit')}
          </button>
        </form>

        {phase === 'waiting' && (
          <div className="mt-5 flex items-start gap-2 rounded-xl bg-bg-main border border-text-secondary/10 p-3 text-xs text-text-secondary">
            <FiCheck className="mt-0.5 shrink-0 text-accent" size={14} />
            {t('auth:link.waiting_hint')}
          </div>
        )}

        <p className="mt-6 flex items-start gap-2 text-2xs leading-relaxed text-text-secondary">
          <FiX className="mt-0.5 shrink-0" size={12} />
          {t('auth:link.single_device_note')}
        </p>

        <div className="mt-6 text-center">
          <Link to="/login" className="text-sm text-accent hover:underline">
            {t('auth:link.back_to_login')}
          </Link>
        </div>
      </div>
    </div>
  )
}
