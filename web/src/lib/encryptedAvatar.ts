// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { decryptFile, encryptFileViaWorker } from '@utils/crypto';
import { sanitizeImage } from './imageSanitizer';
import { uploadToR2 } from './r2';

export interface EncryptedAvatar {
  /** URL publik R2 — isinya ciphertext, bukan gambar. */
  url: string;
  /** Kunci file; ikut di dalam profil/metadata grup yang sudah terenkripsi. */
  key: string;
  /** Tipe gambar asli (setelah sanitasi) untuk dekripsi. */
  type: string;
}

/**
 * [PRIVACY 2026-12-01] Avatar user & grup kini E2E: gambar disanitasi (EXIF
 * hilang), dienkripsi dengan kunci file acak, lalu blob ciphertext yang diunggah.
 * Kunci hanya ada di profil terenkripsi / metadata grup terenkripsi, jadi server
 * dan pemegang URL saja tidak bisa melihat gambar.
 */
export async function uploadEncryptedAvatar(
  file: File,
  folder: 'avatars' | 'groups',
): Promise<EncryptedAvatar> {
  // [PERF 2026-12-07] Avatar hanya tampil 40–128 px (≤ 3× DPR ≈ 384 px), jadi
  // 1024 px membuang ~7× piksel per gambar: mahal di unggah (HP) dan di setiap
  // dekripsi daftar chat. 384 px tetap tajam untuk profil, ~0,35 MB batas atas.
  const clean = await sanitizeImage(file, { maxWidthOrHeight: 384, maxSizeMB: 0.35 });
  const { encryptedBlob, key } = await encryptFileViaWorker(clean);
  const url = await uploadToR2(encryptedBlob, folder);
  return { url, key, type: clean.type || 'image/jpeg' };
}

const objectUrlCache = new Map<string, Promise<string>>();

/**
 * Dekripsi avatar ke object URL. Hasil di-cache per (url, key) supaya daftar
 * chat tidak men-download ulang gambar yang sama untuk setiap render.
 */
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
