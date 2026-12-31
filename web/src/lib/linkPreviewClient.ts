// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { OHTTP_PREVIEW_ALLOWLIST } from '@nyx/shared'
import { api } from '@lib/api'
import { decryptFile, encryptFileViaWorker } from '@utils/crypto'
import { toAbsoluteUrl } from '@utils/url'
import { sanitizeImage } from './imageSanitizer'
import { uploadEncryptedObject } from './r2'
import { fetchEncryptedBlob, maxCiphertextBytesForFileSize } from './encryptedDownload'
import { resolveFileMimeType } from './fileMetadata'
import { releaseOpfsTempBlob } from './opfsStorage'
import { OHTTP_PREVIEW_CONFIG_PIN_KEY, OHTTP_PREVIEW_HYBRID_PIN_KEY } from './ohttpPin'
import { ohttpEnabled, ohttpFetch, type OhttpHttpResult } from './ohttpClient'
import {
  canonicalPreviewUrl,
  LINK_PREVIEW_IMAGE_TYPES,
  LINK_PREVIEW_MAX_IMAGE_BYTES,
  parseFetchedLinkPreview,
  type LinkPreview,
  type LinkPreviewImage
} from './linkPreview'

const IMAGE_PROXY_MAX_BYTES = 5 * 1024 * 1024
const PREVIEW_IMAGE_MAX_DIMENSION = 640
const PREVIEW_IMAGE_MAX_MB = 0.25
const PREVIEW_OHTTP_CONFIG = {
  url: '/api/ohttp/preview/config',
  pinKey: OHTTP_PREVIEW_CONFIG_PIN_KEY,
  hybridPinKey: OHTTP_PREVIEW_HYBRID_PIN_KEY,
  cacheKey: 'preview-egress'
} as const
const PREVIEW_OHTTP_RELAY = '/api/ohttp/preview/relay'
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

interface PreviewTokenResponse {
  token: string
  expiresInSeconds: number
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
}

async function fetchPreviewToken(signal?: AbortSignal): Promise<string> {
  const issued = await api<PreviewTokenResponse>('/api/previews/token', {
    method: 'POST',
    signal,
    timeoutMs: 10_000
  })
  if (!issued?.token || typeof issued.expiresInSeconds !== 'number') {
    throw new Error('PREVIEW_TOKEN_INVALID')
  }
  return issued.token
}

async function previewOhttpPost(
  path: '/api/previews' | '/api/previews/image',
  url: string,
  token: string
): Promise<OhttpHttpResult> {
  if (!ohttpEnabled()) throw new Error('OHTTP_DISABLED')
  return ohttpFetch(path, {
    method: 'POST',
    headers: [
      ['content-type', 'application/json'],
      ['authorization', `Bearer ${token}`]
    ],
    body: textEncoder.encode(JSON.stringify({ url })),
    withToken: false,
    relayUrl: PREVIEW_OHTTP_RELAY,
    allowlist: OHTTP_PREVIEW_ALLOWLIST,
    config: PREVIEW_OHTTP_CONFIG
  })
}

function headerValue(result: OhttpHttpResult, name: string): string | null {
  const wanted = name.toLowerCase()
  for (const [key, value] of result.headers) {
    if (key.toLowerCase() === wanted) return value
  }
  return null
}

async function fetchPreviewImageBytes(
  url: string,
  token: string,
  signal?: AbortSignal
): Promise<Blob> {
  const result = await previewOhttpPost('/api/previews/image', url, token)
  assertNotAborted(signal)
  if (result.status !== 200) throw new Error(`Preview image proxy failed: ${result.status}`)
  const type =
    (headerValue(result, 'content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!LINK_PREVIEW_IMAGE_TYPES.has(type)) throw new Error('Preview image type is not supported')
  if (result.body.length === 0 || result.body.length > IMAGE_PROXY_MAX_BYTES) {
    throw new Error('Preview image is too large')
  }
  return new Blob([new Uint8Array(result.body)], { type })
}

async function uploadPreviewImage(blob: Blob, signal?: AbortSignal): Promise<LinkPreviewImage> {
  const type = blob.type || 'image/jpeg'
  const extension = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'
  const file = new File([blob], `preview.${extension}`, { type })
  const clean = await sanitizeImage(file, {
    maxWidthOrHeight: PREVIEW_IMAGE_MAX_DIMENSION,
    maxSizeMB: PREVIEW_IMAGE_MAX_MB
  })
  if (clean.size === 0 || clean.size > LINK_PREVIEW_MAX_IMAGE_BYTES) {
    throw new Error('Preview image is too large after sanitizing')
  }
  assertNotAborted(signal)
  const { encryptedBlob, key } = await encryptFileViaWorker(clean)
  const uploaded = await uploadEncryptedObject({
    blob: encryptedBlob,
    folder: 'attachments',
    signal
  })
  return {
    url: uploaded.url,
    key,
    type: clean.type || 'image/jpeg',
    size: clean.size
  }
}

export async function fetchLinkPreviewForComposer(
  rawUrl: string,
  signal?: AbortSignal
): Promise<LinkPreview | null> {
  const url = canonicalPreviewUrl(rawUrl)
  if (!url) return null
  const token = await fetchPreviewToken(signal)
  assertNotAborted(signal)

  const metadata = await previewOhttpPost('/api/previews', url, token)
  assertNotAborted(signal)
  if (metadata.status < 200 || metadata.status >= 300) return null
  const raw = JSON.parse(textDecoder.decode(metadata.body)) as unknown
  const fetched = parseFetchedLinkPreview(raw, url)
  if (!fetched) return null

  let image: LinkPreviewImage | undefined
  if (fetched.remoteImage) {
    try {
      const blob = await fetchPreviewImageBytes(fetched.remoteImage, token, signal)
      image = await uploadPreviewImage(blob, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      // The text preview is still useful when the image cannot be fetched or uploaded.
      image = undefined
    }
  }
  return { ...fetched.preview, ...(image ? { image } : {}) }
}

export async function resolveLinkPreviewImageObjectUrl(image: LinkPreviewImage): Promise<string> {
  const absolute = toAbsoluteUrl(image.url)
  if (!absolute) throw new Error('Invalid preview image URL')
  const maxBytes = maxCiphertextBytesForFileSize(
    image.size ?? Math.min(LINK_PREVIEW_MAX_IMAGE_BYTES, 512 * 1024)
  )
  const encryptedBlob = await fetchEncryptedBlob(absolute, { maxBytes })
  try {
    const decrypted = await decryptFile(
      encryptedBlob,
      image.key,
      resolveFileMimeType(image.type ?? 'image/jpeg')
    )
    return URL.createObjectURL(decrypted)
  } finally {
    await releaseOpfsTempBlob(encryptedBlob).catch(() => {})
  }
}
