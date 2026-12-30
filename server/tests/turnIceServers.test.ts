// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

test('29 §5.7: the server has no third-party STUN path', () => {
  const keys = read('../src/routes/keys.ts')
  assert.doesNotMatch(keys, /google/i, 'no Google reference (IP leak regression)')
  assert.doesNotMatch(keys, /['"`]stuns?:/i, 'no hardcoded STUN — operator env only')
  assert.match(keys, /ICE_STUN_URLS/, 'operator STUNs declared via env')
  assert.match(keys, /TURN_NOT_CONFIGURED/, 'empty TURN env = visible error')
  assert.match(keys, /TURN_UNAVAILABLE/, 'Cloudflare failure = visible error')
  assert.match(keys, /res\.status\(503\)/, '503 status when TURN is not configured')
  assert.match(keys, /res\.status\(502\)/, '502 status when TURN fails upstream')
  assert.match(keys, /iceServers: data\.iceServers/)
  assert.match(keys, /expiresAt/, 'the client must know when TURN credentials expire')
  assert.match(keys, /TURN_STATIC_AUTH_SECRET/, 'the coturn secret is read from env')
  assert.match(keys, /parseTurnUrls/, 'TURN_URLS is parsed from env')
  assert.match(keys, /mintTurnCredential/, 'coturn credentials issued by the server')
  assert.match(keys, /identityTag\(/, 'the TURN username uses a tag, not userId')
})

test('29 §5.7: the client does not replace failure with third-party STUN', () => {
  const webrtc = read('../../web/src/lib/webrtc.ts')
  assert.doesNotMatch(webrtc, /google/i, 'no Google STUN in the client')
  assert.doesNotMatch(webrtc, /['"`]stuns?:/i, 'no hardcoded STUN in the client')
  assert.match(webrtc, /export const isIceUnavailable/, 'TURN failure status is readable by the UI')
  assert.match(webrtc, /iceUnavailable = true/, 'a failure is flagged, not hidden')
  assert.match(webrtc, /errors:call_no_turn/, 'TURN failure is reported to the user')
})

test('29 §5.7: the call_no_turn i18n key exists in all four languages', () => {
  for (const lang of ['en', 'es', 'id', 'pt-BR']) {
    const p = path.join(here, '..', '..', 'web', 'public', 'locales', lang, 'errors.json')
    assert.ok(existsSync(p), `locale ${lang} ada`)
    assert.match(
      read(`../../web/public/locales/${lang}/errors.json`),
      /"call_no_turn"/,
      `the call_no_turn key must exist in ${lang} (4-language rule)`
    )
  }
})

test('29 §5.7 + 30 `docs/10` §10.6: the env template provides ICE_STUN_URLS and coturn', () => {
  for (const p of ['../.env.example', '../../.env.example']) {
    const content = read(p)
    assert.match(content, /ICE_STUN_URLS/, `${p} must include ICE_STUN_URLS`)
    assert.match(
      content,
      /TURN_STATIC_AUTH_SECRET/,
      `${p} must include TURN_STATIC_AUTH_SECRET (coturn)`
    )
    assert.match(content, /TURN_URLS/, `${p} must include TURN_URLS (coturn)`)
  }
})
