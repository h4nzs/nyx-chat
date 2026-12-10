// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A] `sendDeliveryReceipts` — encrypted batch contract.
 *
 * Pinned here:
 *   1. one batch per (sender, session) so every batch opens with one key;
 *   2. messages without an id or a real sender target are skipped;
 *   3. a batch never exceeds `RECEIPT_CHUNK_SIZE` message IDs;
 *   4. duplicate IDs are counted once;
 *   5. nothing eligible → no seal, no POST;
 *   6. a 1:1 batch without a session id still seals (conversation session key);
 *   7. the payload carries no reader identity (docs/44 §44.13 item 3);
 *   8. my own READ is applied locally, my own DELIVERED is not;
 *   9. the offline sync cursor moves past the last fetched batch.
 *
 * Encryption and HTTP are injected in most cases. The keychain, the worker and
 * the message store are mocked so the real `sealBatch` path can be checked too.
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import {
  RECEIPT_CHUNK_SIZE,
  flushReadQueue,
  queueReadReceipt,
  sendDeliveryReceipts,
  syncReceipts,
  type ReceiptBatchPayload,
} from '../deliveryReceipts';

const mocks = vi.hoisted(() => ({
  applyReceivedReceipts: vi.fn(),
  markMessagesReadByMe: vi.fn(),
  conversationFetch: vi.fn(async (_id: string, _url: string): Promise<unknown> => ({ batches: [], nextCursor: null })),
  getSessionKey: vi.fn(async (): Promise<Uint8Array | null> => null),
  listSessionKeys: vi.fn(async () => [{ sessionId: 's1', key: new Uint8Array([1, 2, 3]) }]),
  getGroupKey: vi.fn(async (): Promise<Uint8Array | null> => null),
  seal: vi.fn(async () => 'sealed-real'),
}));

vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({
      applyReceivedReceipts: mocks.applyReceivedReceipts,
      markMessagesReadByMe: mocks.markMessagesReadByMe,
    }),
  },
}));
vi.mock('@lib/api', () => ({}));
vi.mock('@lib/conversationAuth', () => ({ conversationFetch: mocks.conversationFetch }));
vi.mock('@lib/keychainDb', () => ({
  getSessionKey: mocks.getSessionKey,
  listSessionKeys: mocks.listSessionKeys,
  getGroupKey: mocks.getGroupKey,
}));
vi.mock('@lib/crypto-worker-proxy', () => ({
  workerXChaChaSeal: mocks.seal,
  workerXChaChaOpen: vi.fn(async () => ''),
}));

const msg = (id: string, senderId: string | null | undefined, sessionId: string | null = 's1') => ({
  id,
  senderId,
  sessionId,
});

const senderOf = (message: { senderId?: string | null }) => message.senderId ?? null;

function makeTransport() {
  const sealed: Array<{ sessionId: string | null; payload: ReceiptBatchPayload }> = [];
  const posted: Array<{ ciphertext: string; target: string }> = [];
  let counter = 0;
  const seal = vi.fn(async (
    _conversationId: string,
    _isGroup: boolean,
    sessionId: string | null | undefined,
    payload: ReceiptBatchPayload,
  ) => {
    counter += 1;
    sealed.push({ sessionId: sessionId ?? null, payload });
    return `sealed-${counter}`;
  });
  const post = vi.fn(async (_conversationId: string, ciphertext: string, target: string) => {
    posted.push({ ciphertext, target });
  });
  return { seal, post, sealed, posted };
}

