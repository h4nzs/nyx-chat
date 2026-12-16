// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

vi.mock('../ui/ModalBase', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? React.createElement('div', null, children) : null,
}));

const readBackupFile = vi.fn();
const downloadCloudBackup = vi.fn();
vi.mock('@lib/backupTransport', () => ({
  readBackupFile: (...args: unknown[]) => readBackupFile(...args),
  downloadCloudBackup: (...args: unknown[]) => downloadCloudBackup(...args),
}));

const openFramedBackupWithPhrase = vi.fn();
const liveBackupStore = vi.fn();
vi.mock('@lib/backupRestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/backupRestore')>();
  return {
    ...actual,
    openFramedBackupWithPhrase: (...args: unknown[]) => openFramedBackupWithPhrase(...args),
    liveBackupStore: (...args: unknown[]) => liveBackupStore(...args),
    formatBackupSize: () => '1.00 KB',
  };
});

vi.mock('@lib/sodiumInitializer', () => ({ getSodium: vi.fn(async () => ({})) }));
vi.mock('@lib/backupFormat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/backupFormat')>();
  return { ...actual, libsodiumBackupCrypto: vi.fn(() => ({})) };
});
vi.mock('@lib/backupPayload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lib/backupPayload')>();
  return { ...actual, libsodiumBackupValueCodec: vi.fn(() => ({})) };
});

const identityKeysClear = vi.fn();
vi.mock('@lib/keychainDb', () => ({
  clearIdentityKeys: (...a: unknown[]) => identityKeysClear(...a),
}));

import toast from 'react-hot-toast';
import { ApiError } from '@lib/api';
import BackupRestoreModal from '../BackupRestoreModal';

const RESTORE_KEY = 'modals:backup_restore.restore_button';

function restoreButton(): HTMLButtonElement {
  const btn = screen.getAllByRole('button').find((b) => b.textContent?.trim() === RESTORE_KEY);
  if (!btn) throw new Error('Restore button not found');
  return btn as HTMLButtonElement;
}

function chooseFile(name = 'nyx-backup-20260101-000000.nyxbak') {
  const input = screen.getByTestId('nyxbak-file-input') as HTMLInputElement;
  const file = new File(['NYXB'], name, { type: 'application/octet-stream' });
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

beforeEach(() => {
  vi.clearAllMocks();
  liveBackupStore.mockResolvedValue({ readTables: vi.fn(), writeTables: vi.fn() });
  vi.spyOn(window, 'location', 'get').mockReturnValue({ reload: vi.fn() } as unknown as Location);
});

describe('BackupRestoreModal', () => {
  it('rejects a foreign file without calling restore', async () => {
    readBackupFile.mockRejectedValue(new Error('Not a NYX backup file'));

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    chooseFile('random.bin');

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('modals:backup_restore.invalid_file');
    });
    expect(openFramedBackupWithPhrase).not.toHaveBeenCalled();
  });

  it('Restore button is inactive until a file and phrase are present', async () => {
    readBackupFile.mockResolvedValue(new Uint8Array([0x4e, 0x59, 0x58, 0x42]));

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    expect(restoreButton()).toBeDisabled();

    chooseFile();
    await waitFor(() => expect(screen.getByText(/nyx-backup-/)).toBeTruthy());
    expect(restoreButton()).toBeDisabled();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'words here' } });
    expect(restoreButton()).toBeEnabled();
  });

  it('restore normalizes the phrase and uses the archive bytes that were read', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    readBackupFile.mockResolvedValue(bytes);
    openFramedBackupWithPhrase.mockResolvedValue({ records: 1234, size: 4096, tables: {}, frameCount: 1, formatVersion: 1 });
    localStorage.setItem('deviceId', 'old-device');

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    chooseFile();
    await waitFor(() => expect(screen.getByText(/nyx-backup-/)).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  LEGAL Winner THANK  ' } });
    fireEvent.click(restoreButton());

    await waitFor(() => expect(openFramedBackupWithPhrase).toHaveBeenCalledTimes(1));
    const arg = openFramedBackupWithPhrase.mock.calls[0]![0] as {
      bytes: Uint8Array;
      phrase: string;
      store: unknown;
    };
    expect(arg.bytes).toBe(bytes);
    expect(arg.phrase).toBe('legal winner thank');
    expect(arg.store).toBeTruthy();

    await waitFor(() => expect(identityKeysClear).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem('deviceId')).toBeNull();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('fetch from cloud → archive bytes from R2 use the same restore path', async () => {
    const cloudBytes = new Uint8Array([0x4e, 0x59, 0x58, 0x42, 9]);
    downloadCloudBackup.mockResolvedValue(cloudBytes);
    openFramedBackupWithPhrase.mockResolvedValue({ records: 5, size: 12, tables: {}, frameCount: 1, formatVersion: 1 });

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('backup-restore-cloud'));

    await waitFor(() => expect(downloadCloudBackup).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('modals:backup_restore.cloud_source')).toBeTruthy());

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'legal winner thank' } });
    fireEvent.click(restoreButton());

    await waitFor(() => expect(openFramedBackupWithPhrase).toHaveBeenCalledTimes(1));
    expect((openFramedBackupWithPhrase.mock.calls[0]![0] as { bytes: Uint8Array }).bytes).toBe(cloudBytes);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('cloud without backup (404) → specific message, restore is not run', async () => {
    downloadCloudBackup.mockRejectedValue(new ApiError(404, 'No cloud backup found'));

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('backup-restore-cloud'));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('modals:backup_restore.cloud_missing');
    });
    expect(restoreButton()).toBeDisabled();
    expect(openFramedBackupWithPhrase).not.toHaveBeenCalled();
  });

  it('wrong phrase → error is shown, with no success claim', async () => {
    readBackupFile.mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
    openFramedBackupWithPhrase.mockRejectedValue(new Error('Frame authentication failed (tamper or wrong key)'));

    render(<BackupRestoreModal isOpen onClose={() => {}} />);
    chooseFile();
    await waitFor(() => expect(screen.getByText(/nyx-backup-/)).toBeTruthy());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'wrong phrase here' } });
    fireEvent.click(restoreButton());

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('modals:backup_restore.wrong_phrase');
    });
    expect(identityKeysClear).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
