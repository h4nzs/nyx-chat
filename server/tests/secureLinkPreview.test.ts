// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT PASS 16] Batas SSRF link-preview.
 *
 * Guard lama memakai daftar blokir range ipaddr.js yang tidak lengkap:
 * `ipv4Mapped` (`::ffff:127.0.0.1`), `uniqueLocal` (`fc00::/7`), dan
 * `carrierGradeNat` (`100.64.0.0/10`) lolos. Tes ini mengunci allowlist
 * `unicast` supaya kategori baru dari ipaddr.js tidak diam-diam terbuka.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeHtmlEntities,
  fetchImagePinned,
  isPublicAddress,
  parseHtmlPreview,
  proxiedImageContentType,
  resolveDns,
} from '../src/utils/secureLinkPreview.js';

test('isPublicAddress: alamat publik lolos', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('isPublicAddress: alamat internal dan khusus ditolak', () => {
  const blocked = [
    '127.0.0.1',            // loopback
    '10.0.0.1',             // private
    '192.168.1.1',          // private
    '169.254.169.254',      // linkLocal (metadata cloud)
    '100.64.0.1',           // carrierGradeNat (dulu lolos)
    '0.0.0.0',              // unspecified
    '224.0.0.1',            // multicast
    '::1',                  // loopback IPv6
    'fc00::1',              // uniqueLocal (dulu lolos)
    'fd12:3456::1',         // uniqueLocal (dulu lolos)
    'fe80::1',              // linkLocal IPv6
    '::ffff:127.0.0.1',     // ipv4Mapped loopback (dulu lolos)
    '::ffff:10.0.0.1',      // ipv4Mapped private (dulu lolos)
    '2001:db8::1',          // reserved (dokumentasi)
  ];
  for (const address of blocked) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('resolveDns: literal IPv4/IPv6 internal ditolak tanpa query DNS', async () => {
  await assert.rejects(() => resolveDns('http://127.0.0.1/'));
  await assert.rejects(() => resolveDns('http://[::1]/'));
  await assert.rejects(() => resolveDns('http://[::ffff:127.0.0.1]/'));
});

test('resolveDns: literal IPv6 publik diterima (bracket URL dilepas)', async () => {
  assert.equal(await resolveDns('http://[2606:4700:4700::1111]/'), '2606:4700:4700::1111');
});

test('parseHtmlPreview: og tags win, entities decoded, relative image resolved', () => {
  const html = `
    <html><head>
      <title>Fallback &amp; title</title>
      <meta property="og:title" content="Hello &quot;world&quot;">
      <meta name="description" content="Plain description">
      <meta property="og:description" content="OG description">
      <meta property="og:site_name" content="Example">
      <meta property="og:image" content="/img/cover.png">
    </head></html>`;

  const preview = parseHtmlPreview(html, 'https://example.com/post/1');

  assert.equal(preview.title, 'Hello "world"');
  assert.equal(preview.description, 'OG description');
  assert.equal(preview.siteName, 'Example');
  assert.equal(preview.image, 'https://example.com/img/cover.png');
  assert.equal(preview.url, 'https://example.com/post/1');
});

test('parseHtmlPreview: falls back to <title> and rejects non-http images', () => {
  const html = '<html><head><title>  Plain\n title </title>' +
    '<meta property="og:image" content="javascript:alert(1)"></head></html>';

  const preview = parseHtmlPreview(html, 'https://example.com/');

  assert.equal(preview.title, 'Plain title');
  assert.equal(preview.image, null);
  assert.equal(preview.description, '');
  assert.equal(preview.siteName, '');
});

test('parseHtmlPreview: a page without a title yields an empty title for the caller to reject', () => {
  const preview = parseHtmlPreview('<html><body>no metadata</body></html>', 'https://example.com/');

  assert.equal(preview.title, '');
  assert.equal(preview.image, null);
});

test('decodeHtmlEntities: named and numeric entities', () => {
  assert.equal(
    decodeHtmlEntities('a &amp; b &#39;c&#x27; &unknown;'),
    "a & b 'c' &unknown;",
  );
});

test('image proxy accepts raster types only and normalizes the header', () => {
  assert.equal(proxiedImageContentType('image/png'), 'image/png');
  assert.equal(proxiedImageContentType('IMAGE/JPEG; charset=binary'), 'image/jpeg');
  assert.equal(proxiedImageContentType(' image/webp '), 'image/webp');
  assert.equal(proxiedImageContentType('image/avif'), 'image/avif');

  // Script-capable and non-image types must never be echoed back to the client.
  for (const rejected of [
    'image/svg+xml',
    'image/svg',
    'image/svg+xml; charset=utf-8',
    'text/html',
    'application/octet-stream',
    'image/pngx',
    '',
    null,
    undefined,
  ]) {
    assert.equal(proxiedImageContentType(rejected as string | null | undefined), null, String(rejected));
  }
});

test('fetchImagePinned: URL internal ditolak sebelum koneksi dibuka', async () => {
  // Port 1 tidak mungkin melayani gambar; kegagalan harus datang dari guard
  // alamat (bukan dari koneksi), supaya jalur ini tidak pernah menyentuh target.
  await assert.rejects(
    () => fetchImagePinned('http://127.0.0.1:1/secret.png'),
    /SSRF/
  );
});
