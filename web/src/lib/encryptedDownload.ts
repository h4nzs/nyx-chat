// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { LIMITS, encryptedFileSize, maxEncryptedFileSize } from '@nyx/shared'
import { isSafeMetadataSize } from './fileMetadata'

export function maxCiphertextBytesForFileSize(fileSize: unknown): number {
  return isSafeMetadataSize(fileSize)
    ? encryptedFileSize(fileSize)
    : maxEncryptedFileSize(LIMITS.FILE_UPLOAD.FREE)
}

export interface FetchEncryptedBlobOptions {
  maxBytes: number
  signal?: AbortSignal
  onProgress?: (loaded: number, total: number) => void
}

// Streams ciphertext straight to OPFS and stops at the sender's metadata size cap.
export async function fetchEncryptedBlob(
  url: string,
  options: FetchEncryptedBlobOptions
): Promise<Blob> {
  const { maxBytes, signal, onProgress } = options
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('Invalid download size limit')
  }
  const response = await fetch(url, { signal })
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`)
  }

  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => {})
    throw new Error('File exceeds the allowed size')
  }
  const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : maxBytes

  if (!response.body?.getReader) {
    const blob = await response.blob()
    if (blob.size > maxBytes) throw new Error('File exceeds the allowed size')
    onProgress?.(blob.size, total)
    return blob
  }

  const { createOpfsBlobWriter } = await import('@lib/opfsStorage')
  const writer = await createOpfsBlobWriter('dl')
  const parts: Blob[] = []
  const reader = response.body.getReader()
  let loaded = 0
  try {
    for (;;) {
      if (signal?.aborted) {
        const abort = new Error('Download aborted')
        abort.name = 'AbortError'
        throw abort
      }
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      loaded += value.length
      if (loaded > maxBytes) {
        throw new Error('File exceeds the allowed size')
      }
      if (writer) await writer.write(value)
      else parts.push(new Blob([value]))
      onProgress?.(loaded, total)
    }
    return writer ? await writer.close() : new Blob(parts, { type: 'application/octet-stream' })
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (writer) await writer.abort().catch(() => {})
    throw error
  }
}
