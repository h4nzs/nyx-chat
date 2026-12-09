// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A] Shape rules for an encrypted receipt batch.
 *
 * The server never inspects the plaintext, so the only checks it can enforce
 * are the envelope shape and the lifetime. Those are the checks pinned here:
 * base64url, a hard size cap, and a 14-day expiry derived from the bucketed
 * creation time (same retention as messages).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isReceiptCiphertext,
  MAX_RECEIPT_CIPHERTEXT,
  MAX_RECEIPT_IDS,
  RECEIPT_TTL_MS,
  receiptExpiry,
} from '../src/utils/receiptBatches.js';

test('receipt ciphertext: base64url only, inside the size cap', () => {
  assert.equal(isReceiptCiphertext('abcDEF012-_'), true);
  assert.equal(isReceiptCiphertext(''), false, 'empty is not a batch');
  assert.equal(isReceiptCiphertext('has space'), false);
  assert.equal(isReceiptCiphertext('not+base64/url'), false);
  assert.equal(isReceiptCiphertext('A'.repeat(MAX_RECEIPT_CIPHERTEXT)), true);
  assert.equal(isReceiptCiphertext('A'.repeat(MAX_RECEIPT_CIPHERTEXT + 1)), false);
  assert.equal(isReceiptCiphertext(42), false);
  assert.equal(isReceiptCiphertext(null), false);
});

test('receipt expiry: 14 days from the bucketed creation time', () => {
  const createdAt = new Date('2026-12-09T10:00:00.000Z');
  assert.equal(receiptExpiry(createdAt).getTime(), createdAt.getTime() + RECEIPT_TTL_MS);
  assert.equal(RECEIPT_TTL_MS, 14 * 24 * 60 * 60 * 1000);
});

test('receipt batch cap matches the client chunk size (100 IDs)', () => {
  assert.equal(MAX_RECEIPT_IDS, 100);
  // One chunk of 100 UUIDs plus the reader must stay under the envelope cap.
  const json = JSON.stringify({ ids: Array.from({ length: MAX_RECEIPT_IDS }, () => 'x'.repeat(36)) });
  assert.ok(json.length < MAX_RECEIPT_CIPHERTEXT);
});
