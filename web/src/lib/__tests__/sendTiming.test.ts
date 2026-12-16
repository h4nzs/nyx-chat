// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAXIMUM_SEND_JITTER_MAX_MS,
  MAXIMUM_SEND_JITTER_MIN_MS,
  MaximumSendGate,
  _resetSendTimingForTests,
  applyMaximumSendDelay,
  isMaximumSendConversation,
  planSendDelay,
} from '../sendTiming';

describe('planSendDelay', () => {
  it('always within [200, 800] ms', () => {
    for (const value of [0, 0.01, 0.5, 0.99, 1]) {
      const delay = planSendDelay(() => value);
      expect(delay).toBeGreaterThanOrEqual(MAXIMUM_SEND_JITTER_MIN_MS);
      expect(delay).toBeLessThanOrEqual(MAXIMUM_SEND_JITTER_MAX_MS);
    }
  });

  it('rng values outside [0,1] are still clamped', () => {
    expect(planSendDelay(() => -1)).toBe(MAXIMUM_SEND_JITTER_MIN_MS);
    expect(planSendDelay(() => 5)).toBe(MAXIMUM_SEND_JITTER_MAX_MS);
  });
});

describe('isMaximumSendConversation', () => {
  it('burners are always Maximum, regular groups only when listed', () => {
    expect(isMaximumSendConversation('burner_abc', [])).toBe(true);
    expect(isMaximumSendConversation('conv-1', ['conv-1'])).toBe(true);
    expect(isMaximumSendConversation('conv-1', ['conv-2'])).toBe(false);
  });
});

describe('MaximumSendGate', () => {
  afterEach(() => {
    vi.useRealTimers();
    _resetSendTimingForTests();
  });

  it('batches messages in one window and releases them in order', async () => {
    vi.useFakeTimers();
    const gate = new MaximumSendGate();
    const order: string[] = [];
    void gate.delay('conv-1', () => 1).then(() => order.push('first'));
    void gate.delay('conv-1', () => 1).then(() => order.push('second'));

    expect(gate.pending('conv-1')).toBe(2);
    expect(order).toEqual([]);

    await vi.advanceTimersByTimeAsync(MAXIMUM_SEND_JITTER_MAX_MS + 1);
    expect(order).toEqual(['first', 'second']);
    expect(gate.pending('conv-1')).toBe(0);
  });

  it('different conversations have their own window', async () => {
    vi.useFakeTimers();
    const gate = new MaximumSendGate();
    const released: string[] = [];
    void gate.delay('conv-a', () => 0).then(() => released.push('a'));
    void gate.delay('conv-b', () => 0).then(() => released.push('b'));

    await vi.advanceTimersByTimeAsync(MAXIMUM_SEND_JITTER_MIN_MS + 1);
    expect(released.sort()).toEqual(['a', 'b']);
  });

  it('flushAll releases waiters immediately (tab close/test)', async () => {
    vi.useFakeTimers();
    const gate = new MaximumSendGate();
    let done = false;
    void gate.delay('conv-1').then(() => { done = true; });
    gate.flushAll();
    await Promise.resolve();
    expect(done).toBe(true);
  });
});

describe('applyMaximumSendDelay', () => {
  afterEach(() => {
    vi.useRealTimers();
    _resetSendTimingForTests();
  });

  it('does not hold silent messages', async () => {
    vi.useFakeTimers();
    let done = false;
    void applyMaximumSendDelay('conv-1', { silent: true, maximumGroups: ['conv-1'] })
      .then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it('does not hold non-Maximum conversations', async () => {
    vi.useFakeTimers();
    let done = false;
    void applyMaximumSendDelay('conv-1', { maximumGroups: [] }).then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it('holds user messages in a Maximum conversation until the window closes', async () => {
    vi.useFakeTimers();
    let done = false;
    void applyMaximumSendDelay('conv-1', { maximumGroups: ['conv-1'] }).then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(MAXIMUM_SEND_JITTER_MAX_MS + 1);
    expect(done).toBe(true);
  });
});
