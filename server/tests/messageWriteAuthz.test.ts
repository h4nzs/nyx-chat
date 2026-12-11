// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT message authz] Message write gate.
 *
 * REST and realtime used to check only that the conversation existed. Anyone
 * who knew a conversationId could write, and a kicked group member could still
 * send. This test locks:
 *   1. REST uses a conversation token (no account) and no chat path goes
 *      through the account socket;
 *   2. `targetRecipients` are filtered to server-proven participants;
 *   3. the REST rate-limit bucket is per tokenHash + epoch;
 *   4. `session:request_key` is delivered only to conversation participants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

test('REST POST /messages: token + recipient filter + per-token bucket', () => {
  const src = read('../src/routes/messages.ts');

  const sendStart = src.indexOf("router.post('/',");
  const sendEnd = src.indexOf("router.delete('/:id'", sendStart);
  assert.ok(sendStart > 0 && sendEnd > sendStart);
  const send = src.slice(sendStart, sendEnd);

  const gate = send.indexOf('await requireConversationToken(req)');
  const insert = send.indexOf('prisma.$transaction(');
  assert.ok(gate > 0, 'the conversation token must be verified');
  assert.ok(insert > gate, 'the token must be verified BEFORE inserting the message');
  assert.doesNotMatch(send, /canReadConversation\(/, 'the REST path must not fall back to the account gate');
  assert.doesNotMatch(send, /req\.user\.id/, 'the token path must not use an account id');

  assert.match(src, /filterConversationParticipants\(/, 'client recipients must be filtered');
  assert.match(
    send,
    /conversationScopedTag\(conversationId, targetId\) !== reader\.readerTag/,
    'the sender must not enter the relay/view-once list',
  );
  assert.match(send, /senderTag: reader\.readerTag/, 'view-once uses the same sender tag');
  assert.match(send, /consumeRestChatRateLimit\(redisClient, `\$\{reader\.tokenHash\}:\$\{reader\.tokenEpoch\}`\)/, 'bucket per tokenHash + epoch');
  assert.match(send, /targetRecipients: z\.array\(.+\.max\(500\)/, 'the schema caps one send');
});

test('socket chat send is gone: only the REST token writes messages', () => {
  const handlers = read('../src/network/realtimeHandlers.ts');
  const gateway = read('../src/realtime/gateway.ts');
  const socketContract = read('../../packages/shared/src/socket.ts');

  assert.doesNotMatch(handlers, /handleChatMessage/, 'the account chat handler is deleted');
  assert.doesNotMatch(gateway, /message:send/, 'the WSS gateway does not accept message:send');
  assert.doesNotMatch(socketContract, /['"]message:send['"]/, 'the socket contract does not expose message:send');
});

test('session:request_key is served only to conversation participants', () => {
  const src = read('../src/network/realtimeHandlers.ts');
  const start = src.indexOf("case 'session:request_key'");
  const end = src.indexOf("case 'session:fulfill_response'", start);
  assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);

  assert.match(body, /isConversationParticipant\(participantDb, conversationId, targetId\)/,
    'a client targetId must be a conversation participant');
  assert.match(body, /isConversationParticipant\(participantDb, conversationId, userId\)/,
    'the requester must be a participant too');
});

test('unsend uses the existing route (not /api/uploads/file) and deletes the blob', () => {
  const item = read('../../web/src/components/MessageItem.tsx');
  const store = read('../../web/src/store/message.ts');
  const handlers = read('../src/network/realtimeHandlers.ts');

  assert.doesNotMatch(item, /api\(`\/api\/uploads\/file/, 'a nonexistent endpoint must not be called');
  // The delete protocol lives in ONE place (the store helper), used by single
  // and bulk delete — it used to be two copies that could drift.
  assert.match(store, /api\(`\/api\/messages\/\$\{message\.id\}\$\{query\}`/, 'delete uses DELETE /api/messages/:id');
  assert.match(item, /deleteMessageOnServer\(message, \{ attachmentOnly: true \}\)/, 'single delete uses the same helper');
  assert.match(store, /deleteMessageOnServer\(message\)\.catch/, 'bulk delete uses the same helper');
  assert.match(handlers, /uploadedObject\.findFirst\(/, 'realtime unsend verifies object ownership');
  assert.match(handlers, /message\.deleteMany\(/, 'the row delete is idempotent (REST may run first)');
  // A missing row must not become permission: without a row there is no
  // deleteSecret to check.
  assert.match(handlers, /if \(!msg\) return;/, 'unsend without a message row is rejected');
});
