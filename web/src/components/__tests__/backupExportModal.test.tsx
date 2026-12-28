// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import React from 'react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const toastError = vi.fn()
vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: (...a: unknown[]) => toastError(...a),
    loading: vi.fn(),
    dismiss: vi.fn()
  }
}))

vi.mock('../ui/ModalBase', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? React.createElement('div', null, children) : null
}))

const modalState = {
  showPasswordPrompt: vi.fn()
}
vi.mock('@store/modal', () => ({
  useModalStore: { getState: () => modalState }
}))

const SALT_FILL = 7
vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    randombytes_buf: (length: number) => new Uint8Array(length).fill(SALT_FILL)
  }))
}))

const deriveBackupKeyMock = vi.fn()
vi.mock('@lib/backupFormat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/backupFormat')>()
  return {
    ...actual,
    deriveBackupKey: (...args: unknown[]) => deriveBackupKeyMock(...args)
  }
})

const createFramedBackup = vi.fn()
const liveBackupStore = vi.fn()
vi.mock('@lib/backupRestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/backupRestore')>()
  return {
    ...actual,
    createFramedBackup: (...args: unknown[]) => createFramedBackup(...args),
    liveBackupStore: (...args: unknown[]) => liveBackupStore(...args),
    formatBackupSize: () => '1.00 KB'
  }
})

const startBackupFileDownload = vi.fn()
const uploadBackupToCloud = vi.fn()
vi.mock('@lib/backupTransport', () => ({
  startBackupFileDownload: (...args: unknown[]) => startBackupFileDownload(...args),
  uploadBackupToCloud: (...args: unknown[]) => uploadBackupToCloud(...args)
}))

const getEncryptedKeys = vi.fn()
const getDeviceAutoUnlockKey = vi.fn()
const getAutoUnlockRecoveryPhrase = vi.fn()
vi.mock('@lib/keyStorage', () => ({
  getEncryptedKeys: (...a: unknown[]) => getEncryptedKeys(...a),
  getDeviceAutoUnlockKey: (...a: unknown[]) => getDeviceAutoUnlockKey(...a),
  getAutoUnlockRecoveryPhrase: (...a: unknown[]) => getAutoUnlockRecoveryPhrase(...a)
}))

const getRecoveryPhrase = vi.fn()
vi.mock('@lib/crypto-worker-proxy', () => ({
  getRecoveryPhrase: (...a: unknown[]) => getRecoveryPhrase(...a)
}))

import toast from 'react-hot-toast'
import { ApiError } from '@lib/api'
import BackupExportModal from '../BackupExportModal'

const ARCHIVE_BYTES = new Uint8Array([0x4e, 0x59, 0x58, 0x42, 1, 2, 3, 4])
const KEY = new Uint8Array(32).fill(9)
const REPORT = {
  bytes: ARCHIVE_BYTES,
  salt: new Uint8Array(16).fill(SALT_FILL),
  size: ARCHIVE_BYTES.length,
  frameCount: 3,
  records: 42,
  tables: { messages: 42 }
}

const CREATE_KEY = 'modals:backup_export.create_button'

function createButton(): HTMLButtonElement {
  const btn = screen.getAllByRole('button').find((b) => b.textContent?.trim() === CREATE_KEY)
  if (!btn) throw new Error('create button not found')
  return btn as HTMLButtonElement
}

beforeEach(() => {
  vi.clearAllMocks()
  getEncryptedKeys.mockResolvedValue('encrypted-bundle')
  getAutoUnlockRecoveryPhrase.mockResolvedValue(undefined)
  getDeviceAutoUnlockKey.mockResolvedValue('auto-unlock-key')
  getRecoveryPhrase.mockResolvedValue('  Legal Winner THANK  ')
  deriveBackupKeyMock.mockResolvedValue(KEY)
  createFramedBackup.mockResolvedValue(REPORT)
  liveBackupStore.mockResolvedValue({ readTables: vi.fn(), writeTables: vi.fn() })
  startBackupFileDownload.mockReturnValue('nyx-backup-20260101-000000.nyxbak')
  uploadBackupToCloud.mockResolvedValue({ key: 'backups/x.nyxbak', size: ARCHIVE_BYTES.length })
})

