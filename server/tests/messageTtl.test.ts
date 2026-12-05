// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT TTL] Batas umur pesan di skema wire (dipakai jalur realtime WT/WSS).
 *
 * Default store-and-forward 14 hari; nilai di luar itu harus ditolak di
 * validasi, bukan tersimpan bertahun-tahun atau berubah menjadi `Invalid Date`
 * di handler.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MESSAGE_TTL_SECONDS, MessageSendPayloadSchema } from '@nyx/shared';

const base = { conversationId: 'conv-1', content: 'ciphertext' };

function inSeconds(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

test('expiresAt dalam 14 hari diterima', () => {
  const parsed = MessageSendPayloadSchema.parse({
    ...base,
    expiresAt: inSeconds(MAX_MESSAGE_TTL_SECONDS - 60),
  });
  assert.ok(parsed.expiresAt);
});

test('expiresAt di luar 14 hari ditolak', () => {
  assert.throws(
    () => MessageSendPayloadSchema.parse({ ...base, expiresAt: inSeconds(MAX_MESSAGE_TTL_SECONDS + 60) }),
    /maximum TTL/,
  );
});

test('expiresAt tidak valid ditolak; tanggal lama tetap sah', () => {
  assert.throws(() => MessageSendPayloadSchema.parse({ ...base, expiresAt: 'not-a-date' }));
  // Nilai sangat lama masih boleh (pesan yang langsung kedaluwarsa) asalkan
  // bentuknya tanggal ISO — yang dilarang adalah TTL panjang & NaN.
  assert.ok(MessageSendPayloadSchema.parse({ ...base, expiresAt: '2000-01-01T00:00:00.000Z' }).expiresAt);
});

test('targetRecipients memakai bentuk id yang valid', () => {
  assert.throws(() => MessageSendPayloadSchema.parse({
    ...base,
    targetRecipients: ['../../etc/passwd'],
  }), 'id berbentuk aneh ditolak');
  assert.deepEqual(
    MessageSendPayloadSchema.parse({ ...base, targetRecipients: ['11111111-1111-4111-8111-111111111111'] }).targetRecipients,
    ['11111111-1111-4111-8111-111111111111'],
  );
});
