import dns from 'dns/promises'
import ipaddr from 'ipaddr.js'
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici'
import { sanitizeForLog } from './logger.js'

/**
 * The preview shape the web client renders (`LinkPreviewCard`). The template
 * metadata is parsed here, from a body fetched over the SAME pinned connection
 * that `resolveDns` validated — no third-party fetcher re-resolves the host.
 */
export interface LinkPreviewData {
  url: string;
  title: string;
  description: string;
  /** Absolute http(s) image URL, or `null` when the page declares none. */
  image: string | null;
  siteName: string;
}

/**
 * Hanya alamat `unicast` global yang boleh dihubungi.
 *
 * [AUDIT PASS 16] Daftar blokir lama (unspecified/broadcast/multicast/
 * linkLocal/loopback/private/reserved) TIDAK memuat semua range ipaddr.js:
 * `ipv4Mapped` (`::ffff:127.0.0.1`), `uniqueLocal` (`fc00::/7`), dan
 * `carrierGradeNat` (`100.64.0.0/10`) lolos, jadi hostname dengan record
 * AAAA `::ffff:127.0.0.1` bisa membuat server memanggil dirinya sendiri.
 * Allowlist satu range lebih aman dan tidak perlu diperbarui saat ipaddr.js
 * menambah kategori baru.
 *
 * Alamat IPv4-mapped dibandingkan sebagai IPv4 aslinya — range `ipv4Mapped`
 * sendiri bukan alamat tujuan yang sebenarnya.
 */
export function isPublicAddress (address: string): boolean {
  const parsed = ipaddr.parse(address)
  if (parsed.kind() === 'ipv6') {
    const v6 = parsed as ipaddr.IPv6
    if (v6.isIPv4MappedAddress()) {
      return v6.toIPv4Address().range() === 'unicast'
    }
  }
  return parsed.range() === 'unicast'
}

