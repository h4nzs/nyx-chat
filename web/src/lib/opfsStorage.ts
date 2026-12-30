// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createLogger } from './logger'

const logger = createLogger('lib/opfsStorage')
const OPFS_DIR_PREFIX = 'nyx_attachments_encrypted'
const SLOT_DIRS = {
  a: `${OPFS_DIR_PREFIX}_a`,
  b: `${OPFS_DIR_PREFIX}_b`
} as const
const ACTIVE_SLOT_FILE = `${OPFS_DIR_PREFIX}_active`
const TEMP_DIR = `${OPFS_DIR_PREFIX}_tmp`
const TEMP_MAX_AGE_MS = 60 * 60 * 1000
const MAX_CACHE_SIZE_BYTES = 500 * 1024 * 1024

const tempBlobEntries = new WeakMap<Blob, { dir: FileSystemDirectoryHandle; name: string }>()

type Slot = keyof typeof SLOT_DIRS

async function removeEntryIfExists(
  root: FileSystemDirectoryHandle,
  name: string,
  recursive = false
): Promise<void> {
  try {
    await root.removeEntry(name, { recursive })
  } catch (error) {
    if ((error as { name?: string }).name !== 'NotFoundError') throw error
  }
}

async function readActiveSlot(root: FileSystemDirectoryHandle): Promise<Slot> {
  try {
    const handle = await root.getFileHandle(ACTIVE_SLOT_FILE)
    const value = (await (await handle.getFile()).text()).trim()
    return value === 'b' ? 'b' : 'a'
  } catch {
    return 'a'
  }
}

async function writeActiveSlot(root: FileSystemDirectoryHandle, slot: Slot): Promise<void> {
  const handle = await root.getFileHandle(ACTIVE_SLOT_FILE, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(slot)
  } finally {
    await writable.close()
  }
}

async function getOpfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory()
  const slot = await readActiveSlot(root)
  return await root.getDirectoryHandle(SLOT_DIRS[slot], { create: true })
}

async function writeFileToDir(
  dir: FileSystemDirectoryHandle,
  fileId: string,
  data: Uint8Array | Blob
): Promise<void> {
  const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const fileHandle = await dir.getFileHandle(safeId, { create: true })
  const copy =
    data instanceof Blob
      ? data
      : (() => {
          const bytes = new Uint8Array(data.length)
          bytes.set(data)
          return bytes
        })()
  const writable = await fileHandle.createWritable()
  try {
    await writable.write(copy)
  } finally {
    await writable.close()
  }
}

async function cleanupOldTempFiles(dir: FileSystemDirectoryHandle): Promise<void> {
  const now = Date.now()
  const entries = dir as unknown as AsyncIterable<[string, FileSystemHandle]>
  for await (const [name, handle] of entries) {
    if (handle.kind !== 'file') continue
    try {
      const file = await (handle as FileSystemFileHandle).getFile()
      if (now - file.lastModified > TEMP_MAX_AGE_MS) await dir.removeEntry(name)
    } catch {
      // Another tab may have removed the temp file already.
    }
  }
}

export interface OpfsBlobWriter {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<Blob>
  abort(): Promise<void>
}

// Streams large encrypted/decrypted blobs to disk instead of keeping one contiguous buffer.
export async function createOpfsBlobWriter(prefix = 'tmp'): Promise<OpfsBlobWriter | null> {
  try {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle(TEMP_DIR, { create: true })
    cleanupOldTempFiles(dir).catch(() => {})
    const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_')
    const name = `${safePrefix}_${crypto.randomUUID().replace(/-/g, '')}`
    const fileHandle = await dir.getFileHandle(name, { create: true })
    const writable = await fileHandle.createWritable()
    let closed = false
    return {
      async write(chunk) {
        await writable.write(chunk as unknown as FileSystemWriteChunkType)
      },
      async close() {
        closed = true
        await writable.close()
        const file = await fileHandle.getFile()
        tempBlobEntries.set(file, { dir, name })
        return file
      },
      async abort() {
        if (!closed) await writable.abort().catch(() => {})
        await dir.removeEntry(name).catch(() => {})
      }
    }
  } catch {
    return null
  }
}

export function trackOpfsTempBlob(alias: Blob, source: Blob): void {
  const entry = tempBlobEntries.get(source)
  if (entry) tempBlobEntries.set(alias, entry)
}

export function isTrackedOpfsTempBlob(blob: Blob): boolean {
  return tempBlobEntries.has(blob)
}

export async function releaseOpfsTempBlob(blob: Blob): Promise<void> {
  const entry = tempBlobEntries.get(blob)
  if (!entry) return
  tempBlobEntries.delete(blob)
  await entry.dir.removeEntry(entry.name).catch(() => {})
}

