// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import {
  getStoryDurationMs,
  STORY_MAX_VIDEO_BYTES,
  STORY_MAX_VIDEO_DURATION_MS,
  STORY_PLAYBACK_MAX_VIDEO_MS,
  validateStoryMediaMetadata
} from '../storyMedia'

describe('storyMedia', () => {
  it('accepts MP4 videos under the duration and size cap', () => {
    expect(
      validateStoryMediaMetadata({
        type: 'video/mp4',
        name: 'clip.mp4',
        size: 2 * 1024 * 1024,
        durationMs: 12_000
      })
    ).toEqual({ ok: true })
    expect(
      validateStoryMediaMetadata({
        type: 'video/mp4',
        name: 'clip.mp4',
        size: STORY_MAX_VIDEO_BYTES,
        durationMs: STORY_MAX_VIDEO_DURATION_MS
      })
    ).toEqual({ ok: true })
  })

  it('rejects non-MP4 containers, oversized files, and videos over 30.999s', () => {
    expect(
      validateStoryMediaMetadata({ type: 'video/webm', name: 'clip.webm', size: 1000 })
    ).toEqual({ ok: false, error: 'video_unsupported' })
    expect(
      validateStoryMediaMetadata({
        type: 'video/mp4',
        name: 'clip.mp4',
        size: STORY_MAX_VIDEO_BYTES + 1
      })
    ).toEqual({ ok: false, error: 'video_too_large' })
    expect(
      validateStoryMediaMetadata({
        type: 'video/mp4',
        name: 'clip.mp4',
        size: 1000,
        durationMs: STORY_MAX_VIDEO_DURATION_MS + 1
      })
    ).toEqual({ ok: false, error: 'video_too_long' })
  })

  it('caps video playback at 30s and extends text stories by 15 chars per second', () => {
    expect(getStoryDurationMs({ isVideo: true, videoDurationMs: 90_000 })).toBe(
      STORY_PLAYBACK_MAX_VIDEO_MS
    )
    expect(getStoryDurationMs({ text: 'hello' })).toBe(5000)
    expect(getStoryDurationMs({ text: 'a'.repeat(31) })).toBe(7000)
  })
})
