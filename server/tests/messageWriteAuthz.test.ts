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

  const gate = send.indexOf('await authenticateConversationHttpRequest(');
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
  assert.match(send, /checkRestChatRateLimit\(redisClient, `\$\{reader\.tokenHash\}:\$\{reader\.tokenEpoch\}`\)/, 'bucket per tokenHash + epoch');
  assert.match(send, /targetRecipients: z\.array\(.+\.max\(500\)/, 'the schema caps one send');
});

test('[Fix B] block, first-contact push and the fail-closed limiter cover every send path', () => {
  const src = read('../src/routes/messages.ts');
  const sendStart = src.indexOf("router.post('/',");
  const sendEnd = src.indexOf("router.delete('/:id'", sendStart);
  const send = src.slice(sendStart, sendEnd);

  // B1: a 1:1 send is refused, a group send drops blocked recipients. Both
  // directions are covered by the helper, so the route must call it for the
  // 1:1 refusal and for the group delivery list.
  assert.match(send, /conversation\.groupState == null && senderUserId[\s\S]{0,200}blockedPairExists\(/, '1:1 blocked pair must refuse the send');
  assert.match(send, /filterDeliveryRecipients\(/, 'one pass drops blocked and held recipients');
  const deliverable = send.indexOf('const deliverableRecipients');
  const relay = send.indexOf('deliverableRecipients.map(');
  assert.ok(deliverable > 0 && relay > deliverable, 'relay must use the filtered list');

  // B2: the first message from a stranger must not push. Only rows the target
  // proved count, and groups keep pushing to every deliverable recipient.
  assert.match(send, /filterConversationMembers\([\s\S]{0,300}verifiedOnly: true/, 'push is gated on a proven membership row');
  assert.match(send, /pushRecipients\.length === 0\) return/, 'an empty push list must skip the call');

  // B3: Redis down is not unlimited for an unverified account.
  assert.match(send, /rateVerdict === 'unavailable'/, 'the route must see the unavailable verdict');
  assert.match(send, /isVerified: true/, 'verified status decides whether a dead Redis may be tolerated');
  assert.match(send, /CHAT_RATE_LIMIT_UNAVAILABLE/, 'unverified + Redis down answers a retryable error');

  // Conversation creation refuses a blocked pair before spending quota.
  const conversations = read('../src/routes/conversations.ts');
  const blockCheck = conversations.indexOf('blockedPairExists(');
  const quota = conversations.indexOf('let sandboxCount');
  assert.ok(blockCheck > 0 && quota > blockCheck, 'the block check runs before the daily quota');
  // A refused creation gives its units back, so only a passing creation counts.
  assert.match(conversations, /if \(sandboxCount > 3\)[\s\S]{0,160}releaseDailyCounter\(redisClient, sandboxKey\)/, 'SANDBOX_LIMIT returns its unit');
  assert.match(conversations, /pairCount > NEW_CHAT_PAIR_DAILY_LIMIT\)[\s\S]{0,300}releaseDailyCounter\(redisClient, pairKey\)/, 'NEW_CHAT_LIMIT returns the pair unit');
  assert.match(conversations, /newChatPairKey\(/, 'every account is limited per pair');
  assert.match(conversations, /NEW_CHAT_PAIR_DAILY_LIMIT/, 'the pair limit is a named constant');
});

test('[Fix B4] a 1:1 first contact is held until the recipient accepts', () => {
  const src = read('../src/routes/messages.ts');
  const historyStart = src.indexOf("router.get('/:conversationId'");
  const historyEnd = src.indexOf('router.post(\'/\'', historyStart);
  const history = src.slice(historyStart, historyEnd);
  assert.match(history, /messageRequestState\(/, 'history reads the request state');
  assert.match(history, /messageRequest: requestState/, 'history answers the state, not content');
  assert.match(history, /items: \[\]/, 'a held request returns no rows');

  const sendStart = src.indexOf("router.post('/',");
  const sendEnd = src.indexOf("router.delete('/:id'", sendStart);
  const send = src.slice(sendStart, sendEnd);
  assert.match(send, /MESSAGE_REQUEST_REQUIRED/, 'a pending recipient cannot write');
  assert.match(send, /checkPendingRequests: conversation\.groupState == null/, 'a group skips the request lookup');
  assert.match(send, /held: heldForRecipients/, 'the sender learns the send was held');
  // One limiter stays: the token bucket is read once, before the request gate.
  assert.equal((send.match(/checkRestChatRateLimit\(/g) ?? []).length, 1, 'no second chat bucket');

  const conversations = read('../src/routes/conversations.ts');
  assert.match(conversations, /createMessageRequests\(/, 'creation writes the pending rows');
  assert.match(conversations, /message-request\/\$\{decision\}/, 'accept and decline are one route pair');
  assert.match(conversations, /decideMessageRequest\(/, 'accept and decline use one tested helper');
  const requests = read('../src/utils/messageRequests.ts');
  assert.match(requests, /data: \{ verifiedByTarget: true \}/, 'accept raises the push-gate proof');
  const declineBranch = requests.slice(requests.indexOf("input.decision === 'accept'"));
  assert.ok(declineBranch.indexOf('verifiedByTarget: true') < declineBranch.indexOf('return true'), 'only accept proves the row');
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
