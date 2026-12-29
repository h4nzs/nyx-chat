// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createSHA256 } from 'hash-wasm'
import { api, ApiError } from './api'
import { releaseOpfsTempBlob } from './opfsStorage'

export type UploadFolder = 'avatars' | 'attachments' | 'groups' | 'stories'

export interface UploadEncryptedObjectInput {
  blob: Blob
  folder: UploadFolder
  fileRetention?: number
  burnerRoomId?: string
  onProgress?: (percent: number) => void
  signal?: AbortSignal
}

export interface UploadedEncryptedObject {
  url: string
  key: string
  keyToken?: string
}

const MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024
const UPLOAD_MAX_ATTEMPTS = 3
const RETRY_BASE_DELAY_MS = 500
const SINGLE_UPLOAD_TIMEOUT_MS = 180_000
const PART_UPLOAD_TIMEOUT_MS = 300_000
const COMPLETE_TIMEOUT_MS = 300_000
const CHECKSUM_CHUNK_BYTES = 1024 * 1024
const RESUME_PREFIX = 'nyx_upload_resume_v1:'
const RESUME_TTL_MS = 24 * 60 * 60 * 1000

class UploadHttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
    this.name = 'UploadHttpError'
  }
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('Upload aborted')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function isRetryableUploadError(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
  }
  if (error instanceof UploadHttpError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
  }
  return error instanceof TypeError
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function withUploadRetry<T>(
  run: (attempt: number) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) throw abortError(signal)
    try {
      return await run(attempt)
    } catch (error) {
      lastError = error
      if (attempt === UPLOAD_MAX_ATTEMPTS - 1 || !isRetryableUploadError(error)) throw error
      await sleepWithAbort(RETRY_BASE_DELAY_MS * 2 ** attempt, signal)
    }
  }
  throw lastError
}

export async function sha256Blob(
  blob: Blob,
  options: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void } = {}
): Promise<string> {
  const hasher = await createSHA256()
  hasher.init()
  let offset = 0
  while (offset < blob.size) {
    if (options.signal?.aborted) throw abortError(options.signal)
    const end = Math.min(offset + CHECKSUM_CHUNK_BYTES, blob.size)
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
    hasher.update(bytes)
    offset = end
    options.onProgress?.(offset, blob.size)
  }
  return hasher.digest('hex')
}

function putBlobWithXhr(
  url: string,
  blob: Blob,
  options: {
    timeoutMs: number
    signal?: AbortSignal
    onProgress?: (loaded: number, total: number) => void
  }
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError(options.signal))
      return
    }
    const xhr = new XMLHttpRequest()
    let settled = false
    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
    }
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    const onAbort = () => {
      xhr.abort()
      finish(() => reject(abortError(options.signal)))
    }

    xhr.open('PUT', url, true)
    xhr.timeout = options.timeoutMs
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded, event.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        finish(() => resolve())
      } else {
        finish(() => reject(new UploadHttpError(xhr.status, `Upload failed: ${xhr.status}`)))
      }
    }
    xhr.onerror = () => finish(() => reject(new UploadHttpError(0, 'Network error during upload')))
    xhr.ontimeout = () => finish(() => reject(new UploadHttpError(0, 'Upload timeout')))
    xhr.onabort = () => finish(() => reject(abortError(options.signal)))
    if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true })
    xhr.send(blob)
  })
}

interface PresignedResponse {
  uploadUrl: string
  key: string
  keyToken?: string
  publicUrl: string
}

interface MultipartCreateResponse {
  token: string
  key: string
  keyToken?: string
  publicUrl: string
  partSize: number
  partCount: number
  fileSize: number
}

interface ResumeState extends MultipartCreateResponse {
  checksum: string
  folder: UploadFolder
  fileRetention: number
  expiresAt: number
  burnerRoomId?: string
}

function resumeStorageKey(input: {
  folder: UploadFolder
  fileSize: number
  fileRetention: number
  burnerRoomId?: string
  checksum: string
}): string {
  return `${RESUME_PREFIX}${input.folder}:${input.burnerRoomId ?? 'account'}:${input.fileRetention}:${input.fileSize}:${input.checksum}`
}

function loadResume(key: string): ResumeState | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ResumeState>
    if (
      typeof parsed.token !== 'string' ||
      typeof parsed.key !== 'string' ||
      typeof parsed.publicUrl !== 'string' ||
      typeof parsed.partSize !== 'number' ||
      typeof parsed.partCount !== 'number' ||
      typeof parsed.fileSize !== 'number' ||
      typeof parsed.checksum !== 'string' ||
      typeof parsed.folder !== 'string' ||
      typeof parsed.fileRetention !== 'number' ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt <= Date.now()
    ) {
      clearResume(key)
      return null
    }
    return parsed as ResumeState
  } catch {
    clearResume(key)
    return null
  }
}

