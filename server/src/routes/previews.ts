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
  const { url } = req.body
  if (!url) {
    return res.status(400).json({ error: 'URL is required' })
  }

  try {
    const preview = await getSecureLinkPreview(url)
    if ('title' in preview) {
      res.json(preview)
    } else {
      res.status(404).json({ error: 'Could not generate a preview for this link.' })
    }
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
