// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react'
import { FiCloud, FiFile, FiShield, FiUpload } from 'react-icons/fi'
import toast from 'react-hot-toast'
import { useTranslation } from 'react-i18next'

import ModalBase from './ui/ModalBase'
import { Spinner } from './Spinner'
import { getSodium } from '@lib/sodiumInitializer'
import { ApiError } from '@lib/api'
import { libsodiumBackupCrypto } from '@lib/backupFormat'
import { libsodiumBackupValueCodec } from '@lib/backupPayload'
import {
  formatBackupSize,
  liveBackupStore,
  normalizeBackupPhrase,
  openFramedBackupWithPhrase
} from '@lib/backupRestore'
import { downloadCloudBackup, readBackupFile } from '@lib/backupTransport'
import { createLogger } from '../lib/logger'

const logger = createLogger('components/BackupRestoreModal')

interface BackupRestoreModalProps {
  isOpen: boolean
  onClose: () => void
}

export default function BackupRestoreModal({ isOpen, onClose }: BackupRestoreModalProps) {
  const { t } = useTranslation(['modals', 'common'])

  const [fileName, setFileName] = useState<string | null>(null)
  const [bytes, setBytes] = useState<Uint8Array | null>(null)
  const [phrase, setPhrase] = useState('')
  const [error, setError] = useState('')
  const [isRestoring, setIsRestoring] = useState(false)
  const [isFetchingCloud, setIsFetchingCloud] = useState(false)
  const [progress, setProgress] = useState(0)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isOpen) {
      setFileName(null)
      setBytes(null)
      setPhrase('')
      setError('')
      setProgress(0)
      setIsRestoring(false)
      setIsFetchingCloud(false)
    }
  }, [isOpen])

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    try {
      const read = await readBackupFile(file)
      setBytes(read)
      setFileName(file.name)
      setError('')
    } catch {
      setBytes(null)
      setFileName(null)
      setError(t('modals:backup_restore.invalid_file', 'Not a valid NYX backup file.'))
    }
  }

  const handleFetchCloud = async () => {
    if (isRestoring || isFetchingCloud) return
    setIsFetchingCloud(true)
    setError('')
    try {
      const downloaded = await downloadCloudBackup()
      setBytes(downloaded)
      setFileName(t('modals:backup_restore.cloud_source', 'Cloud copy'))
    } catch (err) {
      setBytes(null)
      setFileName(null)
      if (err instanceof ApiError && err.status === 404) {
        setError(t('modals:backup_restore.cloud_missing', 'No cloud backup for this account.'))
      } else if (err instanceof ApiError && err.status === 403) {
        setError(
          t(
            'modals:backup_restore.cloud_forbidden',
            'A sandbox account may not store blobs in the cloud.'
          )
        )
      } else {
        setError(
          t('modals:backup_restore.cloud_failed', 'Failed to fetch the backup from the cloud.')
        )
      }
    } finally {
      setIsFetchingCloud(false)
    }
  }

  const handleRestore = async (event: React.FormEvent) => {
    event.preventDefault()
    if (isRestoring) return
    if (!bytes) {
      setError(t('modals:backup_restore.no_file_selected', 'Choose a .nyxbak file first.'))
      return
    }
    if (!phrase.trim()) return

    setIsRestoring(true)
    setError('')
    setProgress(0)

    try {
      const sodium = await getSodium()
      const crypto = libsodiumBackupCrypto(
        sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]
      )
      const codec = libsodiumBackupValueCodec(
        sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
      )
      const store = await liveBackupStore()

      const report = await openFramedBackupWithPhrase({
        store,
        bytes,
        phrase: normalizeBackupPhrase(phrase),
        crypto,
        codec,
        onProgress: (done, total) => setProgress(Math.round((done / total) * 100))
      })

      localStorage.removeItem('deviceId')
      const { clearIdentityKeys } = await import('@lib/keychainDb')
      await clearIdentityKeys()

      toast.success(
        t('modals:backup_restore.success', 'Vault restored: {{records}} records · {{size}}', {
          records: report.records.toLocaleString('en-US'),
          size: formatBackupSize(report.size)
        }),
        { duration: 5000 }
      )
      onClose()
      setTimeout(() => {
        if (typeof window !== 'undefined') window.location.reload()
      }, 1500)
    } catch (err) {
      logger.error('[BackupRestore] restore failed:', err)
      const message =
        err instanceof Error && /authentication failed|wrong key/i.test(err.message)
          ? t('modals:backup_restore.wrong_phrase', 'Wrong recovery phrase or corrupt archive.')
          : t('modals:backup_restore.failed', 'Restore failed: the archive may be corrupt.')
      setError(message)
      toast.error(message, { id: 'backup-restore-error' })
    } finally {
      setIsRestoring(false)
      setProgress(0)
    }
  }

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={isRestoring ? () => {} : onClose}
      title={t('modals:backup_restore.title', 'Restore from Backup File')}
    >
      <form onSubmit={handleRestore} className="space-y-5">
        <p className="text-2xs leading-relaxed text-text-secondary uppercase tracking-wider">
          {t(
            'modals:backup_restore.warning',
            'Restoring the archive will overwrite local data on this device.'
          )}
        </p>

        <div className="space-y-2">
          <span className="text-2xs font-bold uppercase tracking-widest text-text-secondary">
            {t('modals:backup_restore.file_label', '.nyxbak file')}
          </span>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isRestoring || isFetchingCloud}
            className="
              w-full flex items-center gap-3 p-4 rounded-xl text-left
              bg-bg-main text-text-primary
              shadow-neu-concave active:shadow-neu-pressed
              hover:brightness-110 transition-all disabled:opacity-60
            "
          >
            <FiFile size={18} className={bytes ? 'text-emerald-500' : 'text-text-secondary'} />
            <span className="font-mono text-xs truncate">
              {fileName ?? t('modals:backup_restore.choose_file', 'Choose file...')}
            </span>
          </button>
          <button
            type="button"
            onClick={handleFetchCloud}
            disabled={isRestoring || isFetchingCloud}
            data-testid="backup-restore-cloud"
            className="
              w-full flex items-center gap-3 p-4 rounded-xl text-left
              bg-bg-main text-text-primary
              shadow-neu-concave active:shadow-neu-pressed
              hover:brightness-110 transition-all disabled:opacity-60
            "
          >
            {isFetchingCloud ? (
              <Spinner size="sm" className="text-accent" />
            ) : (
              <FiCloud size={18} className="text-accent" />
            )}
            <span className="font-mono text-xs">
              {isFetchingCloud
                ? t('modals:backup_restore.cloud_fetching', 'Fetching from the cloud...')
                : t('modals:backup_restore.cloud_button', 'Fetch from the cloud')}
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".nyxbak"
            onChange={handleFile}
            className="hidden"
            data-testid="nyxbak-file-input"
          />
        </div>

        <div className="space-y-2">
          <label
            htmlFor="backup-restore-phrase"
            className="text-2xs font-bold uppercase tracking-widest text-text-secondary flex items-center gap-2"
          >
            <FiShield size={12} />
            {t('modals:backup_restore.phrase_label', 'Recovery phrase')}
          </label>
          <textarea
            id="backup-restore-phrase"
            name="recovery-phrase"
            data-testid="backup-restore-phrase"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            disabled={isRestoring}
            spellCheck={false}
            autoComplete="off"
            rows={3}
            className="
              w-full p-4 rounded-xl resize-none font-mono text-sm
              bg-bg-main text-text-primary shadow-neu-concave
              focus:outline-none focus:ring-1 focus:ring-accent/50 disabled:opacity-60
            "
            placeholder={t('modals:backup_restore.phrase_placeholder', 'word1 word2 word3 ...')}
          />
        </div>

        {error && (
          <p role="alert" className="text-2xs font-bold uppercase tracking-wider text-red-500">
            {error}
          </p>
        )}

        {isRestoring && (
          <div className="space-y-2" aria-live="polite">
            <div className="h-1.5 w-full rounded-full bg-bg-main shadow-neu-concave overflow-hidden">
              <div
                className="h-full bg-accent transition-all duration-200"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="text-2xs font-mono uppercase tracking-widest text-text-secondary text-center">
              {t('modals:backup_restore.progress', 'Memulihkan... {{percent}}%', {
                percent: progress
              })}
            </p>
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isRestoring}
            className="
              px-5 py-3 rounded-xl text-xs font-bold uppercase tracking-wider
              bg-bg-main text-text-secondary shadow-neu-flat active:shadow-neu-pressed
              hover:brightness-110 transition-all disabled:opacity-50
            "
          >
            {t('common:actions.cancel', 'Cancel')}
          </button>
          <button
            type="submit"
            disabled={isRestoring || !bytes || !phrase.trim()}
            data-testid="backup-restore-submit"
            className="
              px-5 py-3 rounded-xl text-xs font-bold uppercase tracking-wider
              bg-accent text-white shadow-neu-convex active:shadow-neu-pressed
              hover:brightness-110 transition-all
              disabled:opacity-50 disabled:cursor-not-allowed
              flex items-center justify-center gap-2
            "
          >
            {isRestoring ? <Spinner size="sm" className="text-white" /> : <FiUpload size={16} />}
            {isRestoring
              ? t('modals:backup_restore.restoring', 'Memulihkan...')
              : t('modals:backup_restore.restore_button', 'Restore')}
          </button>
        </div>
      </form>
    </ModalBase>
  )
}
