// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/28 — GUARDRAIL PRIVASI AT-REST]
 *
 * Satu suite yang mengunci janji privasi terhadap dump DB (adversary A1) supaya
 * perbaikan Tier 0/1.x tidak bisa regresi diam-diam. Setiap assertion di sini
 * mewakili satu temuan di docs/28-db-dump-threat-model.md:
 *
 *   D1  kunci privat issuer grup TIDAK di DB        (server/api/config)
 *   D2  receipts and membership never persist a raw identity
 *   D3  authSecret & deleteSecret disimpan sebagai hash
 *   D5  tidak ada ipAddress/userAgent per sesi
 *   D6  blind index username ter-pepper
 *   D7  fingerprint perangkat ter-index
 *   D10 endpoint push ter-seal
 *   D11 metadata bebas & PK time-ordered hilang
 *   D9 residual: label device & anchor instalasi ter-seal
 *
 * D14 (Redis tanpa userId asli + presence tanpa broadcast roster global) TIDAK
 * diuji di sini — ia dikunci oleh `tests/redisIdentity.test.ts` &
 * `tests/conversationPresence.test.ts` / `tests/presenceHub.test.ts`
 * (perilaku runtime, bukan bentuk schema).
 *
 * Kalau test ini gagal: BUKAN "test-nya usang" — periksa dulu apakah perubahan
 * itu benar-benar diinginkan, karena artinya janji privasi di docs/28 dibatalkan.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

/** Ambil body satu model Prisma (dari `model X {` sampai `}` penutup). */
function modelBody(schema: string, model: string): string {
  const match = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `model ${model} harus ada di schema.prisma`);
  return match[1]!;
}

