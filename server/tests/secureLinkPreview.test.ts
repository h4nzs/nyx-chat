// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeHtmlEntities,
  fetchImagePinned,
  isPublicAddress,
  parseHtmlPreview,
  proxiedImageContentType,
  resolveDns,
  validatePreviewUrl
} from '../src/utils/secureLinkPreview.js'

test('isPublicAddress: public addresses pass', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(address), true, address)
  }
})

test('isPublicAddress: internal and special addresses rejected', () => {
  const blocked = [
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '2001:db8::1'
  ]
  for (const address of blocked) {
    assert.equal(isPublicAddress(address), false, address)
  }
})

test('resolveDns: internal IPv4/IPv6 literals rejected without a DNS query', async () => {
  await assert.rejects(() => resolveDns('http://127.0.0.1/'))
  await assert.rejects(() => resolveDns('http://[::1]/'))
  await assert.rejects(() => resolveDns('http://[::ffff:127.0.0.1]/'))
})

test('resolveDns: public IPv6 literals accepted (URL brackets stripped)', async () => {
  assert.equal(await resolveDns('http://[2606:4700:4700::1111]/'), '2606:4700:4700::1111')
})

test('parseHtmlPreview: og tags win, entities decoded, relative image resolved', () => {
  const html = `
    <html><head>
      <title>Fallback &amp; title</title>
      <meta property="og:title" content="Hello &quot;world&quot;">
      <meta name="description" content="Plain description">
      <meta property="og:description" content="OG description">
      <meta property="og:site_name" content="Example">
      <meta property="og:image" content="/img/cover.png">
    </head></html>`

  const preview = parseHtmlPreview(html, 'https://example.com/post/1')

  assert.equal(preview.title, 'Hello "world"')
  assert.equal(preview.description, 'OG description')
  assert.equal(preview.siteName, 'Example')
  assert.equal(preview.image, 'https://example.com/img/cover.png')
  assert.equal(preview.url, 'https://example.com/post/1')
})

test('parseHtmlPreview: falls back to <title> and rejects non-http images', () => {
  const html =
    '<html><head><title>  Plain\n title </title>' +
    '<meta property="og:image" content="javascript:alert(1)"></head></html>'

  const preview = parseHtmlPreview(html, 'https://example.com/')

  assert.equal(preview.title, 'Plain title')
  assert.equal(preview.image, null)
  assert.equal(preview.description, '')
  assert.equal(preview.siteName, '')
})

test('parseHtmlPreview: a page without a title yields an empty title for the caller to reject', () => {
  const preview = parseHtmlPreview('<html><body>no metadata</body></html>', 'https://example.com/')

  assert.equal(preview.title, '')
  assert.equal(preview.image, null)
})

test('decodeHtmlEntities: named and numeric entities', () => {
  assert.equal(decodeHtmlEntities('a &amp; b &#39;c&#x27; &unknown;'), "a & b 'c' &unknown;")
})

test('image proxy accepts raster types only and normalizes the header', () => {
  assert.equal(proxiedImageContentType('image/png'), 'image/png')
  assert.equal(proxiedImageContentType('IMAGE/JPEG; charset=binary'), 'image/jpeg')
  assert.equal(proxiedImageContentType(' image/webp '), 'image/webp')
  assert.equal(proxiedImageContentType('image/avif'), 'image/avif')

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
    undefined
  ]) {
    assert.equal(
      proxiedImageContentType(rejected as string | null | undefined),
      null,
      String(rejected)
    )
  }
})

test('validatePreviewUrl: HTTPS only, no credentials or fragment', () => {
  assert.equal(validatePreviewUrl('https://example.com/a#frag'), 'https://example.com/a')
  for (const rejected of [
    'http://example.com/',
    ['java', 'script:alert(1)'].join(':'),
    'https://user:pass@example.com/',
    'not a url',
    ''
  ]) {
    assert.throws(() => validatePreviewUrl(rejected), /Preview URL|Invalid preview URL/)
  }
})

test('fetchImagePinned: internal URLs rejected before the connection opens', async () => {
  await assert.rejects(() => fetchImagePinned('http://127.0.0.1:1/secret.png'), /SSRF/)
})
