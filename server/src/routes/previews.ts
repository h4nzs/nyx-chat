import { Router } from 'express'
import { fetchImagePinned, getSecureLinkPreview, validateRedirectChain } from '../utils/secureLinkPreview.js'
import { requireAuth } from '../middleware/auth.js'

const router: Router = Router()

// [docs/43 §43.16.2 T1] Log hanya hostname — URL penuh (path/query) bisa
// memuat token pencarian atau isi yang belum tentu dikirim.
function safeHost(raw: unknown): string {
  try {
    return new URL(String(raw)).hostname
  } catch {
    return 'invalid-url'
  }
}

router.post('/', requireAuth, async (req, res, _next) => {
  // [AUDIT 2026-12-08] Express 5 keeps `req.body` undefined without a JSON
  // body; destructuring threw and answered 500 instead of 400.
  const { url } = req.body ?? {}
  if (!url) {
    return res.status(400).json({ error: 'URL is required' })
  }

  try {
    // `getSecureLinkPreview` throws when the page has no usable title, so a
    // preview is either complete or an error — no partially filled body.
    res.json(await getSecureLinkPreview(url))
  } catch (_error) {
    console.warn('[Link Preview] Failed to fetch metadata for host:', safeHost(url));
    res.status(400).json({ error: 'Failed to extract link preview. Target site is protected or unreachable.' });
  }
})

// [docs/43 §43.16.2 T1] URL target dikirim di body, bukan query string: query
// tercatat di access log nginx/Cloudflare dan di cache bersama. Respons juga
// `private, no-store` supaya gambar tidak disimpan di cache perantara.
router.post('/image', requireAuth, async (req, res, _next) => {
  const targetUrl = String(req.body?.url ?? '');
  if (!targetUrl) return res.status(400).json({ error: 'URL is required' });

  try {
    const safeUrl = await validateRedirectChain(targetUrl);

    // [AUDIT PASS 16] Fetch dengan koneksi ter-pin ke alamat hasil validasi
    // (bukan `fetch` global yang me-resolve DNS lagi). Batas 5 MB, timeout 5 s,
    // dan penolakan redirect ditangani helper.
    const image = await fetchImagePinned(safeUrl);

    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(image.body);

  } catch (_error) {
     console.error('[Link Preview] Image proxy failed for host:', safeHost(targetUrl));
     res.status(400).json({ error: 'Could not proxy image' });
  }
});

export default router
