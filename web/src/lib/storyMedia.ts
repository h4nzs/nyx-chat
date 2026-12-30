// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const STORY_MAX_VIDEO_BYTES = 50 * 1024 * 1024
export const STORY_MAX_VIDEO_DURATION_MS = 30_999
export const STORY_PLAYBACK_MAX_VIDEO_MS = 30_000

export type StoryMediaError =
  | 'video_too_large'
  | 'video_too_long'
  | 'video_unsupported'
  | 'video_unreadable'
  | 'media_unsupported'

export type StoryMediaValidation = { ok: true } | { ok: false; error: StoryMediaError }

function isAcceptedMp4(file: Pick<File, 'type' | 'name'>): boolean {
  const type = file.type.toLowerCase()
  if (type === 'video/mp4') return true
  if (type === '' || type === 'application/octet-stream') return /\.mp4$/i.test(file.name)
  return false
}

export function validateStoryMediaMetadata(input: {
  type: string
  name: string
  size: number
  durationMs?: number
}): StoryMediaValidation {
  const type = input.type.toLowerCase()
  if (type.startsWith('image/')) return { ok: true }
  if (type.startsWith('video/') || /\.(mp4|m4v|mov|webm)$/i.test(input.name)) {
    if (!isAcceptedMp4(input)) return { ok: false, error: 'video_unsupported' }
    if (!Number.isFinite(input.size) || input.size <= 0 || input.size > STORY_MAX_VIDEO_BYTES) {
      return { ok: false, error: 'video_too_large' }
    }
    if (input.durationMs !== undefined) {
      if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) {
        return { ok: false, error: 'video_unreadable' }
      }
      if (input.durationMs > STORY_MAX_VIDEO_DURATION_MS) {
        return { ok: false, error: 'video_too_long' }
      }
    }
    return { ok: true }
  }
  return { ok: false, error: 'media_unsupported' }
}

export function validateStoryMediaFile(file: File): StoryMediaValidation {
  return validateStoryMediaMetadata({ type: file.type, name: file.name, size: file.size })
}

async function readVideoDurationMs(file: Blob): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return null
  const url = URL.createObjectURL(file)
  const video = document.createElement('video')
  video.preload = 'metadata'
  video.muted = true
  video.playsInline = true
  try {
    return await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 10_000)
      const cleanup = () => {
        clearTimeout(timer)
        video.removeEventListener('loadedmetadata', onLoaded)
        video.removeEventListener('error', onError)
        video.removeAttribute('src')
        video.load()
        URL.revokeObjectURL(url)
      }
      const onLoaded = () => {
        const duration = video.duration
        cleanup()
        resolve(Number.isFinite(duration) && duration > 0 ? duration * 1000 : null)
      }
      const onError = () => {
        cleanup()
        resolve(null)
      }
      video.addEventListener('loadedmetadata', onLoaded, { once: true })
      video.addEventListener('error', onError, { once: true })
      video.src = url
    })
  } finally {
    video.remove()
  }
}

export async function validateStoryVideoFile(file: File): Promise<StoryMediaValidation> {
  const staticVerdict = validateStoryMediaFile(file)
  if (!staticVerdict.ok) return staticVerdict
  if (!file.type.toLowerCase().startsWith('video/') && !/\.mp4$/i.test(file.name))
    return { ok: true }
  const durationMs = await readVideoDurationMs(file)
  if (durationMs === null) return { ok: false, error: 'video_unreadable' }
  return validateStoryMediaMetadata({
    type: file.type,
    name: file.name,
    size: file.size,
    durationMs
  })
}

export function getStoryDurationMs(options: {
  videoDurationMs?: number
  text?: string
  hasMedia?: boolean
  isVideo?: boolean
}): number {
  const DEFAULT_DURATION = 5000
  if (options.isVideo || options.videoDurationMs) {
    if (
      typeof options.videoDurationMs === 'number' &&
      Number.isFinite(options.videoDurationMs) &&
      options.videoDurationMs > 0
    ) {
      return Math.min(options.videoDurationMs, STORY_PLAYBACK_MAX_VIDEO_MS)
    }
    return DEFAULT_DURATION
  }
  const length = Array.from(options.text || '').length
  if (length > 0) {
    return DEFAULT_DURATION + Math.max(0, Math.ceil(length / 15) - 1) * 1000
  }
  return DEFAULT_DURATION
}
