// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Gerbang tulis pesan.
 *
 * Sebelumnya REST maupun realtime hanya memeriksa keberadaan conversation.
 * Siapa pun yang tahu conversationId bisa menulis, dan anggota grup yang sudah
 * di-kick tetap bisa mengirim. Test ini mengunci:
 *   1. REST memakai conversation token (tanpa akun), dan tidak ada jalur chat
 *      lewat socket akun;
 *   2. penyaringan `targetRecipients` ke peserta server;
 *   3. bucket rate-limit REST per tokenHash + epoch;
 *   4. `session:request_key` hanya ke peserta percakapan.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

test('REST POST /messages: token + filter penerima + bucket per token', () => {
  const src = read('../src/routes/messages.ts');

  const sendStart = src.indexOf("router.post('/',");
  const sendEnd = src.indexOf("router.delete('/:id'", sendStart);
  assert.ok(sendStart > 0 && sendEnd > sendStart);
  const send = src.slice(sendStart, sendEnd);

  const gate = send.indexOf('await requireConversationToken(req)');
  const insert = send.indexOf('prisma.$transaction(');
  assert.ok(gate > 0, 'token conversation harus diverifikasi');
  assert.ok(insert > gate, 'token harus diverifikasi SEBELUM insert pesan');
  assert.doesNotMatch(send, /canReadConversation\(/, 'jalur REST tidak boleh kembali ke gate akun');
  assert.doesNotMatch(send, /req\.user\.id/, 'jalur token tidak boleh memakai account id');

  assert.match(src, /filterConversationParticipants\(/, 'penerima dari klien harus disaring');
  assert.match(
    send,
    /conversationScopedTag\(conversationId, targetId\) !== reader\.readerTag/,
    'pengirim tidak boleh masuk daftar relay/view-once',
  );
  assert.match(send, /senderTag: reader\.readerTag/, 'view-once memakai tag pengirim yang sama');
  assert.match(send, /consumeRestChatRateLimit\(redisClient, `\$\{reader\.tokenHash\}:\$\{reader\.tokenEpoch\}`\)/, 'bucket per tokenHash + epoch');
});

test('socket chat send tidak kembali: hanya REST token yang menulis pesan', () => {
  const handlers = read('../src/network/realtimeHandlers.ts');
  const gateway = read('../src/realtime/gateway.ts');
  const socketContract = read('../../packages/shared/src/socket.ts');

  assert.doesNotMatch(handlers, /handleChatMessage/, 'handler chat akun sudah dihapus');
  assert.doesNotMatch(gateway, /message:send/, 'gateway WSS tidak menerima message:send');
  assert.doesNotMatch(socketContract, /['"]message:send['"]/, 'kontrak socket tidak mengekspos message:send');
});

test('session:request_key hanya dilayani untuk peserta percakapan', () => {
  const src = read('../src/network/realtimeHandlers.ts');
  const start = src.indexOf("case 'session:request_key'");
  const end = src.indexOf("case 'session:fulfill_response'", start);
  assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);

  assert.match(body, /isConversationParticipant\(participantDb, conversationId, targetId\)/,
    'targetId dari klien harus peserta percakapan');
  assert.match(body, /isConversationParticipant\(participantDb, conversationId, userId\)/,
    'requester juga harus peserta');
});

test('unsend memakai jalur yang ada (bukan /api/uploads/file) dan menghapus blob', () => {
  const item = read('../../web/src/components/MessageItem.tsx');
  const store = read('../../web/src/store/message.ts');
  const handlers = read('../src/network/realtimeHandlers.ts');

  assert.doesNotMatch(item, /api\(`\/api\/uploads\/file/, 'endpoint yang tidak ada tidak boleh dipanggil');
  // Protokol hapus hidup di SATU tempat (helper store), dipakai hapus tunggal
  // dan hapus massal — dulu dua salinan yang bisa melenceng.
  assert.match(store, /api\(`\/api\/messages\/\$\{message\.id\}\$\{query\}`/, 'hapus memakai DELETE /api/messages/:id');
  assert.match(item, /deleteMessageOnServer\(message, \{ attachmentOnly: true \}\)/, 'hapus tunggal memakai helper yang sama');
  assert.match(store, /deleteMessageOnServer\(message\)\.catch/, 'hapus massal memakai helper yang sama');
  assert.match(handlers, /uploadedObject\.findFirst\(/, 'unsend realtime memverifikasi kepemilikan objek');
  assert.match(handlers, /message\.deleteMany\(/, 'hapus baris idempoten (REST bisa lebih dulu)');
  // Baris yang sudah hilang tidak boleh menjadi izin: tanpa baris tidak ada
  // deleteSecret untuk diperiksa.
  assert.match(handlers, /if \(!msg\) return;/, 'unsend tanpa baris pesan ditolak');
});
