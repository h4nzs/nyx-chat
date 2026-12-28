// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { FiCloud, FiDownload, FiShield } from 'react-icons/fi'
import toast from 'react-hot-toast'
import { useTranslation } from 'react-i18next'

import ModalBase from './ui/ModalBase'
import { Spinner } from './Spinner'
import { getSodium } from '@lib/sodiumInitializer'
import { BACKUP_SALT_BYTES, deriveBackupKey, libsodiumBackupCrypto } from '@lib/backupFormat'
import { libsodiumBackupValueCodec } from '@lib/backupPayload'
import {
  createFramedBackup,
  formatBackupSize,
  liveBackupStore,
  normalizeBackupPhrase
} from '@lib/backupRestore'
import { startBackupFileDownload, uploadBackupToCloud } from '@lib/backupTransport'
import { ApiError } from '@lib/api'
import {
  getAutoUnlockRecoveryPhrase,
  getDeviceAutoUnlockKey,
  getEncryptedKeys
} from '@lib/keyStorage'
import { getRecoveryPhrase } from '@lib/crypto-worker-proxy'
import { useModalStore } from '@store/modal'
import { recordBackupExport } from '@lib/backupReminder'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/BackupExportModal')

interface BackupExportModalProps {
  isOpen: boolean
  onClose: () => void
}

type ExportPhase = 'idle' | 'phrase' | 'creating' | 'uploading' | 'done'

interface ExportResult {
  fileName: string
  size: number
  frameCount: number
  records: number
  uploaded: boolean
  uploadFailure?: 'unverified' | 'failed'
}

async function acquireRecoveryPhrase(): Promise<string | null> {
  const encryptedKeysStr = await getEncryptedKeys()
  if (!encryptedKeysStr) throw new Error('keys_not_found')

  const unlockPhrase = await getAutoUnlockRecoveryPhrase().catch(() => undefined)
  if (unlockPhrase) return unlockPhrase

  const autoUnlockKey = await getDeviceAutoUnlockKey()
  if (autoUnlockKey) {
    try {
      const phrase = await getRecoveryPhrase(encryptedKeysStr, autoUnlockKey)
      if (phrase) return phrase
    } catch (e) {
      logger.warn(
        '[BackupExport] auto-unlock failed, falling back to password prompt:',
        e instanceof Error ? e.message : e
      )
    }
  }

  return await new Promise<string | null>((resolve, reject) => {
    useModalStore.getState().showPasswordPrompt(async (password) => {
      if (!password) {
        resolve(null)
        return
      }
      try {
        resolve(await getRecoveryPhrase(encryptedKeysStr, password))
      } catch (e) {
        reject(e)
      }
    })
  })
}

function classifyUploadFailure(error: unknown): 'unverified' | 'failed' {
  if (error instanceof ApiError && error.status === 403) return 'unverified'
  if (error instanceof Error && /SANDBOX_UPLOAD_RESTRICTION/.test(error.message))
    return 'unverified'
  return 'failed'
}

