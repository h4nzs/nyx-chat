// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

const CHANNEL_NAME = 'nyx-db';

export interface DbBroadcastEvent {
  type: 'messages-changed';
  conversationId: string | null;
}

let channel: BroadcastChannel | null = null;

function channelOrNull(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  channel ??= new BroadcastChannel(CHANNEL_NAME);
  return channel;
}

function post(event: DbBroadcastEvent): void {
  try {
    channelOrNull()?.postMessage(event);
  } catch {
  }
}

export function broadcastMessagesChanged(conversationId: string | null): void {
  post({ type: 'messages-changed', conversationId });
}

function isEvent(value: unknown): value is DbBroadcastEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { type?: unknown; conversationId?: unknown };
  if (candidate.type !== 'messages-changed') return false;
  return candidate.conversationId === null || typeof candidate.conversationId === 'string';
}

export function onDbBroadcast(handler: (event: DbBroadcastEvent) => void): () => void {
  const next = channelOrNull();
  if (!next) return () => {};
  const listener = (message: MessageEvent) => {
    if (isEvent(message.data)) handler(message.data);
  };
  next.addEventListener('message', listener);
  return () => next.removeEventListener('message', listener);
}

export function resetDbBroadcastForTests(): void {
  channel?.close();
  channel = null;
}
