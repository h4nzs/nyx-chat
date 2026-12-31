// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import dns from 'dns/promises'
import ipaddr from 'ipaddr.js'
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici'

export interface LinkPreviewData {
  url: string
  title: string
  description: string
  image: string | null
  siteName: string
}

// Only global unicast is reachable; ipaddr.js categories miss ipv4Mapped, uniqueLocal and CGNAT.
export function isPublicAddress(address: string): boolean {
  const parsed = ipaddr.parse(address)
  if (parsed.kind() === 'ipv6') {
    const v6 = parsed as ipaddr.IPv6
    if (v6.isIPv4MappedAddress()) {
      return v6.toIPv4Address().range() === 'unicast'
    }
  }
  return parsed.range() === 'unicast'
}

export async function resolveDns(urlOrHostname: string): Promise<string> {
  let hostname = urlOrHostname
  try {
    hostname = new URL(urlOrHostname).hostname.replace(/^\[|\]$/g, '')
  } catch (_e) {}

  const addresses = await dns.lookup(hostname, { all: true, verbatim: true })
  if (addresses.length === 0) {
    throw new Error('SSRF attempt detected: hostname has no address.')
  }
  for (const { address } of addresses) {
    if (!isPublicAddress(address)) {
      throw new Error('SSRF attempt detected: target resolves to a non-public address.')
    }
  }

  return addresses[0]!.address
}

// The connection is pinned to the validated address: a plain fetch re-resolves and enables rebinding.
async function pinnedFetch(
  url: string,
  init: NonNullable<Parameters<typeof undiciFetch>[1]>
): Promise<{ response: UndiciResponse; close: () => Promise<void> }> {
  const parsed = new URL(url)
  const address = await resolveDns(url)
  const family = ipaddr.parse(address).kind() === 'ipv4' ? 4 : 6
  const expectedHostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()

  const dispatcher = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        if (hostname.toLowerCase() !== expectedHostname) {
          callback(new Error('SSRF: hostname changed after DNS validation'), '', 4)
          return
        }
        if (options.all) {
          callback(null, [{ address, family }])
          return
        }
        callback(null, address, family)
      }
    }
  })

  try {
    const response = await undiciFetch(url, {
      ...init,
      dispatcher,
      redirect: 'manual'
    })
    return { response, close: () => dispatcher.close().catch(() => {}) }
  } catch (error) {
    await dispatcher.close().catch(() => {})
    throw error
  }
}

export interface PinnedImage {
  contentType: string
  body: Buffer
}

// Raster image types only: SVG is a document and would run in the API origin.
export const PROXY_IMAGE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif'
])

export function proxiedImageContentType(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const mediaType = (raw.split(';', 1)[0] ?? '').trim().toLowerCase()
  return PROXY_IMAGE_CONTENT_TYPES.has(mediaType) ? mediaType : null
}

export async function fetchImagePinned(
  url: string,
  maxBytes = 5 * 1024 * 1024
): Promise<PinnedImage> {
  const { response, close } = await pinnedFetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
    headers: { 'User-Agent': 'NYX-Preview-Bot/1.0', Accept: 'image/*' }
  })

  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error('Redirects are not allowed for security reasons (SSRF protection).')
    }
    if (!response.ok) throw new Error(`Target responded with ${response.status}`)

    const contentType = proxiedImageContentType(response.headers.get('content-type'))
    if (!contentType) {
      throw new Error('Target is not a supported image type')
    }

    const body = response.body
    if (!body) throw new Error('Target has no body')

    const chunks: Uint8Array[] = []
    let totalLength = 0
    for await (const chunk of body) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      totalLength += bytes.length
      if (totalLength > maxBytes) throw new Error('Image exceeds size limit')
      chunks.push(bytes)
    }

    return { contentType, body: Buffer.concat(chunks) }
  } finally {
    await response.body?.cancel().catch(() => {})
    await close()
  }
}

export function validatePreviewUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Preview URL is required')
  }
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error('Invalid preview URL')
  }
  if (parsed.protocol !== 'https:') throw new Error('Preview URL must use HTTPS')
  if (parsed.username || parsed.password)
    throw new Error('Preview URL must not contain credentials')
  parsed.hash = ''
  return parsed.toString()
}