function cleanupExpiredResumes(): void {
  try {
    if (typeof localStorage === 'undefined') return
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key?.startsWith(RESUME_PREFIX)) keys.push(key)
    }
    for (const key of keys) loadResume(key)
  } catch {
    // Ignore unavailable storage.
  }
}

function saveResume(key: string, state: ResumeState): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, JSON.stringify(state))
  } catch {
    // Resume is an optimization; a full storage quota must not fail the upload.
  }
}

function clearResume(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
  } catch {
    // Ignore unavailable storage.
  }
}

function expectedPartSize(
  state: { fileSize: number; partSize: number; partCount: number },
  partNumber: number
): number {
  if (partNumber < state.partCount) return state.partSize
  return state.fileSize - state.partSize * (state.partCount - 1)
}

async function uploadSingle(
  input: UploadEncryptedObjectInput,
  checksum: string
): Promise<UploadedEncryptedObject> {
  const { blob, folder, fileRetention = 0, burnerRoomId, onProgress, signal } = input
  const isBurnerUpload = Boolean(burnerRoomId)
  const presign = await withUploadRetry(
    () =>
      api<PresignedResponse>(
        isBurnerUpload ? '/api/uploads/burner-presigned' : '/api/uploads/presigned',
        {
          method: 'POST',
          signal,
          timeoutMs: 30_000,
          body: JSON.stringify({
            fileType: 'application/octet-stream',
            folder,
            fileSize: blob.size,
            fileRetention,
            ...(isBurnerUpload ? { roomId: burnerRoomId } : {})
          })
        }
      ),
    signal
  )
  if (!presign.uploadUrl || !presign.key || !presign.publicUrl) {
    throw new Error('Upload presign response was invalid')
  }

  await withUploadRetry(async () => {
    onProgress?.(0)
    await putBlobWithXhr(presign.uploadUrl, blob, {
      signal,
      timeoutMs: SINGLE_UPLOAD_TIMEOUT_MS,
      onProgress: (loaded, total) => {
        if (total > 0) onProgress?.(Math.min(95, Math.round((loaded / total) * 95)))
      }
    })
  }, signal)

  onProgress?.(97)
  await withUploadRetry(
    () =>
      api<{ ok: boolean }>(
        isBurnerUpload ? '/api/uploads/burner-confirm' : '/api/uploads/confirm',
        {
          method: 'POST',
          signal,
          timeoutMs: COMPLETE_TIMEOUT_MS,
          body: JSON.stringify(
            isBurnerUpload
              ? { key: presign.key, keyToken: presign.keyToken, checksum, roomId: burnerRoomId }
              : { key: presign.key, keyToken: presign.keyToken, checksum, fileRetention }
          )
        }
      ),
    signal
  )
  onProgress?.(100)
  return { url: presign.publicUrl, key: presign.key, keyToken: presign.keyToken }
}

