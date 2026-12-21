// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  isImageLike,
  MediaSanitizationError,
  sanitizeImage,
  type MetadataWarning
} from './imageSanitizer'
import { sanitizeDisplayFilename } from './fileUtils'
import {
  isPdfDocument,
  isZipDocument,
  sanitizeDocument,
  sanitizeMp4Video,
  sanitizeWebpImage,
  type MediaValidator
} from './mediaSanitizer'

export interface PreparedMedia {
  file: File
  warning: MetadataWarning | null
}

export type MediaUploadProfile = 'attachment' | 'story' | 'burner'

const PROFILE_LIMITS: Record<MediaUploadProfile, { maxWidthOrHeight: number; maxSizeMB: number }> =
  {
    attachment: { maxWidthOrHeight: 1920, maxSizeMB: 1 },
    story: { maxWidthOrHeight: 2048, maxSizeMB: 2 },
    burner: { maxWidthOrHeight: 1920, maxSizeMB: 1 }
  }

const SANITIZED_VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov'])

function isWebp(file: File): boolean {
  return file.type.toLowerCase() === 'image/webp' || /\.webp$/i.test(file.name)
}

function isVideoLike(file: File): boolean {
  return file.type.startsWith('video/') || SANITIZED_VIDEO_EXTENSIONS.has(extensionOf(file.name))
}

function isDocumentLike(file: File): boolean {
  if (isPdfDocument(file) || isZipDocument(file)) return true
  const type = file.type.toLowerCase()
  return (
    type === 'application/rtf' ||
    type.startsWith('application/msword') ||
    type.startsWith('application/vnd.ms-')
  )
}

function extensionOf(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? ''
}

export async function prepareMediaForUpload(
  file: File,
  options: { isHD?: boolean; profile?: MediaUploadProfile; validator?: MediaValidator } = {}
): Promise<PreparedMedia> {
  const profile = options.profile ?? 'attachment'
  const limits = PROFILE_LIMITS[profile]
  const safeName = sanitizeDisplayFilename(file.name)
  const safeFile =
    safeName === file.name
      ? file
      : new File([file], safeName, { type: file.type, lastModified: file.lastModified })

  if (isImageLike(safeFile)) {
    if (isWebp(safeFile)) {
      const webp = await sanitizeWebpImage(safeFile, options.validator)
      const sanitized = await sanitizeImage(webp, {
        maxWidthOrHeight: options.isHD && profile === 'attachment' ? 4000 : limits.maxWidthOrHeight,
        maxSizeMB: options.isHD && profile === 'attachment' ? 10 : limits.maxSizeMB
      })
      return { file: sanitized, warning: null }
    }
    const sanitized = await sanitizeImage(safeFile, {
      maxWidthOrHeight: options.isHD && profile === 'attachment' ? 4000 : limits.maxWidthOrHeight,
      maxSizeMB: options.isHD && profile === 'attachment' ? 10 : limits.maxSizeMB
    })
    return { file: sanitized, warning: null }
  }

  if (isVideoLike(safeFile)) {
    if (!SANITIZED_VIDEO_EXTENSIONS.has(extensionOf(safeFile.name)) && file.type !== 'video/mp4') {
      throw new MediaSanitizationError('UNSUPPORTED_VIDEO')
    }
    return { file: await sanitizeMp4Video(safeFile, options.validator), warning: null }
  }

  if (isDocumentLike(safeFile)) {
    return { file: await sanitizeDocument(safeFile), warning: null }
  }

  return { file: safeFile, warning: null }
}