describe('BackupExportModal', () => {
  it('derives the key from the normalized phrase + the same 16-byte salt written to the archive, then downloads the resulting bytes', async () => {
    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(createButton())

    await waitFor(() => expect(createFramedBackup).toHaveBeenCalledTimes(1))

    expect(deriveBackupKeyMock).toHaveBeenCalledTimes(1)
    const [phraseArg, saltArg] = deriveBackupKeyMock.mock.calls[0]! as [string, Uint8Array]
    expect(phraseArg).toBe('legal winner thank')
    expect(saltArg).toHaveLength(16)

    const createArg = createFramedBackup.mock.calls[0]![0] as {
      key: Uint8Array
      salt: Uint8Array
      store: unknown
    }
    expect(createArg.salt).toBe(saltArg)
    expect(createArg.key).toBe(KEY)
    expect(createArg.store).toBeTruthy()

    expect(startBackupFileDownload).toHaveBeenCalledWith(ARCHIVE_BYTES)
    expect(uploadBackupToCloud).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText(/backup_export.result_summary/)).toBeTruthy())
    expect(screen.queryByText(/backup_export.result_cloud/)).toBeNull()
    expect(toast.success).toHaveBeenCalled()
  })

  it('cloud checkbox → uploads the same archive bytes and marks the result', async () => {
    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('backup-export-cloud'))
    fireEvent.click(createButton())

    await waitFor(() => expect(uploadBackupToCloud).toHaveBeenCalledTimes(1))
    const [uploadedBytes] = uploadBackupToCloud.mock.calls[0]! as [Uint8Array]
    expect(uploadedBytes).toBe(ARCHIVE_BYTES)
    expect(startBackupFileDownload).toHaveBeenCalledWith(ARCHIVE_BYTES)

    await waitFor(() => expect(screen.getByText(/backup_export.result_cloud/)).toBeTruthy())
  })

  it('cloud upload fails → the local file is still downloaded, with no "saved to cloud"', async () => {
    uploadBackupToCloud.mockRejectedValue(new Error('Backup too large'))

    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('backup-export-cloud'))
    fireEvent.click(createButton())

    await waitFor(() => expect(uploadBackupToCloud).toHaveBeenCalledTimes(1))
    expect(startBackupFileDownload).toHaveBeenCalledWith(ARCHIVE_BYTES)
    expect(toastError).toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText(/backup_export.result_summary/)).toBeTruthy())
    expect(screen.queryByText('modals:backup_export.result_cloud')).toBeNull()
    expect(screen.getByText(/backup_export.result_cloud_failed/)).toBeTruthy()
  })

  it('cloud upload is rejected because the account is not verified → actionable reason, the local file stays valid', async () => {
    uploadBackupToCloud.mockRejectedValue(
      new ApiError(403, 'SANDBOX_UPLOAD_RESTRICTION: Unverified users cannot store backups.')
    )

    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('backup-export-cloud'))
    fireEvent.click(createButton())

    await waitFor(() => expect(uploadBackupToCloud).toHaveBeenCalledTimes(1))
    expect(startBackupFileDownload).toHaveBeenCalledWith(ARCHIVE_BYTES)
    expect(toastError).toHaveBeenCalledWith(
      'modals:backup_export.upload_unverified',
      expect.anything()
    )

    await waitFor(() =>
      expect(screen.getByText(/backup_export.result_cloud_unverified/)).toBeTruthy()
    )
    expect(screen.queryByText(/backup_export.result_cloud_failed/)).toBeNull()
    expect(screen.queryByText('modals:backup_export.result_cloud')).toBeNull()
  })

  it('network failure during upload → generic message, not an unverified claim', async () => {
    uploadBackupToCloud.mockRejectedValue(new ApiError(0, 'Network error during backup upload'))

    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(screen.getByTestId('backup-export-cloud'))
    fireEvent.click(createButton())

    await waitFor(() => expect(uploadBackupToCloud).toHaveBeenCalledTimes(1))
    expect(toastError).toHaveBeenCalledWith('modals:backup_export.upload_failed', expect.anything())
    await waitFor(() => expect(screen.getByText(/backup_export.result_cloud_failed/)).toBeTruthy())
  })

  it('password prompt cancelled → phrase_required error, no archive is created', async () => {
    getDeviceAutoUnlockKey.mockResolvedValue(undefined)

    render(<BackupExportModal isOpen onClose={() => {}} />)
    fireEvent.click(createButton())

    await waitFor(() => expect(modalState.showPasswordPrompt).toHaveBeenCalledTimes(1))
    const submit = modalState.showPasswordPrompt.mock.calls[0]![0] as (
      password: string | null
    ) => void
    await act(async () => {
      submit(null)
    })

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('modals:backup_export.phrase_required')
    })
    expect(getRecoveryPhrase).not.toHaveBeenCalled()
    expect(createFramedBackup).not.toHaveBeenCalled()
    expect(startBackupFileDownload).not.toHaveBeenCalled()
  })
})
