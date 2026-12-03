import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { getLinkPreview } = require('link-preview-js');
import dns from 'dns/promises'
import ipaddr from 'ipaddr.js'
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

  // shortcut: pemeriksaan DNS lalu fetch tetap bisa dibalik oleh DNS rebinding
  // (TTL 0, jawaban berbeda untuk fetch). Tutup dengan dispatcher/agent yang
  // mem-pin alamat hasil lookup saat link-preview-js mendukungnya.
  return addresses[0]!.address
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
    // 1. Validate DNS of current URL
    await resolveDns(currentUrl)

    // 2. Fetch with manual redirect using HEAD to be lightweight
    // We catch errors here to handle network failures gracefully during validation
    try {
      const res = await fetch(currentUrl, { method: 'HEAD', redirect: 'manual' })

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
