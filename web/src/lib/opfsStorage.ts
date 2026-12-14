// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

const OPFS_DIR_NAME = 'nyx_attachments_encrypted';
const MAX_CACHE_SIZE_BYTES = 500 * 1024 * 1024;

async function getOpfsDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
}

export async function saveEncryptedToOPFS(fileId: string, encryptedBlob: Blob): Promise<void> {
  try {
    const dir = await getOpfsDir();
    const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileHandle = await dir.getFileHandle(safeId, { create: true });
    
    const writable = await fileHandle.createWritable();
    await writable.write(encryptedBlob);
    await writable.close();
    
    clearOldOPFS().catch(() => {});
  } catch (err) {
    console.warn("[OPFS] Failed to save encrypted blob:", err);
  }
}

export async function getEncryptedFromOPFS(fileId: string): Promise<Blob | null> {
  try {
    const dir = await getOpfsDir();
    const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileHandle = await dir.getFileHandle(safeId);
    const file = await fileHandle.getFile();
    return file;
  } catch {
    return null;
  }
}

export async function wipeOPFS(): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    try {
      await root.removeEntry(OPFS_DIR_NAME, { recursive: true });
      console.log('[OPFS] Wiped attachment cache directory.');
    } catch (_e) {
    }
  } catch (err) {
    console.warn('[OPFS] Wipe failed:', err);
  }
}

export async function clearOldOPFS(): Promise<void> {
  try {
    const dir = await getOpfsDir();
    let totalSize = 0;
    const files: { name: string; size: number; lastModified: number }[] = [];

    // An explicit cast instead of `@ts-ignore`, which would also swallow other errors.
    const entries = dir as unknown as AsyncIterable<[string, FileSystemHandle]>;
    for await (const [name, handle] of entries) {
      if (handle.kind === 'file') {
        const fileHandle = handle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        totalSize += file.size;
        files.push({ name, size: file.size, lastModified: file.lastModified });
      }
    }

    if (totalSize <= MAX_CACHE_SIZE_BYTES) return;

    files.sort((a, b) => a.lastModified - b.lastModified);

    for (const f of files) {
      if (totalSize <= MAX_CACHE_SIZE_BYTES) break;
      await dir.removeEntry(f.name);
      totalSize -= f.size;
      console.log(`[OPFS] Evicted ${f.name} to free space.`);
    }
  } catch (err) {
    console.warn("[OPFS] Cleanup failed:", err);
  }
}
