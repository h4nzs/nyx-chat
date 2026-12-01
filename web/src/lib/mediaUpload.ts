// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { isImageLike, metadataWarningFor, sanitizeImage, type MetadataWarning } from './imageSanitizer';

export interface PreparedMedia {
  file: File;
  /** Metadata kontainer yang belum dihapus (video/dokumen) — tampilkan peringatan. */
  warning: MetadataWarning | null;
}

export type MediaUploadProfile = 'attachment' | 'story' | 'burner';

const PROFILE_LIMITS: Record<MediaUploadProfile, { maxWidthOrHeight: number; maxSizeMB: number }> = {
  attachment: { maxWidthOrHeight: 1920, maxSizeMB: 1 },
  story: { maxWidthOrHeight: 2048, maxSizeMB: 2 },
  burner: { maxWidthOrHeight: 1920, maxSizeMB: 1 },
};

/**
 * [PRIVACY 2026-12-01] Jalur bersama untuk semua unggahan media pengguna.
 * Gambar selalu di-re-encode (termasuk < 1 MB); video/dokumen diteruskan
 * dengan peringatan eksplisit karena metadata kontainernya belum dibersihkan.
 */
export async function prepareMediaForUpload(
  file: File,
  options: { isHD?: boolean; profile?: MediaUploadProfile } = {},
): Promise<PreparedMedia> {
  const profile = options.profile ?? 'attachment';
  const limits = PROFILE_LIMITS[profile];

  if (isImageLike(file)) {
    const sanitized = await sanitizeImage(file, {
      maxWidthOrHeight: options.isHD && profile === 'attachment' ? 4000 : limits.maxWidthOrHeight,
      maxSizeMB: options.isHD && profile === 'attachment' ? 10 : limits.maxSizeMB,
    });
    return { file: sanitized, warning: null };
  }

  return { file, warning: metadataWarningFor(file) };
}
