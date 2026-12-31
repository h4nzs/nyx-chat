// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { isPlainObject } from '@utils/typeGuards'
import { isSafeAttachmentUrl } from './fileMetadata'

export interface LinkPreviewImage {
  url: string
  key: string
  type?: string
  size?: number
}

export interface LinkPreview {
  url: string
  title: string
  description: string
  siteName: string
  image?: LinkPreviewImage
}

const MAX_URL_LENGTH = 4096
const MAX_IMAGE_BYTES = 1024 * 1024
const PREVIEW_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const FILE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/

const EXCLUDED_DOMAINS = [
  'debuglogs.org',
  'example',
  'example.com',
  'example.net',
  'example.org',
  'invalid',
  'localhost',
  'onion',
  'test'
]

const URL_PATTERN = /https:\/\/[^\s<>"'`]+/gi
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/
const BOID_CHARS = /[\u202a-\u202e\u2066-\u2069]/

function isExcludedHostname(hostname: string): boolean {
  return EXCLUDED_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
}

export function canonicalPreviewUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || BOID_CHARS.test(trimmed)) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (!url.hostname || url.hostname.length > 2048 || url.hostname.includes('%')) return null
    if (url.hostname.split('.').some((label) => !label)) return null
    if (url.hostname.split('.').length < 2) return null
    const hostname = url.hostname.toLowerCase()
    if (isExcludedHostname(hostname)) return null
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

export function isPreviewableUrl(raw: unknown): raw is string {
  return canonicalPreviewUrl(raw) !== null
}

export function extractPreviewUrls(text: string): string[] {
  if (!text) return []
  const urls: string[] = []
  for (const match of text.match(URL_PATTERN) ?? []) {
    const canonical = canonicalPreviewUrl(match.replace(TRAILING_PUNCTUATION, ''))
    if (canonical && !urls.includes(canonical)) urls.push(canonical)
  }
  return urls
}

export function findPreviewUrl(text: string): string | null {
  return extractPreviewUrls(text)[0] ?? null
}

function cleanText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

function validImageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !isSafeAttachmentUrl(raw)) return false
  return raw.startsWith('/') || raw.startsWith('https://')
}

export function parseLinkPreviewImage(raw: unknown): LinkPreviewImage | undefined {
  if (!isPlainObject(raw)) return undefined
  if (!validImageUrl(raw.url)) return undefined
  if (typeof raw.key !== 'string' || !FILE_KEY_PATTERN.test(raw.key)) return undefined
  const type =
    typeof raw.type === 'string' && PREVIEW_IMAGE_TYPES.has(raw.type) ? raw.type : 'image/jpeg'
  const size =
    typeof raw.size === 'number' &&
    Number.isSafeInteger(raw.size) &&
    raw.size > 0 &&
    raw.size <= MAX_IMAGE_BYTES
      ? raw.size
      : undefined
  return {
    url: raw.url,
    key: raw.key,
    type,
    ...(size !== undefined ? { size } : {})
  }
}

export function parseLinkPreviewPayload(raw: unknown, body: string): LinkPreview | null {
  if (!isPlainObject(raw)) return null
  const url = canonicalPreviewUrl(raw.url)
  if (!url) return null
  if (!extractPreviewUrls(body).includes(url)) return null
  const title = cleanText(raw.title, 300)
  if (!title) return null
  const image = parseLinkPreviewImage(raw.image)
  return {
    url,
    title,
    description: cleanText(raw.description, 1000),
    siteName: cleanText(raw.siteName, 200),
    ...(image ? { image } : {})
  }
}

export interface FetchedLinkPreview {
  preview: LinkPreview
  remoteImage: string | null
}

export function parseFetchedLinkPreview(
  raw: unknown,
  requestedUrl: string
): FetchedLinkPreview | null {
  const requested = canonicalPreviewUrl(requestedUrl)
  if (!requested || !isPlainObject(raw)) return null
  const url = canonicalPreviewUrl(raw.url)
  if (!url || url !== requested) return null
  const title = cleanText(raw.title, 300)
  if (!title) return null
  const remoteImage = canonicalPreviewUrl(raw.image)
  return {
    preview: {
      url,
      title,
      description: cleanText(raw.description, 1000),
      siteName: cleanText(raw.siteName, 200)
    },
    remoteImage
  }
}

export const LINK_PREVIEW_IMAGE_TYPES = PREVIEW_IMAGE_TYPES
export const LINK_PREVIEW_MAX_IMAGE_BYTES = MAX_IMAGE_BYTES
