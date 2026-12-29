// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isSafeAttachmentUrl, isSafeMetadataSize, resolveFileMimeType } from './fileMetadata'

export interface BurnerFileMeta {
  fileUrl: string
  fileName: string
  fileType: string
  fileSize: number
  fileKey: string
  keyToken: string
}

export function extractBurnerFileData(data: Record<string, unknown>): Partial<BurnerFileMeta> {
  const rawUrl = (data.fileUrl as string | undefined) ?? (data.url as string | undefined)
  const fileKey = (data.fileKey as string | undefined) ?? (data.key as string | undefined)
  const fileName = (data.fileName as string | undefined) ?? (data.name as string | undefined)
  const rawType = (data.fileType as string | undefined) ?? (data.mimeType as string | undefined)
  const rawSize = (data.fileSize as number | undefined) ?? (data.size as number | undefined)

  if (!rawUrl && !fileKey) return {}
  if (rawUrl && !isSafeAttachmentUrl(rawUrl)) return {}

  return {
    ...(rawUrl ? { fileUrl: rawUrl } : {}),
    ...(fileName ? { fileName } : {}),
    fileType: resolveFileMimeType(rawType, fileName),
    ...(isSafeMetadataSize(rawSize) ? { fileSize: rawSize } : {}),
    ...(fileKey ? { fileKey } : {}),
    ...(typeof data.keyToken === 'string' ? { keyToken: data.keyToken } : {})
  }
}