export async function saveEncryptedToOPFS(fileId: string, encryptedBlob: Blob): Promise<void> {
  try {
    const dir = await getOpfsDir()
    await writeFileToDir(dir, fileId, encryptedBlob)
    clearOldOPFS().catch(() => {})
  } catch (err) {
    logger.warn('[OPFS] Failed to save encrypted blob:', err)
  }
}

export async function getEncryptedFromOPFS(fileId: string): Promise<Blob | null> {
  try {
    const dir = await getOpfsDir()
    const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const fileHandle = await dir.getFileHandle(safeId)
    const file = await fileHandle.getFile()
    return file
  } catch {
    return null
  }
}

export async function removeEncryptedFromOPFS(fileId: string): Promise<void> {
  try {
    const dir = await getOpfsDir()
    const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_')
    await dir.removeEntry(safeId)
  } catch (err) {
    if ((err as { name?: string }).name !== 'NotFoundError') {
      logger.warn('[OPFS] Failed to remove encrypted blob:', err)
    }
  }
}

export async function listEncryptedFromOPFS(): Promise<Array<{ id: string; data: Uint8Array }>> {
  const dir = await getOpfsDir()
  const out: Array<{ id: string; data: Uint8Array }> = []
  const entries = dir as unknown as AsyncIterable<[string, FileSystemHandle]>
  for await (const [name, handle] of entries) {
    if (handle.kind !== 'file') continue
    const file = await (handle as FileSystemFileHandle).getFile()
    out.push({ id: name, data: new Uint8Array(await file.arrayBuffer()) })
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

export async function writeEncryptedToOPFS(fileId: string, data: Uint8Array): Promise<void> {
  const dir = await getOpfsDir()
  await writeFileToDir(dir, fileId, data)
}

/** Stage a full restore in the inactive slot and switch only after every write succeeds. */
export async function replaceEncryptedOPFS(
  entries: Array<{ id: string; data: Uint8Array }>
): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const current = await readActiveSlot(root)
  const next: Slot = current === 'a' ? 'b' : 'a'
  const nextDirName = SLOT_DIRS[next]
  await removeEntryIfExists(root, nextDirName, true)
  const staging = await root.getDirectoryHandle(nextDirName, { create: true })
  try {
    for (const entry of entries) await writeFileToDir(staging, entry.id, entry.data)
    await writeActiveSlot(root, next)
  } catch (error) {
    await removeEntryIfExists(root, nextDirName, true).catch(() => {})
    throw error
  }
  await removeEntryIfExists(root, SLOT_DIRS[current], true).catch(() => {})
}

async function removeAllAttachmentDirs(root: FileSystemDirectoryHandle): Promise<void> {
  await removeEntryIfExists(root, SLOT_DIRS.a, true)
  await removeEntryIfExists(root, SLOT_DIRS.b, true)
  await removeEntryIfExists(root, TEMP_DIR, true)
  await removeEntryIfExists(root, ACTIVE_SLOT_FILE)
}

export async function clearEncryptedOPFS(): Promise<void> {
  const root = await navigator.storage.getDirectory()
  await removeAllAttachmentDirs(root)
}

export async function wipeOPFS(): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory()
    try {
      await removeAllAttachmentDirs(root)
      logger.info('[OPFS] Wiped attachment cache directory.')
    } catch (_e) {}
  } catch (err) {
    logger.warn('[OPFS] Wipe failed:', err)
  }
}

export async function clearOldOPFS(): Promise<void> {
  try {
    const dir = await getOpfsDir()
    let totalSize = 0
    const files: { name: string; size: number; lastModified: number }[] = []

    // An explicit cast instead of `@ts-ignore`, which would also swallow other errors.
    const entries = dir as unknown as AsyncIterable<[string, FileSystemHandle]>
    for await (const [name, handle] of entries) {
      if (handle.kind === 'file') {
        const fileHandle = handle as FileSystemFileHandle
        const file = await fileHandle.getFile()
        totalSize += file.size
        files.push({ name, size: file.size, lastModified: file.lastModified })
      }
    }

    if (totalSize <= MAX_CACHE_SIZE_BYTES) return

    files.sort((a, b) => a.lastModified - b.lastModified)

    for (const f of files) {
      if (totalSize <= MAX_CACHE_SIZE_BYTES) break
      await dir.removeEntry(f.name)
      totalSize -= f.size
      logger.info(`[OPFS] Evicted ${f.name} to free space.`)
    }
  } catch (err) {
    logger.warn('[OPFS] Cleanup failed:', err)
  }
}