describe('sendDeliveryReceipts (encrypted batch, docs/44 A)', () => {
  beforeEach(() => {
    mocks.applyReceivedReceipts.mockClear();
    mocks.markMessagesReadByMe.mockClear();
    mocks.seal.mockClear();
  });

  it('seals one batch per sender and posts it to that sender', async () => {
    const { seal, post, sealed, posted } = makeTransport();
    const sent = await sendDeliveryReceipts(
      'c1', false,
      [msg('m1', 'u1'), msg('m2', 'u1')],
      'DELIVERED',
      senderOf,
      seal, post,
    );

    expect(sent).toBe(1);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.payload).toMatchObject({ status: 'DELIVERED', ids: ['m1', 'm2'] });
    // §44.13 item 3: aggregate only — no reader identity inside the batch.
    expect(sealed[0]!.payload).not.toHaveProperty('reader');
    expect(posted).toEqual([{ ciphertext: 'sealed-1', target: 'u1' }]);
  });

  it('skips messages without id or sender target and never seals an empty batch', async () => {
    const { seal, post } = makeTransport();
    const sent = await sendDeliveryReceipts(
      'c1', false,
      [msg('', 'u1'), msg('m1', null), msg('m2', undefined)],
      'READ',
      senderOf,
      seal, post,
    );

    expect(sent).toBe(0);
    expect(seal).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('deduplicates repeated message IDs inside one batch', async () => {
    const { seal, post, sealed } = makeTransport();
    await sendDeliveryReceipts(
      'c1', false,
      [msg('m1', 'u1'), msg('m1', 'u1')],
      'READ',
      senderOf,
      seal, post,
    );

    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.payload.ids).toEqual(['m1']);
  });

  it('chunks above the server limit', async () => {
    const { seal, post, sealed } = makeTransport();
    const total = RECEIPT_CHUNK_SIZE + 5;
    const messages = Array.from({ length: total }, (_, i) => msg(`m${i}`, 'u1'));

    const sent = await sendDeliveryReceipts('c1', false, messages, 'DELIVERED', senderOf, seal, post);

    expect(sent).toBe(2);
    expect(sealed[0]!.payload.ids).toHaveLength(RECEIPT_CHUNK_SIZE);
    expect(sealed[1]!.payload.ids).toHaveLength(5);
  });

  it('splits 1:1 batches by session so each has one decryption key', async () => {
    const { seal, post, sealed, posted } = makeTransport();
    const sent = await sendDeliveryReceipts(
      'c1', false,
      [msg('m1', 'u1', 's1'), msg('m2', 'u1', 's2')],
      'DELIVERED',
      senderOf,
      seal, post,
    );

    expect(sent).toBe(2);
    expect(sealed.map((entry) => entry.sessionId)).toEqual(['s1', 's2']);
    expect(posted.map((entry) => entry.target)).toEqual(['u1', 'u1']);
  });

  it('seals a 1:1 batch without a session id with a conversation session key', async () => {
    const posted: string[] = [];
    const post = vi.fn(async (_conversationId: string, ciphertext: string) => {
      posted.push(ciphertext);
    });

    const sent = await sendDeliveryReceipts(
      'c1', false,
      [msg('m1', 'u1', null)],
      'READ',
      senderOf,
      undefined, post,
    );

    // Stored 1:1 messages carry no session id (`sessionId: undefined` on send).
    expect(sent).toBe(1);
    expect(posted).toEqual(['sealed-real']);
    expect(mocks.seal).toHaveBeenCalledTimes(1);
  });

  it('posts no batch when the conversation has no usable key', async () => {
    mocks.listSessionKeys.mockResolvedValueOnce([]);
    const post = vi.fn(async () => {});

    const sent = await sendDeliveryReceipts(
      'c1', false,
      [msg('m1', 'u1', null)],
      'READ',
      senderOf,
      undefined, post,
    );

    expect(sent).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the group key path (no session) for group batches', async () => {
    const { seal, post, sealed } = makeTransport();
    const sent = await sendDeliveryReceipts(
      'g1', true,
      [msg('m1', 'pseudo-1', 's1'), msg('m2', 'pseudo-1', 's2')],
      'DELIVERED',
      (message) => (message.senderId === 'pseudo-1' ? 'u1' : null),
      seal, post,
    );

    expect(sent).toBe(1);
    expect(sealed[0]!.sessionId).toBeNull();
    expect(sealed[0]!.payload.ids).toEqual(['m1', 'm2']);
  });

  it('records my own READ locally but not my own DELIVERED', async () => {
    const { seal, post } = makeTransport();

    await sendDeliveryReceipts('c1', false, [msg('m1', 'u1')], 'DELIVERED', senderOf, seal, post);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(mocks.markMessagesReadByMe).not.toHaveBeenCalled();

    await sendDeliveryReceipts('c1', false, [msg('m2', 'u1')], 'READ', senderOf, seal, post);
    await vi.waitFor(() => expect(mocks.markMessagesReadByMe).toHaveBeenCalledWith('c1', ['m2']));
  });

  it('posts one READ batch for bubbles that become visible together', async () => {
    mocks.conversationFetch.mockClear();

    queueReadReceipt('c1', msg('m1', 'u1'), 'u1', false);
    queueReadReceipt('c1', msg('m2', 'u1'), 'u1', false);
    queueReadReceipt('c1', msg('m3', 'u1'), 'u1', false);
    // Nothing is posted before the flush: one request per bubble would spend the
    // shared REST budget on receipts.
    expect(mocks.conversationFetch).not.toHaveBeenCalled();

    await flushReadQueue();

    const urls = mocks.conversationFetch.mock.calls.map((call) => String(call[1]));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/api/messages/c1/receipts');
  });

  it('advances the sync cursor past the last fetched batch', async () => {
    mocks.conversationFetch.mockResolvedValue({
      batches: [{ seq: '7', ciphertext: 'ct' }],
      nextCursor: null,
    });
    // Count only the calls of this test: the mock is shared by the whole file.
    mocks.conversationFetch.mockClear();

    await syncReceipts('cursor-conv', false);
    await syncReceipts('cursor-conv', false);

    const urls = mocks.conversationFetch.mock.calls.map((call) => String(call[1]));
    expect(urls[0]).not.toContain('after=');
    // The final page is short, so a cursor taken only from `nextCursor` would
    // leave it unread and re-decrypt it on every conversation open.
    expect(urls[1]).toContain('after=7');
  });
});
