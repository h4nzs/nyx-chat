// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface BurnerFileMeta {
  fileUrl: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  fileKey: string;
}

export function extractBurnerFileData(data: Record<string, unknown>): Partial<BurnerFileMeta> {
  const fileUrl = (data.fileUrl as string | undefined) ?? (data.url as string | undefined);
  const fileKey = (data.fileKey as string | undefined) ?? (data.key as string | undefined);

  if (!fileUrl && !fileKey) return {};

  return {
    fileUrl,
    fileName: (data.fileName as string | undefined) ?? (data.name as string | undefined),
    fileType: (data.fileType as string | undefined) ?? (data.mimeType as string | undefined),
    fileSize: (data.fileSize as number | undefined) ?? (data.size as number | undefined),
    fileKey,
  };
}