// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  broadcastMessagesChanged,
  onDbBroadcast,
  resetDbBroadcastForTests,
} from '../dbBroadcast';

class FakeChannel {
  static instances: FakeChannel[] = [];
  readonly name: string;
  posted: unknown[] = [];
  closed = false;
  private listeners = new Set<(message: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    FakeChannel.instances.push(this);
  }

  postMessage(data: unknown): void {
    this.posted.push(data);
  }

  addEventListener(_type: 'message', listener: (message: MessageEvent) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'message', listener: (message: MessageEvent) => void): void {
    this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(data: unknown): void {
    for (const listener of this.listeners) listener({ data } as MessageEvent);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

function installFakeChannel(): void {
  vi.stubGlobal('BroadcastChannel', FakeChannel as unknown as typeof BroadcastChannel);
}

afterEach(() => {
  resetDbBroadcastForTests();
  FakeChannel.instances = [];
  vi.unstubAllGlobals();
});

describe('dbBroadcast', () => {
  it('sends only local ids on the fixed `nyx-db` channel', () => {
    installFakeChannel();
    broadcastMessagesChanged('conv-1');
    broadcastMessagesChanged(null);

    expect(FakeChannel.instances).toHaveLength(1);
    expect(FakeChannel.instances[0]!.name).toBe('nyx-db');
    expect(FakeChannel.instances[0]!.posted).toEqual([
      { type: 'messages-changed', conversationId: 'conv-1' },
      { type: 'messages-changed', conversationId: null },
    ]);
  });

  it('forwards only correctly shaped messages and stops after unsubscribe', () => {
    installFakeChannel();
    const seen: unknown[] = [];
    const stop = onDbBroadcast((event) => seen.push(event));
    const channel = FakeChannel.instances[0]!;

    channel.emit({ type: 'messages-changed', conversationId: 'conv-9' });
    channel.emit({ type: 'messages-changed', conversationId: null });
    channel.emit({ type: 'messages-changed' });
    channel.emit({ type: 'lain', conversationId: 'conv-9' });
    channel.emit('not-an-object');

    expect(seen).toEqual([
      { type: 'messages-changed', conversationId: 'conv-9' },
      { type: 'messages-changed', conversationId: null },
    ]);

    stop();
    expect(channel.listenerCount).toBe(0);
    channel.emit({ type: 'messages-changed', conversationId: 'conv-9' });
    expect(seen).toHaveLength(2);
  });

  it('without BroadcastChannel: does not throw and no subscriber is registered', () => {
    vi.stubGlobal('BroadcastChannel', undefined);

    expect(() => broadcastMessagesChanged('conv-1')).not.toThrow();
    const stop = onDbBroadcast(() => {});
    expect(() => stop()).not.toThrow();
  });
});