async function uploadMultipart(
  input: UploadEncryptedObjectInput,
  checksum: string
): Promise<UploadedEncryptedObject> {
  const { blob, folder, fileRetention = 0, burnerRoomId, onProgress, signal } = input
  const isBurnerUpload = Boolean(burnerRoomId)
  const storageKey = resumeStorageKey({
    folder,
    fileSize: blob.size,
    fileRetention,
    burnerRoomId,
    checksum
  })
  cleanupExpiredResumes()
  const basePath = isBurnerUpload ? '/api/uploads/burner-multipart' : '/api/uploads/multipart'
  const statusPath = `${basePath}/status`
  const partUrlPath = `${basePath}/part-url`
  const completePath = `${basePath}/complete`

  let state: ResumeState | null = loadResume(storageKey)
  const uploadedParts = new Set<number>()

  if (state) {
    try {
      const status = await withUploadRetry(
        () =>
          api<{ parts: Array<{ partNumber: number; size: number | null }> }>(statusPath, {
            method: 'POST',
            signal,
            timeoutMs: 30_000,
            body: JSON.stringify({ token: state!.token })
          }),
        signal
      )
      for (const part of status.parts ?? []) {
        if (
          Number.isInteger(part.partNumber) &&
          part.partNumber >= 1 &&
          part.partNumber <= state.partCount &&
          part.size === expectedPartSize(state, part.partNumber)
        ) {
          uploadedParts.add(part.partNumber)
        }
      }
    } catch (error) {
      if (error instanceof ApiError && [400, 403, 404].includes(error.status)) {
        clearResume(storageKey)
        state = null
      } else {
        throw error
      }
    }
  }

  if (!state) {
    const created = await withUploadRetry(
      () =>
        api<MultipartCreateResponse>(basePath, {
          method: 'POST',
          signal,
          timeoutMs: 30_000,
          body: JSON.stringify({
            fileType: 'application/octet-stream',
            folder,
            fileSize: blob.size,
            fileRetention,
            checksum,
            ...(isBurnerUpload ? { roomId: burnerRoomId } : {})
          })
        }),
      signal
    )
    if (
      !created.token ||
      !created.key ||
      !created.publicUrl ||
      !Number.isInteger(created.partSize) ||
      created.partSize <= 0 ||
      !Number.isInteger(created.partCount) ||
      created.partCount <= 0
    ) {
      throw new Error('Multipart upload response was invalid')
    }
    state = {
      ...created,
      checksum,
      folder,
      fileRetention,
      expiresAt: Date.now() + RESUME_TTL_MS,
      ...(burnerRoomId ? { burnerRoomId } : {})
    }
    saveResume(storageKey, state)
  }

  const partProgress = new Map<number, number>()
  const reportProgress = () => {
    if (!state) return
    let loaded = 0
    for (const value of partProgress.values()) loaded += value
    onProgress?.(Math.min(96, Math.round((loaded / state.fileSize) * 96)))
  }

  for (let partNumber = 1; partNumber <= state.partCount; partNumber += 1) {
    if (uploadedParts.has(partNumber)) {
      partProgress.set(partNumber, expectedPartSize(state, partNumber))
      continue
    }
    const size = expectedPartSize(state, partNumber)
    const start = (partNumber - 1) * state.partSize
    const partBlob = blob.slice(start, start + size)
    await withUploadRetry(async () => {
      partProgress.set(partNumber, 0)
      reportProgress()
      const partUrl = await api<{ uploadUrl: string; partNumber: number; partSize: number }>(
        partUrlPath,
        {
          method: 'POST',
          signal,
          timeoutMs: 30_000,
          body: JSON.stringify({ token: state!.token, partNumber })
        }
      )
      if (!partUrl.uploadUrl) throw new Error('Upload part URL response was invalid')
      await putBlobWithXhr(partUrl.uploadUrl, partBlob, {
        signal,
        timeoutMs: PART_UPLOAD_TIMEOUT_MS,
        onProgress: (loaded) => {
          partProgress.set(partNumber, Math.min(loaded, size))
          reportProgress()
        }
      })
    }, signal)
    partProgress.set(partNumber, size)
    reportProgress()
  }

  let completed: { ok: boolean; key?: string; publicUrl?: string }
  try {
    completed = await withUploadRetry(
      () =>
        api<{ ok: boolean; key?: string; publicUrl?: string }>(completePath, {
          method: 'POST',
          signal,
          timeoutMs: COMPLETE_TIMEOUT_MS,
          body: JSON.stringify({ token: state!.token })
        }),
      signal
    )
  } catch (error) {
    if (error instanceof ApiError && [403, 404, 422].includes(error.status)) {
      clearResume(storageKey)
    }
    throw error
  }
  clearResume(storageKey)
  onProgress?.(100)
  return {
    url: completed.publicUrl ?? state.publicUrl,
    key: state.key,
    keyToken: state.keyToken
  }
}

export async function uploadEncryptedObject(
  input: UploadEncryptedObjectInput
): Promise<UploadedEncryptedObject> {
  if (!input.blob || input.blob.size === 0) throw new Error('Cannot upload an empty file')
  let checksum: string | null = null
  const isMultipart = input.blob.size >= MULTIPART_THRESHOLD_BYTES
  try {
    checksum = await sha256Blob(input.blob, { signal: input.signal })
    if (isMultipart) {
      const storageKey = resumeStorageKey({
        folder: input.folder,
        fileSize: input.blob.size,
        fileRetention: input.fileRetention ?? 0,
        burnerRoomId: input.burnerRoomId,
        checksum
      })
      try {
        return await uploadMultipart(input, checksum)
      } catch (error) {
        if (isAbortError(error)) throw error
        clearResume(storageKey)
        if (error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status)) {
          return await uploadMultipart(input, checksum)
        }
        throw error
      }
    }
    return await uploadSingle(input, checksum)
  } catch (error) {
    if (isMultipart && checksum) {
      clearResume(
        resumeStorageKey({
          folder: input.folder,
          fileSize: input.blob.size,
          fileRetention: input.fileRetention ?? 0,
          burnerRoomId: input.burnerRoomId,
          checksum
        })
      )
    }
    throw error
  } finally {
    await releaseOpfsTempBlob(input.blob).catch(() => {})
  }
}

export async function uploadToR2(
  file: File | Blob,
  folder: 'avatars' | 'attachments' | 'groups',
  onProgress?: (percent: number) => void
): Promise<string> {
  const uploaded = await uploadEncryptedObject({ blob: file, folder, onProgress })
  return uploaded.url
}
