// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { OHTTP_PREVIEW_MAX_BODY_BYTES } from '@nyx/shared'
import {
  canonicalPreviewUrl,
  extractPreviewUrls,
  findPreviewUrl,
  parseFetchedLinkPreview,
  parseLinkPreviewImage,
  parseLinkPreviewPayload
} from '../linkPreview'

const IMAGE_KEY = 'A'.repeat(43)

describe('link preview URL rules', () => {
  it('accepts only canonical HTTPS URLs without credentials or excluded domains', () => {
    expect(canonicalPreviewUrl('https://signal.org/blog#section')).toBe('https://signal.org/blog')
    for (const rejected of [
      'http://signal.org/blog',
      ['java', 'script:alert(1)'].join(':'),
      'https://user:pass@signal.org/blog',
      'https://localhost/article',
      'https://example.com/article',
      'https://foo.onion/',
      'https://intranet/article'
    ]) {
      expect(canonicalPreviewUrl(rejected)).toBeNull()
    }
  })

  it('fits a maximum-length URL inside the preview OHTTP body limit', () => {
    const url = `https://signal.org/${'a'.repeat(4096 - 'https://signal.org/'.length)}`
    expect(url.length).toBe(4096)
    expect(canonicalPreviewUrl(url)).toBe(url)
    const body = new TextEncoder().encode(JSON.stringify({ url }))
    expect(body.length).toBeLessThanOrEqual(OHTTP_PREVIEW_MAX_BODY_BYTES)
  })

  it('extracts URLs from text and strips surrounding punctuation', () => {
    const text = 'Read (https://signal.org/blog/post). Also https://signal.org/other!'
    expect(extractPreviewUrls(text)).toEqual([
      'https://signal.org/blog/post',
      'https://signal.org/other'
    ])
    expect(findPreviewUrl('no links here')).toBeNull()
  })
})

describe('link preview payload validation', () => {
  const body = 'Check this out: https://signal.org/blog/post'
  const raw = {
    url: 'https://signal.org/blog/post',
    title: '  Signal\n Blog  ',
    description: 'A post',
    siteName: 'Signal',
    image: { url: '/api/uploads/file/abc', key: IMAGE_KEY, type: 'image/webp', size: 1200 }
  }

  it('accepts a preview whose URL is in the message body and validates its image descriptor', () => {
    expect(parseLinkPreviewPayload(raw, body)).toEqual({
      url: 'https://signal.org/blog/post',
      title: 'Signal Blog',
      description: 'A post',
      siteName: 'Signal',
      image: { url: '/api/uploads/file/abc', key: IMAGE_KEY, type: 'image/webp', size: 1200 }
    })
  })

  it('drops a preview whose URL is not in the message body or uses HTTP', () => {
    expect(parseLinkPreviewPayload(raw, 'no link here')).toBeNull()
    expect(parseLinkPreviewPayload({ ...raw, url: 'http://signal.org/blog/post' }, body)).toBeNull()
  })

  it('drops remote image URLs and invalid image keys while keeping text metadata', () => {
    const parsed = parseLinkPreviewPayload(
      { ...raw, image: 'https://tracker.example/pixel.png' },
      body
    )
    expect(parsed?.title).toBe('Signal Blog')
    expect(parsed?.image).toBeUndefined()
    expect(
      parseLinkPreviewImage({ url: 'https://cdn.signal.org/a.png', key: 'bad' })
    ).toBeUndefined()
    expect(
      parseLinkPreviewImage({ url: 'http://cdn.signal.org/a.png', key: IMAGE_KEY })
    ).toBeUndefined()
    expect(parseLinkPreviewPayload({ ...raw, title: '   ' }, body)).toBeNull()
  })

  it('accepts fetcher metadata only when it matches the requested URL and uses HTTPS images', () => {
    expect(
      parseFetchedLinkPreview(
        {
          url: 'https://signal.org/blog/post',
          title: 'Signal Blog',
          description: 'A post',
          siteName: 'Signal',
          image: 'https://cdn.signal.org/cover.png'
        },
        'https://signal.org/blog/post'
      )
    ).toEqual({
      preview: {
        url: 'https://signal.org/blog/post',
        title: 'Signal Blog',
        description: 'A post',
        siteName: 'Signal'
      },
      remoteImage: 'https://cdn.signal.org/cover.png'
    })
    expect(
      parseFetchedLinkPreview(
        { url: 'https://signal.org/other', title: 'Other' },
        'https://signal.org/blog/post'
      )
    ).toBeNull()
    expect(
      parseFetchedLinkPreview(
        {
          url: 'https://signal.org/blog/post',
          title: 'Post',
          image: 'http://cdn.signal.org/a.png'
        },
        'https://signal.org/blog/post'
      )?.remoteImage
    ).toBeNull()
  })
})
