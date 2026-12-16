// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


function getExtension(filename: string): string {
  if (!filename) return ""
  const clean = filename.split("?")[0]?.split("#")[0]
  if (!clean) return ""
  return clean.slice(((clean.lastIndexOf(".") - 1) >>> 0) + 2).toLowerCase()
}

export function isImageFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ["jpg", "jpeg", "png", "gif", "webp", "svg"].includes(ext)
}

export function isVideoFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ["mp4", "webm", "ogg"].includes(ext)
}

export function isAudioFile(filename: string): boolean {
  const ext = getExtension(filename)
  return ["mp3", "wav", "ogg"].includes(ext)
}