// Custom DNS resolver to prevent SSRF
export async function resolveDns (urlOrHostname: string): Promise<string> {
  let hostname = urlOrHostname;
  try {
    // If it's a full URL, extract the hostname. URL.hostname keeps the
    // brackets around IPv6 literals; dns.lookup and ipaddr.parse want the
    // bare address.
    hostname = new URL(urlOrHostname).hostname.replace(/^\[|\]$/g, '');
  } catch (_e) {
    // If new URL() throws, the input is already a bare hostname.
  }

  // Semua alamat diperiksa, bukan hanya yang pertama: hostname dengan campuran
  // A/AAAA publik + privat tidak boleh lolos hanya karena urutan DNS.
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

/**
 * Fetch dengan koneksi yang DIPIN ke alamat hasil `resolveDns`.
 *
 * [AUDIT PASS 16] Memeriksa DNS lalu memanggil `fetch(url)` biasa masih bisa
 * dibalik DNS rebinding (TTL 0: publik saat diperiksa, privat saat koneksi
 * dibuka). `undici` Agent di bawah mengganti `lookup` koneksi dengan alamat
 * yang sudah divalidasi, jadi hostname tidak pernah di-resolve ulang. Ini juga
 * menjaga SNI/Host tetap hostname asli (TLS tetap valid).
 */
async function pinnedFetch (
  url: string,
  init: NonNullable<Parameters<typeof undiciFetch>[1]>,
): Promise<{ response: UndiciResponse; close: () => Promise<void> }> {
  const parsed = new URL(url)
  const address = await resolveDns(url)
  const family = ipaddr.parse(address).kind() === 'ipv4' ? 4 : 6
  const expectedHostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()

  const dispatcher = new Agent({
    connect: {
      lookup (hostname, options, callback) {
        if (hostname.toLowerCase() !== expectedHostname) {
          callback(new Error('SSRF: hostname changed after DNS validation'), '', 4)
          return
        }
        if (options.all) {
          callback(null, [{ address, family }])
          return
        }
        callback(null, address, family)
      },
    },
  })

  try {
    const response = await undiciFetch(url, {
      ...init,
      dispatcher,
      // Redirect tetap ditangani `validateRedirectChain`, bukan oleh fetch.
      redirect: 'manual',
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

/**
 * [AUDIT 2026-12-08] Image types the preview proxy is allowed to relay.
 *
 * The proxy used to accept any `image/*` and echo the target's `Content-Type`
 * back from the API origin. `image/svg+xml` is a script-capable document, so a
 * third-party page could make an authenticated origin serve attacker script
 * (session cookies live on the parent domain in the split-origin deployment).
 * Raster formats cannot execute anything, so the allowlist is raster-only.
 */
export const PROXY_IMAGE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

/**
 * Normalize a remote `Content-Type` and accept it only when it is a raster
 * image type. Returns `null` for anything else (including parameters such as
 * `; charset=…`, which are dropped from the returned value).
 */
export function proxiedImageContentType (raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const mediaType = (raw.split(';', 1)[0] ?? '').trim().toLowerCase()
  return PROXY_IMAGE_CONTENT_TYPES.has(mediaType) ? mediaType : null
}

/**
 * Ambil gambar lewat koneksi ter-pin, dengan batas ukuran dan tanpa redirect.
 * Dipakai rute `/api/previews/image`; `validateRedirectChain` sudah memastikan
 * URL final.
 */
export async function fetchImagePinned (
  url: string,
  maxBytes = 5 * 1024 * 1024,
): Promise<PinnedImage> {
  const { response, close } = await pinnedFetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(5000),
    headers: { 'User-Agent': 'NYX-Preview-Bot/1.0', Accept: 'image/*' },
  })

  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error('Redirects are not allowed for security reasons (SSRF protection).')
    }
    if (!response.ok) throw new Error(`Target responded with ${response.status}`)

    // [AUDIT 2026-12-08] Raster allowlist, not `image/*`: SVG is a document.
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

// Helper to manually follow redirects and validate each step
export async function validateRedirectChain(initialUrl: string): Promise<string> {
  // 1. TAMBAHAN: Validasi Protokol Ketat (Hanya izinkan HTTP/HTTPS)
  const parsedUrl = new URL(initialUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('SSRF attempt blocked: Invalid URL protocol.');
  }

  let currentUrl = parsedUrl.toString()
  let redirectCount = 0
  const maxRedirects = 5

  while (redirectCount < maxRedirects) {
    // 2. HEAD lewat koneksi ter-pin (bukan `fetch` global), jadi hostname
    // tidak di-resolve ulang setelah validasi.
    let res: UndiciResponse | null = null
    let close: (() => Promise<void>) | null = null
    try {
      const pinned = await pinnedFetch(currentUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5000),
      })
      res = pinned.response
      close = pinned.close

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) {
           return currentUrl // Redirect without location, treat as final
        }

        // Resolve relative URLs
        currentUrl = new URL(location, currentUrl).toString()
        redirectCount++
      } else {
        // Not a redirect (200, 404, etc), this is the final URL
        return currentUrl
      }
    } catch (error) {
      // [AUDIT 2026-12-08] A failed HEAD probe is NOT proof that the target is
      // safe. The probe calls `resolveDns` internally, so the error caught here
      // can be "SSRF attempt detected" itself — returning `currentUrl`
      // unvalidated then handed a private target to the preview fetcher. An SSRF
      // rejection propagates; any other failure (405, TLS, timeout) may fall
      // back, but only after the resolver confirms the host is public.
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('SSRF')) throw error
      console.warn(
        'Redirect validation HEAD request failed for:',
        sanitizeForLog(currentUrl),
        '— re-validating with DNS before proceeding.'
      )
      await resolveDns(currentUrl)
      return currentUrl
    } finally {
      await res?.body?.cancel().catch(() => {})
      await close?.()
    }
  }
  throw new Error('Too many redirects')
}

/** Upper bound for the HTML we are willing to parse for metadata. */
const HTML_MAX_BYTES = 512 * 1024;

