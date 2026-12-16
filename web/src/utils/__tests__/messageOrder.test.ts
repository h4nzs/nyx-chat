// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { compareMessagesByOrder, isPendingMessage } from '../messageOrder';

describe('compareMessagesByOrder (B1)', () => {
  it('pending messages are always at the end (newest), not above the history', () => {
    const oldest = { seq: 1, createdAt: '2026-10-08T10:00:00.000Z' };
    const newest = { seq: 42, createdAt: '2026-10-08T10:00:00.000Z' };
    const pending = { id: 'temp_123', tempId: 123, optimistic: true, createdAt: '2026-10-08T11:00:00.000Z' };

    const sorted = [pending, oldest, newest].sort(compareMessagesByOrder);
    expect(sorted[2]).toBe(pending);
    expect(sorted[0]).toBe(oldest);
    expect(sorted[1]).toBe(newest);
  });

  it('detects pending via optimistic, tempId, or a temp_ id', () => {
    expect(isPendingMessage({ optimistic: true })).toBe(true);
    expect(isPendingMessage({ tempId: 7 })).toBe(true);
    expect(isPendingMessage({ id: 'temp_7' })).toBe(true);
    expect(isPendingMessage({ id: 'uuid-7', seq: 3 })).toBe(false);
  });

  it('legacy rows (seq 0) stay below sequenced messages', () => {
    const legacy = { id: 'legacy-1', createdAt: '2026-10-08T09:00:00.000Z' };
    const seqed = { id: 'uuid-1', seq: 1, createdAt: '2026-10-08T09:00:00.000Z' };
    expect(compareMessagesByOrder(legacy, seqed)).toBeLessThan(0);
  });

  it('coarse createdAt (same bucket) is not the main tiebreaker — seq decides', () => {
    const a = { seq: 1, createdAt: '2026-10-08T10:00:00.000Z' };
    const b = { seq: 2, createdAt: '2026-10-08T10:00:00.000Z' };
    expect(compareMessagesByOrder(a, b)).toBeLessThan(0);
  });

  it('when rank is equal, precise sentAt is used as tie-break', () => {
    const a = { seq: 5, sentAt: 1_000, createdAt: '2026-10-08T10:00:00.000Z' };
    const b = { seq: 5, sentAt: 2_000, createdAt: '2026-10-08T10:00:00.000Z' };
    expect(compareMessagesByOrder(a, b)).toBeLessThan(0);
  });

  it('two pending messages are ordered by sentAt', () => {
    const first = { tempId: 1, optimistic: true, sentAt: 1000 };
    const second = { tempId: 2, optimistic: true, sentAt: 2000 };
    expect(compareMessagesByOrder(first, second)).toBeLessThan(0);
  });
});
