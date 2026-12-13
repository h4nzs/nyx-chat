// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { decryptFile, encryptFileViaWorker } from '@utils/crypto';
import { sanitizeImage } from './imageSanitizer';
import { uploadToR2 } from './r2';

export interface EncryptedAvatar {
  url: string;
  key: string;
  type: string;
}

export async function uploadEncryptedAvatar(
  file: File,
  folder: 'avatars' | 'groups',
): Promise<EncryptedAvatar> {
  const clean = await sanitizeImage(file, { maxWidthOrHeight: 384, maxSizeMB: 0.35 });
  const { encryptedBlob, key } = await encryptFileViaWorker(clean);
  const url = await uploadToR2(encryptedBlob, folder);
  return { url, key, type: clean.type || 'image/jpeg' };
}

const objectUrlCache = new Map<string, Promise<string>>();

export function resolveAvatarObjectUrl(
  url: string | null | undefined,
  key: string | null | undefined,
  type?: string | null,
): Promise<string> | null {
  if (!url) return null;
  if (!key) return Promise.resolve(url);
  if (url.startsWith('blob:')) return Promise.resolve(url);

  const cacheKey = `${url}\n${key}`;
  const cached = objectUrlCache.get(cacheKey);
  if (cached) return cached;

  const pending = (async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`AVATAR_FETCH_FAILED_${response.status}`);
    const encryptedBlob = await response.blob();
    const decrypted = await decryptFile(encryptedBlob, key, type || 'image/jpeg');
    return URL.createObjectURL(decrypted);
  })();

  objectUrlCache.set(cacheKey, pending);
  pending.catch(() => objectUrlCache.delete(cacheKey));
  return pending;
}