test('D2: receipts and membership never persist a raw identity', () => {
  const handlers = read('../src/network/realtimeHandlers.ts');
  const routes = read('../src/routes/messages.ts');
  const schema = read('../prisma/schema.prisma');

  // [docs/44 H] A receipt batch stores only the membership's opaque reader tag;
  // the route takes it from the verified token, not from the body or account.
  assert.match(routes, /readerTag: reader\.readerTag/, 'receipt reader tag comes from the token membership');
  assert.doesNotMatch(routes, /readerTag:\s*body\./, 'client cannot choose the reader tag');
  assert.doesNotMatch(schema, /model MessageStatus/, 'per-message receipt rows are gone');

  // [docs/44 C] View-once recipient/open state lives in Redis, still as opaque
  // per-conversation tags and with no Postgres tables behind it.
  const viewOnce = read('../src/utils/viewOnceState.ts');
  assert.match(viewOnce, /conversationScopedTag\(conversationId, userId\)/, 'view-once tags stay opaque');
  assert.doesNotMatch(schema, /model MessageViewOnce/, 'view-once state is not persisted in Postgres');
  // [PASS-2 REG-1] Bukti peserta diturunkan server, bukan dari klien.
  assert.match(handlers, /isConversationParticipant\(/, 'view-once memakai bukti peserta per percakapan');
  assert.doesNotMatch(handlers, /persistedReaderId\s*=\s*[^;]*:\s*userId\b/, 'tidak ada fallback userId asli');

  // Keanggotaan: routing identity ter-seal, bukan userId.
  const uhc = modelBody(schema, 'UserHiddenConversation');
  assert.match(uhc, /userId\s+String\?/, 'userId tetap nullable (baris token-only)');
  // [BUGFIX 2026-10-09] Kolom ter-seal TIDAK boleh punya relasi/FK ke User:
  // nilainya bukan id asli, jadi setiap `create` PASTI gagal P2003
  // (UserHiddenConversation_userId_fkey) dan baris keanggotaan tidak pernah
  // tercatat — keanggotaan grup hilang tanpa jejak di log aplikasi.
  assert.doesNotMatch(uhc, /@relation\(fields: \[userId\]/, 'userId ter-seal tanpa FK ke User');
  assert.doesNotMatch(
    modelBody(schema, 'User'),
    /^\s*hiddenConversations\s+UserHiddenConversation\[\]/m,
    'relasi balik hiddenConversations juga harus hilang'
  );
  const routing = read('../src/utils/routingIdentity.ts');
  assert.match(routing, /sealAtRest\(userId\)/, 'nilai kolom = seal deterministik');
  // [docs/44 H] One tag namespace: token reads and socket opens must agree.
  assert.match(routing, /function readerTagFor[\s\S]*conversationScopedTag\(/, 'readerTag = conversation-scoped tag');
  assert.doesNotMatch(routing, /randomBytes/, 'readerTag tidak boleh punya namespace acak kedua');
  assert.match(
    read('../scripts/privacy-dump-audit.ts'),
    /readerTag: conversationScopedTag\(convId, uid\)/,
    'dump audit seed must fill the required unique readerTag',
  );
  assert.match(
    routing,
    /userHiddenConversation\.deleteMany/,
    'tanpa FK, pembersihan saat akun dihapus wajib eksplisit (purgeSealedUserRows)'
  );
  for (const file of ['../src/network/realtimeHandlers.ts', '../src/routes/messages.ts', '../src/routes/conversations.ts']) {
    assert.doesNotMatch(read(file), /userHiddenConversation\.upsert\(/, `${file}: penulisan keanggotaan harus lewat upsertMembership`);
  }
});

test('D3: secret otoritas disimpan sebagai hash (token)', () => {
  const conversations = read('../src/routes/conversations.ts');
  // [PQ-only 2026-10-23] Perbandingan token grup pindah ke `groupAccess.ts`
  // setelah endpoint credential dihapus.
  const groupAccess = read('../src/utils/groupAccess.ts');
  const messages = read('../src/routes/messages.ts');

  assert.match(conversations, /authSecret: hashCredentialToken\(authSecret\)/, 'authSecret grup = hash SHA-256');
  assert.match(messages, /deleteSecret: deleteSecret \? hashCredentialToken\(deleteSecret\) : null/, 'deleteSecret pesan = hash SHA-256');
  assert.doesNotMatch(conversations, /safeEqualStrings\(conversation\.authSecret/, 'perbandingan token lewat helper dual-mode timing-safe');
  assert.match(groupAccess, /credentialTokenMatches\(conversation\.groupState\?\.authSecret/, 'authSecret dibandingkan via credentialTokenMatches');
  assert.doesNotMatch(read('../src/routes/messages.ts'), /safeEqualStrings\(message\.deleteSecret/, 'deleteSecret lewat helper dual-mode');
});

test('D5: sesi tidak lagi menyimpan IP atau userAgent', () => {
  const schema = read('../prisma/schema.prisma');
  const refreshToken = modelBody(schema, 'RefreshToken');

  // Regex kolom (baris `nama  Tipe`), bukan sekadar kemunculan kata — komentar
  // dokumentasi di schema boleh menyebut penjelasan penghapusannya.
  assert.doesNotMatch(refreshToken, /^\s*ipAddress\s+\S/m, 'kolom ipAddress dihapus (hash tanpa kunci = enumerable)');
  assert.doesNotMatch(refreshToken, /^\s*userAgent\s+\S/m, 'kolom userAgent dihapus (sidik jari perangkat/browser)');
  assert.doesNotMatch(refreshToken, /crypto_generichash\(32, Buffer\.from\(rawIp\)/, 'tidak ada lagi hash IP tanpa kunci');

  assert.doesNotMatch(read('../src/routes/auth.ts'), /data:\s*\{[^}]*ipAddress/, 'auth.ts: tidak menulis ipAddress ke RefreshToken');
});

test('D6/D7: identifier ber-entropi rendah di-index dengan pepper env', () => {
  const secrets = read('../src/utils/atRestSecrets.ts');
  assert.match(secrets, /NYX_AT_REST_PEPPER/, 'pepper dari env, bukan dari DB');
  assert.doesNotMatch(secrets, /prisma/i, 'helper tidak boleh menyentuh DB (kalau tidak, pepper bocor lewat dump)');

  assert.match(read('../src/routes/auth.ts'), /usernameHash: pepperedIdentifier\(usernameHash\)/, 'blind index username ter-pepper');
  assert.match(read('../src/routes/auth.ts'), /indexDeviceFingerprint\(req\.headers\['x-nyx-fingerprint'\]\)/, 'fingerprint device di-index lewat helper');
  assert.match(read('../src/routes/auth.ts'), /function indexDeviceFingerprint[\s\S]*pepperedIdentifier\(/, 'fingerprint device ter-pepper');

  const envExample = read('../.env.example');
  assert.match(envExample, /NYX_AT_REST_PEPPER=/, 'server/.env.example mendokumentasikan pepper');
});

test('D9/D10 residual: label device, anchor instalasi & endpoint push ter-seal', () => {
  const schema = read('../prisma/schema.prisma');

  // D9 residual: label platform yang di-set klien ("Chrome on macOS").
  const device = modelBody(schema, 'Device');
  assert.doesNotMatch(device, /^\s*name\s+\S/m, 'kolom Device.name plaintext dihapus');
  assert.match(device, /^\s*nameSealed\s+String\?/m, 'Device.name disimpan ter-seal');

  // D9 residual: anchor instalasi persisten dari IndexedDB.
  assert.doesNotMatch(device, /^\s*installationId\s+\S/m, 'installationId mentah dihapus');
  assert.match(device, /^\s*installationTag\s+String\?/m, 'anchor instalasi jadi tag HMAC');
  assert.match(read('../src/utils/atRestSecrets.ts'), /function deviceInstallationTag/, 'tag instalasi terpusat');

  // D10: endpoint FCM/APNs = identifier perangkat + korelasi lintas akun.
  const push = modelBody(schema, 'PushSubscription');
  assert.doesNotMatch(push, /^\s*endpoint\s+\S/m, 'kolom endpoint plaintext dihapus');
  assert.match(push, /^\s*endpointSealed\s+String\s+@unique/m, 'endpoint ter-seal + tetap unik');
  // [docs/43 §43.3.3] Satu format ENC2 + kunci aktif → lookup memakai satu
  // nilai seal deterministik, bukan daftar kandidat era rotasi.
  assert.match(read('../src/routes/auth.ts'), /endpointSealed: await sealAtRest\(endpoint\)/, 'logout menghapus push via nilai ter-seal');
  assert.match(read('../src/network/realtimeHandlers.ts'), /const endpointSealed = await sealAtRest\(endpoint\)/, 'subscribe mencari endpoint dengan nilai ter-seal');
  assert.match(read('../src/network/realtimeHandlers.ts'), /endpointSealed, p256dh: keys\.p256dh/, 'baris baru memakai nilai seal yang sama');
  assert.match(read('../src/utils/sendPushNotification.ts'), /openAtRest\(sub\.endpointSealed\)/, 'endpoint dibuka HANYA saat mengirim push');
});

test('D11 residual: metadata bebas tidak lagi dipersist', () => {
  const schema = read('../prisma/schema.prisma');
  const conversation = modelBody(schema, 'Conversation');

  // `Conversation.metadata` dulu JSON bebas (write-only: tak pernah dibaca
  // server) → apa pun yang dititipkan klien tersimpan apa adanya.
  assert.doesNotMatch(conversation, /^\s*metadata\s+Json/m, 'kolom metadata Json dihapus');

  // D11: tak ada PK ber-default `cuid()` (time-ordered → membocorkan waktu buat).
  assert.doesNotMatch(schema, /@default\(cuid\(\)\)/, 'semua PK ber-default memakai uuid()');
});

