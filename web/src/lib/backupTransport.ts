// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { api, ApiError } from './api';
import { readBackupHeader } from './backupFormat';

export const BACKUP_FILE_EXTENSION = 'nyxbak';

export const BACKUP_MIME = 'application/octet-stream';

export function buildBackupFileName(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `nyx-backup-${stamp}.${BACKUP_FILE_EXTENSION}`;
}

export function backupToBlob(bytes: Uint8Array): Blob {
  return new Blob([bytes as BlobPart], { type: BACKUP_MIME });
}

export function startBackupFileDownload(bytes: Uint8Array, filename = buildBackupFileName()): string {
  const url = URL.createObjectURL(backupToBlob(bytes));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return filename;
}

export async function readBackupFile(file: Blob): Promise<Uint8Array> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  readBackupHeader(bytes);
  return bytes;
}

export interface BackupPresignResponse {
  uploadUrl: string;
  key: string;
  size: number;
  urlTtl: number;
  contentType: string;
}

export interface BackupDownloadResponse {
  downloadUrl: string;
  key: string;
  urlTtl: number;
}

export async function presignBackupUpload(size: number, urlTtl?: number): Promise<BackupPresignResponse> {
  return api<BackupPresignResponse>('/api/backup/presign', {
    method: 'POST',
    body: JSON.stringify({ size, urlTtl }),
  });
}

export async function requestBackupDownloadUrl(urlTtl?: number): Promise<BackupDownloadResponse> {
  return api<BackupDownloadResponse>('/api/backup/download-url', {
    method: 'POST',
    body: JSON.stringify({ urlTtl }),
  });
}

export async function deleteCloudBackup(): Promise<void> {
  await api('/api/backup', { method: 'DELETE' });
}

export type BackupPutFn = (url: string, body: Uint8Array, onProgress?: (percent: number) => void) => Promise<void>;

export const putBackupToR2: BackupPutFn = (url, body, onProgress) =>
  new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', BACKUP_MIME);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new ApiError(xhr.status, `Backup upload failed: ${xhr.statusText || xhr.status}`));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error during backup upload'));
    xhr.send(backupToBlob(body));
  });

export interface UploadBackupOptions {
  onProgress?: (percent: number) => void;
  urlTtl?: number;
  put?: BackupPutFn;
}

export async function uploadBackupToCloud(
  bytes: Uint8Array,
  opts: UploadBackupOptions = {}
): Promise<{ key: string; size: number }> {
  const presign = await presignBackupUpload(bytes.length, opts.urlTtl);
  await (opts.put ?? putBackupToR2)(presign.uploadUrl, bytes, opts.onProgress);
  return { key: presign.key, size: presign.size };
}

export async function downloadCloudBackup(signal?: AbortSignal): Promise<Uint8Array> {
  const { downloadUrl } = await requestBackupDownloadUrl();
  const res = await fetch(downloadUrl, { cache: 'no-store', signal });
  if (!res.ok) {
    throw new ApiError(res.status, res.status === 404 ? 'No cloud backup found' : 'Cloud backup download failed');
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  readBackupHeader(bytes);
  return bytes;
}