export async function validateRedirectChain(initialUrl: string): Promise<string> {
  let currentUrl = validatePreviewUrl(initialUrl)
  let redirectCount = 0
  const maxRedirects = 5

  while (redirectCount < maxRedirects) {
    let res: UndiciResponse | null = null
    let close: (() => Promise<void>) | null = null
    try {
      const pinned = await pinnedFetch(currentUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5000)
      })
      res = pinned.response
      close = pinned.close

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) {
          return currentUrl
        }

        const nextUrl = new URL(location, currentUrl)
        if (nextUrl.protocol !== 'https:') {
          throw new Error('Redirect to non-HTTPS URL blocked.')
        }
        currentUrl = validatePreviewUrl(nextUrl.toString())
        redirectCount++
      } else {
        return currentUrl
      }
    } catch (error) {
      // An SSRF rejection propagates; any other HEAD failure may fall back only after the resolver confirms a public host.
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('SSRF')) throw error
      await resolveDns(currentUrl)
      return currentUrl
    } finally {
      await res?.body?.cancel().catch(() => {})
      await close?.()
    }
  }
  throw new Error('Too many redirects')
}

const HTML_MAX_BYTES = 512 * 1024

const META_TAG = /<meta\b[^>]*>/gi
const TITLE_TAG = /<title\b[^>]*>([\s\S]*?)<\/title>/i
const ATTR = /([a-zA-Z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g
const TAGS = /<[^>]+>/g

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

function codePointOrRaw(code: number, raw: string): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return raw
  return String.fromCodePoint(code)
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (raw: string, name: string) => {
    const lower = name.toLowerCase()
    if (lower.startsWith('#x')) return codePointOrRaw(parseInt(lower.slice(2), 16), raw)
    if (lower.startsWith('#')) return codePointOrRaw(parseInt(lower.slice(1), 10), raw)
    return ENTITIES[lower] ?? raw
  })
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value && value.trim()) return value
  }
  return undefined
}

function metaTags(html: string): Map<string, string> {
  const tags = new Map<string, string>()
  for (const tag of html.match(META_TAG) ?? []) {
    let key: string | undefined
    let content: string | undefined
    for (const match of tag.matchAll(ATTR)) {
      const name = match[1]!.toLowerCase()
      const value = match[2] ?? match[3] ?? match[4] ?? ''
      if (name === 'property' || name === 'name' || name === 'itemprop') {
        key ??= value.trim().toLowerCase()
      } else if (name === 'content') {
        content = value
      }
    }
    if (key && content && !tags.has(key)) tags.set(key, decodeHtmlEntities(content))
  }
  return tags
}

function resolveHttpUrl(raw: string, base: string): string | null {
  try {
    const url = new URL(raw, base)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

export function parseHtmlPreview(html: string, baseUrl: string): LinkPreviewData {
  const meta = metaTags(html)
  const titleTag = TITLE_TAG.exec(html)?.[1]
  const title = firstNonEmpty(
    meta.get('og:title'),
    meta.get('twitter:title'),
    titleTag ? decodeHtmlEntities(titleTag.replace(TAGS, ' ')) : undefined
  )
  const description = firstNonEmpty(
    meta.get('og:description'),
    meta.get('description'),
    meta.get('twitter:description')
  )
  const image = firstNonEmpty(
    meta.get('og:image'),
    meta.get('og:image:url'),
    meta.get('twitter:image')
  )
  const siteName = firstNonEmpty(meta.get('og:site_name'))

  return {
    url: baseUrl,
    title: title ? collapse(title).slice(0, 300) : '',
    description: description ? collapse(description).slice(0, 1000) : '',
    image: image ? resolveHttpUrl(image.trim(), baseUrl) : null,
    siteName: siteName ? collapse(siteName).slice(0, 200) : ''
  }
}

async function readCappedBody(
  body: AsyncIterable<Uint8Array> | null | undefined,
  maxBytes: number
): Promise<Buffer> {
  if (!body) throw new Error('Target has no body')
  const chunks: Uint8Array[] = []
  let totalLength = 0
  for await (const chunk of body) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    totalLength += bytes.length
    if (totalLength > maxBytes) throw new Error('Target body exceeds size limit')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks)
}

export async function getSecureLinkPreview(url: string): Promise<LinkPreviewData> {
  const requestedUrl = validatePreviewUrl(url)
  const safeUrl = await validateRedirectChain(requestedUrl)
  const { response, close } = await pinnedFetch(safeUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
    headers: {
      'User-Agent': 'NYX-Preview-Bot/1.0',
      Accept: 'text/html,application/xhtml+xml'
    }
  })

  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error('Redirects are not allowed for security reasons (SSRF protection).')
    }
    if (!response.ok) throw new Error(`Target responded with ${response.status}`)
    const contentType = response.headers.get('content-type') ?? ''
    if (!/text\/html|application\/xhtml/i.test(contentType)) {
      throw new Error('Target is not an HTML page')
    }

    const html = (await readCappedBody(response.body, HTML_MAX_BYTES)).toString('utf8')
    const preview = parseHtmlPreview(html, safeUrl)
    if (!preview.title) throw new Error('Target page has no title')
    return { ...preview, url: requestedUrl }
  } finally {
    await response.body?.cancel().catch(() => {})
    await close()
  }
}
