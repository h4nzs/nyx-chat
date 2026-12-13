// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  createConversationBodySchema,
  missingDeliveryTokens,
} from '../src/utils/conversationSchemas.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

const PEER = '11111111-1111-1111-1111-111111111111';
const DELIVERY_TOKEN = 'A'.repeat(43);
const ADMIN_HASH = 'a'.repeat(64);

const clientBody = {
  userIds: [PEER],
  isGroup: true,
  encryptedMetadata: null,
  deliveryTokens: { [PEER]: DELIVERY_TOKEN },
  adminSecretHash: ADMIN_HASH,
};

test('POST /conversations: adminSecretHash SELAMAT dari parse (regresi strip zod)', () => {
  const parsed = createConversationBodySchema.parse(clientBody) as Record<string, unknown>;
  assert.equal(parsed.adminSecretHash, ADMIN_HASH,
    'adminSecretHash harus sampai ke handler — zod membuang key yang tidak terdaftar di skema');
});

test('POST /conversations: semua key yang dibaca handler terdaftar di skema', () => {
  const parsed = createConversationBodySchema.parse(clientBody) as Record<string, unknown>;
  for (const key of ['userIds', 'isGroup', 'encryptedMetadata', 'deliveryTokens', 'adminSecretHash']) {
    assert.ok(key in parsed, `${key} hilang setelah parse (handler membacanya dari req.body)`);
  }
  assert.equal(parsed.encryptedMetadata, null, 'null (grup tanpa metadata awal) dipertahankan');
});

test('POST /conversations: permintaan tanpa adminSecretHash tetap lolos skema', () => {
  const parsed = createConversationBodySchema.parse({
    userIds: [PEER],
    isGroup: true,
    encryptedMetadata: null,
  }) as Record<string, unknown>;
  assert.equal(parsed.adminSecretHash, undefined);
  assert.equal(parsed.isGroup, true);

  const direct = createConversationBodySchema.parse({ userIds: [PEER] }) as Record<string, unknown>;
  assert.deepEqual(direct.userIds, [PEER]);
});

test('POST /conversations: key asing & payload tidak sah tetap ditolak/dibuang', () => {
  const parsed = createConversationBodySchema.parse({
    ...clientBody,
    adminSecret: ADMIN_HASH,
  }) as Record<string, unknown>;
  assert.ok(!('adminSecret' in parsed), 'key tak dikenal dibuang (skema bukan passthrough)');

  assert.throws(() => createConversationBodySchema.parse({ ...clientBody, userIds: [] }),
    'userIds kosong ditolak');
  assert.throws(() => createConversationBodySchema.parse({
    ...clientBody,
    deliveryTokens: { [PEER]: 'short' },
  }), 'token undangan bukan 43-char base64url ditolak');
  assert.throws(() => createConversationBodySchema.parse({
    ...clientBody,
    deliveryTokens: { [PEER]: 123 },
  }), 'nilai token non-string ditolak');

  // A 1 MB body must not become thousands of upserts or events.
  assert.throws(() => createConversationBodySchema.parse({
    ...clientBody,
    userIds: Array.from({ length: 501 }, (_, i) => `user${i}`),
  }), 'daftar userId melebihi 500 ditolak');
  assert.throws(() => createConversationBodySchema.parse({
    ...clientBody,
    userIds: ['../../etc/passwd'],
  }), 'bentuk userId divalidasi');
});

test('POST /conversations: user tanpa delivery token ditolak sebelum tulis/event', () => {
  const all = ['creator', PEER];
  assert.deepEqual(missingDeliveryTokens(all, { [PEER]: DELIVERY_TOKEN }), ['creator']);
  assert.deepEqual(missingDeliveryTokens(all, { creator: DELIVERY_TOKEN, [PEER]: DELIVERY_TOKEN }), []);
  assert.deepEqual(
    missingDeliveryTokens([PEER, PEER], undefined),
    [PEER],
    'daftar userId didedupe supaya satu user tidak ditulis dua kali',
  );
});

test('POST /conversations: route memakai skema bersama (wiring teruji)', () => {
  const src = read('../src/routes/conversations.ts');
  assert.match(src, /zodValidate\(\{\s*body:\s*createConversationBodySchema\s*\}\)/,
    'route memakai createConversationBodySchema, bukan definisi inline');
  assert.match(src, /req\.body\.adminSecretHash/,
    'handler masih membaca adminSecretHash dari req.body (pasangan skema↔handler)');
  assert.doesNotMatch(src, /const ConversationSchema = z\.object/,
    'skema lokal non-passthrough tidak boleh kembali ke route');
});
