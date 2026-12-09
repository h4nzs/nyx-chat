// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A + §44.13 item 3] Aggregate receipt rule.
 *
 * A receipt batch carries no reader identity and any group member can open it
 * with the shared group key. So a batch from another member may only move the
 * messages **I sent** ("at least one recipient delivered/read it"). A message I
 * received keeps `receipt: 'READ'` for one meaning only: I acknowledged it —
 * otherwise a member would inherit another member's read state.
 *
 * The state is monotonic: READ never goes back to DELIVERED.
 */

import { describe, it, expect } from 'vitest';
import { applyReceiptToMessages } from '../message';
import type { Message } from '@nyx/shared';

const message = (id: string, senderId: string, receipt?: Message['receipt']) =>
  ({ id, senderId, conversationId: 'c1', content: 'x', createdAt: '2026-12-09T10:00:00.000Z', receipt }) as unknown as Message;

const options = (messageIds: string[], receipt: Message['receipt'], onlyMine: boolean) => ({
  conversationId: 'c1',
  messageIds,
  receipt: receipt as 'DELIVERED' | 'READ',
  meId: 'me',
  onlyMine,
});

describe('applyReceiptToMessages (aggregate receipts)', () => {
  it('a peer batch moves only the messages I sent', () => {
    const messages = [message('m1', 'me'), message('m2', 'peer')];

    const result = applyReceiptToMessages(messages, options(['m1', 'm2'], 'READ', true));

    expect(result?.changed.map((m) => m.id)).toEqual(['m1']);
    expect(result?.messages.find((m) => m.id === 'm2')?.receipt).toBeUndefined();
  });

  it('a peer batch on received messages alone changes nothing', () => {
    expect(applyReceiptToMessages([message('m2', 'peer')], options(['m2'], 'READ', true))).toBeNull();
  });

  it('my own receipt marks the messages I received', () => {
    const result = applyReceiptToMessages([message('m2', 'peer')], options(['m2'], 'READ', false));

    expect(result?.messages[0]!.receipt).toBe('READ');
  });

  it('never goes backwards: READ then DELIVERED stays READ', () => {
    const messages = [message('m1', 'me', 'READ')];

    expect(applyReceiptToMessages(messages, options(['m1'], 'DELIVERED', true))).toBeNull();
  });
});