export default function BackupExportModal({ isOpen, onClose }: BackupExportModalProps) {
  const { t } = useTranslation(['modals', 'common'])

  const [includeCloud, setIncludeCloud] = useState(false)
  const [phase, setPhase] = useState<ExportPhase>('idle')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState('')
  const [result, setResult] = useState<ExportResult | null>(null)

  const isWorking = phase !== 'idle' && phase !== 'done'

  useEffect(() => {
    if (isOpen) {
      setIncludeCloud(false)
      setPhase('idle')
      setProgress(0)
      setError('')
      setResult(null)
    }
  }, [isOpen])

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault()
    if (isWorking) return

    setError('')
    setProgress(0)

    try {
      setPhase('phrase')
      const phrase = await acquireRecoveryPhrase()
      if (!phrase) {
        setPhase('idle')
        setError(
          t(
            'modals:backup_export.phrase_required',
            'A recovery phrase is required to encrypt the backup.'
          )
        )
        return
      }

      setPhase('creating')
      const sodium = await getSodium()
      const crypto = libsodiumBackupCrypto(
        sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]
      )
      const codec = libsodiumBackupValueCodec(
        sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
      )
      const store = await liveBackupStore()

      const salt = sodium.randombytes_buf(BACKUP_SALT_BYTES)
      const key = await deriveBackupKey(normalizeBackupPhrase(phrase), salt)

      const report = await createFramedBackup({
        store,
        key,
        crypto,
        codec,
        salt,
        onProgress: (done, total) => setProgress(total > 0 ? Math.round((done / total) * 100) : 0)
      })

      setPhase('uploading')
      const fileName = startBackupFileDownload(report.bytes)

      let uploaded = false
      let uploadFailure: ExportResult['uploadFailure']
      if (includeCloud) {
        try {
          setProgress(0)
          await uploadBackupToCloud(report.bytes, {
            onProgress: (percent) => setProgress(percent)
          })
          uploaded = true
          toast.success(
            t('modals:backup_export.upload_success', 'Encrypted copy saved to the cloud.'),
            { id: 'backup-export-upload' }
          )
        } catch (uploadError) {
          logger.error('[BackupExport] cloud upload failed:', uploadError)
          uploadFailure = classifyUploadFailure(uploadError)
          toast.error(
            uploadFailure === 'unverified'
              ? t(
                  'modals:backup_export.upload_unverified',
                  'Account not verified yet — verify the device first so cloud backup is allowed. The local file is still saved.'
                )
              : t(
                  'modals:backup_export.upload_failed',
                  'Failed to upload to the cloud; the local file is still saved.'
                ),
            { id: 'backup-export-upload' }
          )
        }
      }

      setResult({
        fileName,
        size: report.size,
        frameCount: report.frameCount,
        records: report.records,
        uploaded,
        uploadFailure
      })
      setPhase('done')
      recordBackupExport()
      toast.success(
        t('modals:backup_export.success', 'Backup created: {{records}} records · {{size}}', {
          records: report.records.toLocaleString('en-US'),
          size: formatBackupSize(report.size)
        }),
        { duration: 5000 }
      )
    } catch (e) {
      logger.error('[BackupExport] failed:', e)
      setPhase('idle')
      setError(t('modals:backup_export.failed', 'Failed to create the backup.'))
    } finally {
      setProgress(0)
    }
  }

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={isWorking ? () => {} : onClose}
      title={t('modals:backup_export.title', 'Create Encrypted Backup')}
    >
      <form onSubmit={handleCreate} className="space-y-5">
        <p className="text-2xs leading-relaxed text-text-secondary uppercase tracking-wider">
          {t(
            'modals:backup_export.warning',
            'The archive is encrypted with your recovery phrase. Without that phrase, nobody can open this file — including us.'
          )}
        </p>

        <div className="flex items-start gap-3 p-4 rounded-xl bg-bg-main shadow-neu-concave">
          <FiShield size={16} className="mt-0.5 text-emerald-500 shrink-0" />
          <p className="font-mono text-2xs leading-relaxed text-text-secondary">
            {t(
              'modals:backup_export.phrase_note',
              'The key is derived from the recovery phrase (Argon2id). We never see the phrase or the archive content.'
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIncludeCloud((v) => !v)}
          disabled={isWorking}
          aria-pressed={includeCloud}
          data-testid="backup-export-cloud"
          className={`
            w-full flex items-center gap-3 p-4 rounded-xl text-left
            bg-bg-main text-text-primary transition-all disabled:opacity-60
            ${includeCloud ? 'shadow-neu-pressed ring-1 ring-accent/40' : 'shadow-neu-concave'}
          `}
        >
          <FiCloud size={18} className={includeCloud ? 'text-accent' : 'text-text-secondary'} />
          <span className="flex-1">
            <span className="block text-2xs font-bold uppercase tracking-wider">
              {t('modals:backup_export.cloud_label', 'Also save an encrypted copy in the cloud')}
            </span>
            <span className="block mt-1 font-mono text-2xs text-text-secondary">
              {t(
                'modals:backup_export.cloud_hint',
                'Opaque object (one per account, upload overwrites). It can be fetched back from the Restore modal.'
              )}
            </span>
          </span>
        </button>

        {error && (
          <p role="alert" className="text-2xs font-bold uppercase tracking-wider text-red-500">
            {error}
          </p>
        )}

        {isWorking && (
          <div className="space-y-2" aria-live="polite">
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress)}
              aria-label={t('modals:backup_export.title', 'Create Encrypted Backup')}
              className="h-1.5 w-full rounded-full bg-bg-main shadow-neu-concave overflow-hidden"
            >
              <div
                className="h-full bg-accent transition-all duration-200"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="text-2xs font-mono uppercase tracking-widest text-text-secondary text-center">
              {phase === 'phrase'
                ? t('modals:backup_export.reading_phrase', 'Reading recovery phrase...')
                : phase === 'uploading'
                  ? t('modals:backup_export.uploading', 'Uploading to the cloud...')
                  : t('modals:backup_export.creating', 'Creating archive... {{percent}}%', {
                      percent: progress
                    })}
            </p>
          </div>
        )}

        {result && (
          <div
            data-testid="backup-export-result"
            className="p-4 rounded-xl bg-bg-main shadow-neu-concave space-y-1"
          >
            <p className="font-mono text-2xs text-text-secondary break-all">{result.fileName}</p>
            <p className="font-mono text-2xs text-text-secondary">
              {t(
                'modals:backup_export.result_summary',
                '{{records}} records · {{frames}} frames · {{size}}',
                {
                  records: result.records.toLocaleString('en-US'),
                  frames: result.frameCount,
                  size: formatBackupSize(result.size)
                }
              )}
            </p>
            {result.uploaded && (
              <p className="font-mono text-2xs text-accent">
                {t('modals:backup_export.result_cloud', 'Also saved in the cloud.')}
              </p>
            )}
            {!result.uploaded && result.uploadFailure && (
              <p role="status" className="font-mono text-2xs text-amber-500">
                {result.uploadFailure === 'unverified'
                  ? t(
                      'modals:backup_export.result_cloud_unverified',
                      'Cloud copy skipped: the account is not verified yet. Verify the device in Settings, then create the backup again.'
                    )
                  : t(
                      'modals:backup_export.result_cloud_failed',
                      'Cloud copy upload failed — the .nyxbak file on this device is still valid.'
                    )}
              </p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isWorking}
            className="
              px-5 py-3 rounded-xl text-xs font-bold uppercase tracking-wider
              bg-bg-main text-text-secondary shadow-neu-flat active:shadow-neu-pressed
              hover:brightness-110 transition-all disabled:opacity-50
            "
          >
            {phase === 'done'
              ? t('common:actions.close', 'Close')
              : t('common:actions.cancel', 'Cancel')}
          </button>
          <button
            type="submit"
            disabled={isWorking}
            data-testid="backup-export-create"
            className="
              px-5 py-3 rounded-xl text-xs font-bold uppercase tracking-wider
              bg-accent text-white shadow-neu-convex active:shadow-neu-pressed
              hover:brightness-110 transition-all
              disabled:opacity-50 disabled:cursor-not-allowed
              flex items-center justify-center gap-2
            "
          >
            {isWorking ? <Spinner size="sm" className="text-white" /> : <FiDownload size={16} />}
            {isWorking
              ? t('modals:backup_export.working', 'Creating...')
              : t('modals:backup_export.create_button', 'Create & Download Backup')}
          </button>
        </div>
      </form>
    </ModalBase>
  )
}
