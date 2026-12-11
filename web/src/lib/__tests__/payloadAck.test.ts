// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 M] The client must never claim persistence it does not have: no ack
 * before the history sync is complete, one request per burst carrying the
 * highest seq, and no advance when the request fails.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  conversationFetch: vi.fn(),
}));

vi.mock('@lib/conversationAuth', () => ({
  conversationFetch: mocks.conversationFetch,
}));

import {
  flushPayloadAcks,
  markPayloadHistoryComplete,
  markPayloadHistoryIncomplete,
  notePayloadAcked,
  resetPayloadAckState,
} from '../payloadAck';

describe('payload ack', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.conversationFetch.mockReset();
    mocks.conversationFetch.mockResolvedValue({ ackedSeq: 0, floor: null, deleted: 0 });
    resetPayloadAckState();
  });

  afterEach(() => {
    resetPayloadAckState();
    vi.useRealTimers();
  });

  it('holds the ack until the history sync is complete', async () => {
    notePayloadAcked('c1', 42);
    await flushPayloadAcks();
    expect(mocks.conversationFetch).not.toHaveBeenCalled();
  });

  it('sends one request with the highest seq of a burst', async () => {
    markPayloadHistoryComplete('c1');
    notePayloadAcked('c1', 10);
    notePayloadAcked('c1', 12);
    notePayloadAcked('c1', 11);

    await vi.advanceTimersByTimeAsync(2_000);

    expect(mocks.conversationFetch).toHaveBeenCalledTimes(1);
    const [conversationId, path, options] = mocks.conversationFetch.mock.calls[0]!;
    expect(conversationId).toBe('c1');
    expect(path).toBe('/api/messages/c1/ack');
    expect(JSON.parse(String((options as { body: string }).body))).toEqual({ ackedSeq: 12 });
  });

  it('never sends a lower seq than one already acknowledged', async () => {
    markPayloadHistoryComplete('c1');
    notePayloadAcked('c1', 12);
    await flushPayloadAcks();

    notePayloadAcked('c1', 5);
    await flushPayloadAcks();

    expect(mocks.conversationFetch).toHaveBeenCalledTimes(1);
  });

  it('holds every later ack when a message failed to decrypt', async () => {
    markPayloadHistoryComplete('c1');
    markPayloadHistoryIncomplete('c1');
    notePayloadAcked('c1', 12);
    await flushPayloadAcks();

    expect(mocks.conversationFetch).not.toHaveBeenCalled();
  });

  it('does not advance after a failed ack', async () => {
    markPayloadHistoryComplete('c1');
    mocks.conversationFetch.mockRejectedValueOnce(new Error('offline'));
    notePayloadAcked('c1', 12);
    await flushPayloadAcks();

    // The failed 12 was dropped, not recorded, so an older value is still
    // allowed to go out; nothing is erased on the server for the failure.
    notePayloadAcked('c1', 5);
    await flushPayloadAcks();

    expect(mocks.conversationFetch).toHaveBeenCalledTimes(2);
    const options = mocks.conversationFetch.mock.calls[1]![2] as { body: string };
    expect(JSON.parse(options.body)).toEqual({ ackedSeq: 5 });
  });
});
