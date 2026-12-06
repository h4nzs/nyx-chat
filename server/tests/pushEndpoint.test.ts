// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT push SSRF] Endpoint push harus tetap berada di host provider publik.
 * Tanpa pemeriksaan ini `webpush.sendNotification()` menjadi proxy HTTPS yang
 * bisa diarahkan ke host internal atau host milik penyerang.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isAllowedPushEndpoint,
  PUSH_ENDPOINT_MAX_LENGTH,
} from '../src/utils/pushEndpoint.js';

test('menerima endpoint provider push yang dikenal', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc123',
    'https://updates.push.services.mozilla.com/wpush/v2/abc123',
    'https://web.push.apple.com/abc123',
    'https://wns2-sg2p.notify.windows.com/w/?token=abc123',
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), true, endpoint);
  }
});

test('menolak protokol selain HTTPS', () => {
  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc123'), false);
  assert.equal(isAllowedPushEndpoint('file:///etc/passwd'), false);
  assert.equal(isAllowedPushEndpoint('not a url'), false);
});

test('menolak host internal, IP, dan host asing', () => {
  for (const endpoint of [
    'https://127.0.0.1/push',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/push',
    'https://internal.example/push',
    'https://fcm.googleapis.com.evil.example/push',
    'https://evil.example/fcm.googleapis.com',
  ]) {
    assert.equal(isAllowedPushEndpoint(endpoint), false, endpoint);
  }
});

test('menolak userinfo, port non-443, dan endpoint kepanjangan', () => {
  assert.equal(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/push'), false);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/push'), false);
  assert.equal(
    isAllowedPushEndpoint(`https://fcm.googleapis.com/${'a'.repeat(PUSH_ENDPOINT_MAX_LENGTH)}`),
    false,
  );
});

test('normalisasi hostname tidak membuka suffix palsu', () => {
  assert.equal(isAllowedPushEndpoint('https://WNS2-SG2P.NOTIFY.WINDOWS.COM./w/?token=abc'), true);
  assert.equal(isAllowedPushEndpoint('https://notify.windows.com.evil.example/w/'), false);
});
