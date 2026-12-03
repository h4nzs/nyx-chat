import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { getLinkPreview } = require('link-preview-js');
import dns from 'dns/promises'
import ipaddr from 'ipaddr.js'
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from 'undici'
import { sanitizeForLog } from './logger.js'

// PERBAIKAN: Gunakan inferensi tipe dari return value fungsi
type LinkPreview = Awaited<ReturnType<typeof getLinkPreview>>;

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
    // If new URL() throws, it means it's already a plain hostname (e.g. from link-preview-js)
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

    const contentType = response.headers.get('content-type')
    if (!contentType || !contentType.startsWith('image/')) {
      throw new Error('Target is not an image')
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
    } catch (_e) {
      // If HEAD fails (e.g. 405 Method Not Allowed), fallback to trying to preview the current URL directly
      // assuming resolveDns passed.
      console.warn('Redirect validation HEAD request failed for:', currentUrl, ', proceeding with caution.')
      return currentUrl
    } finally {
      await res?.body?.cancel().catch(() => {})
      await close?.()
    }
  }
  throw new Error('Too many redirects')
}

/**
 * A secure wrapper around getLinkPreview to prevent SSRF attacks.
 * It includes a timeout and relies on a custom DNS resolver to validate
 * the initial URL and any subsequent redirects against disallowed IP ranges.
 * @param url The URL to get a preview for.
 * @returns A promise that resolves to the link preview.
 */
export async function getSecureLinkPreview (url: string): Promise<LinkPreview> {
  try {
    // 1. Manually validate the redirect chain
    const safeUrl = await validateRedirectChain(url)

    // 2. Get preview of the FINAL safe URL
    // We disable following redirects here because we already found the final one
    const preview = await getLinkPreview(safeUrl, {
      timeout: 5000,
      followRedirects: 'manual',
      handleRedirects: (_baseURL: string, _forwardedURL: string) => {
        return false;
      },
      resolveDNSHost: (u: string) => resolveDns(u) // Double-check the final URL
    })
    return preview as LinkPreview
  } catch (error) {
    const errString = error instanceof Error ? error.message : String(error);
    console.error('Secure link preview failed for URL:', sanitizeForLog(url), ':', sanitizeForLog(errString));
    throw error // Re-throw the error to be handled by the caller
  }
}