const META_TAG = /<meta\b[^>]*>/gi;
const TITLE_TAG = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const ATTR = /([a-zA-Z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const TAGS = /<[^>]+>/g;

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function codePointOrRaw (code: number, raw: string): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return raw;
  return String.fromCodePoint(code);
}

export function decodeHtmlEntities (value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (raw: string, name: string) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('#x')) return codePointOrRaw(parseInt(lower.slice(2), 16), raw);
    if (lower.startsWith('#')) return codePointOrRaw(parseInt(lower.slice(1), 10), raw);
    return ENTITIES[lower] ?? raw;
  });
}

function collapse (value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function firstNonEmpty (...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value && value.trim()) return value;
  }
  return undefined;
}

/** Collect `<meta property|name|itemprop="…" content="…">` into one map. */
function metaTags (html: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const tag of html.match(META_TAG) ?? []) {
    let key: string | undefined;
    let content: string | undefined;
    for (const match of tag.matchAll(ATTR)) {
      const name = match[1]!.toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? '';
      if (name === 'property' || name === 'name' || name === 'itemprop') {
        key ??= value.trim().toLowerCase();
      } else if (name === 'content') {
        content = value;
      }
    }
    // First declaration wins: pages often repeat the generic description after og:*.
    if (key && content && !tags.has(key)) tags.set(key, decodeHtmlEntities(content));
  }
  return tags;
}

function resolveHttpUrl (raw: string, base: string): string | null {
  try {
    const url = new URL(raw, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Pure metadata extraction. Kept separate from the fetch so it can be tested
 * without network access.
 */
export function parseHtmlPreview (html: string, baseUrl: string): LinkPreviewData {
  const meta = metaTags(html);
  const titleTag = TITLE_TAG.exec(html)?.[1];
  const title = firstNonEmpty(
    meta.get('og:title'),
    meta.get('twitter:title'),
    titleTag ? decodeHtmlEntities(titleTag.replace(TAGS, ' ')) : undefined,
  );
  const description = firstNonEmpty(
    meta.get('og:description'),
    meta.get('description'),
    meta.get('twitter:description'),
  );
  const image = firstNonEmpty(
    meta.get('og:image'),
    meta.get('og:image:url'),
    meta.get('twitter:image'),
  );
  const siteName = firstNonEmpty(meta.get('og:site_name'));

  return {
    url: baseUrl,
    title: title ? collapse(title).slice(0, 300) : '',
    description: description ? collapse(description).slice(0, 1000) : '',
    image: image ? resolveHttpUrl(image.trim(), baseUrl) : null,
    siteName: siteName ? collapse(siteName).slice(0, 200) : '',
  };
}

/** Read a response body, stopping before a hostile page can exhaust memory. */
async function readCappedBody (
  body: AsyncIterable<Uint8Array> | null | undefined,
  maxBytes: number,
): Promise<Buffer> {
  if (!body) throw new Error('Target has no body');
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for await (const chunk of body) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    totalLength += bytes.length;
    if (totalLength > maxBytes) throw new Error('Target body exceeds size limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * Link preview over a connection pinned to the address `resolveDns` validated.
 *
 * [AUDIT 2026-12-08] The fetch used to be delegated to `link-preview-js`, whose
 * SSRF protection was an option of that library. The body now comes from
 * `pinnedFetch` itself, so the same host check that guards the image proxy also
 * guards the metadata fetch; the HTML is parsed locally.
 */
export async function getSecureLinkPreview (url: string): Promise<LinkPreviewData> {
  try {
    const safeUrl = await validateRedirectChain(url)
    const { response, close } = await pinnedFetch(safeUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
      headers: {
        'User-Agent': 'NYX-Preview-Bot/1.0',
        Accept: 'text/html,application/xhtml+xml',
      },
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
      return preview
    } finally {
      await response.body?.cancel().catch(() => {})
      await close()
    }
  } catch (error) {
    const errString = error instanceof Error ? error.message : String(error);
    console.error('Secure link preview failed for URL:', sanitizeForLog(url), ':', sanitizeForLog(errString));
    throw error
  }
}
