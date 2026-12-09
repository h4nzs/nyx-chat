// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [C7] `Message.content` disimpan sebagai bytea. Yang dijaga: ciphertext
 * base64url kembali persis byte-per-byte ke wire, pesan SYSTEM tidak dirusak
 * oleh base64url, dan NULL tetap NULL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeMessageContent, encodeMessageContent } from '../src/utils/messageContent.js';

test('USER: ciphertext base64url round-trip tanpa mengubah string', () => {
  // Panjang kelipatan 3 → tidak ada padding; campur karakter URL-safe.
  const ciphertext = Buffer.from('hello nyx ciphertext').toString('base64url');
  const stored = encodeMessageContent(ciphertext, 'USER');
  assert.ok(stored instanceof Uint8Array);
  assert.equal(decodeMessageContent(stored, 'USER'), ciphertext);
});

test('USER: base64url panjang dengan padding internal tetap round-trip', () => {
  for (const size of [1, 2, 3, 4, 17, 1024, 8192]) {
    const ciphertext = Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString('base64url');
    assert.equal(decodeMessageContent(encodeMessageContent(ciphertext, 'USER'), 'USER'), ciphertext);
  }
});

test('SYSTEM: JSON UTF-8 disimpan dan dibaca kembali sebagai teks', () => {
  const json = JSON.stringify({ type: 'METADATA_UPDATED', encryptedMetadata: 'abc', note: 'ñ 漢字' });
  const stored = encodeMessageContent(json, 'SYSTEM');
  assert.equal(decodeMessageContent(stored, 'SYSTEM'), json);
});

test('NULL tetap NULL dan string dari fake test tidak diubah', () => {
  assert.equal(encodeMessageContent(null), null);
  assert.equal(encodeMessageContent(undefined), null);
  assert.equal(decodeMessageContent(null), null);
  assert.equal(decodeMessageContent('already-a-string', 'USER'), 'already-a-string');
});
