// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Conversation-scoped presence/typing channel.
 *
 * One channel per conversation, authenticated by that conversation's membership
 * token. It carries no account credential and no userId: the server speaks in
 * opaque `readerTag`s, and the local store maps them to names for the UI. The
 * long poll may be wrapped in OHTTP when `VITE_OHTTP_ENABLED=1`.
 */

import { conversationFetch } from './conversationAuth';
import { usePresenceStore, type PresenceEvent, type PresenceMember } from '@store/presence';

interface SnapshotResponse {
  participants: PresenceMember[];
  online: string[];
}

interface PollResponse {
  events: PresenceEvent[];
  online: string[];
}

interface ChannelEntry {
  refs: number;
  stopped: boolean;
  abort: AbortController;
  loop: Promise<void>;
}

const POLL_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 2_000;
const entries = new Map<string, ChannelEntry>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pathFor(conversationId: string, suffix = ''): string {
  return `/api/presence/${encodeURIComponent(conversationId)}${suffix}`;
}

async function runLoop(conversationId: string, entry: ChannelEntry): Promise<void> {
  while (!entry.stopped) {
    try {
      const snapshot = await conversationFetch<SnapshotResponse>(conversationId, pathFor(conversationId), {
        method: 'GET',
        timeoutMs: POLL_TIMEOUT_MS,
        viaOhttp: true,
        signal: entry.abort.signal,
      });
      if (entry.stopped) return;
      usePresenceStore.getState().applySnapshot(conversationId, snapshot.participants, snapshot.online);
      break;
    } catch {
      if (entry.stopped) return;
      await sleep(RETRY_DELAY_MS);
    }
  }

  while (!entry.stopped) {
    try {
      const result = await conversationFetch<PollResponse>(conversationId, pathFor(conversationId, '/poll'), {
        method: 'POST',
        body: '{}',
        timeoutMs: POLL_TIMEOUT_MS,
        viaOhttp: true,
        signal: entry.abort.signal,
      });
      if (entry.stopped) return;
      if (result.online) usePresenceStore.getState().applyOnline(conversationId, result.online);
      if (Array.isArray(result.events) && result.events.length > 0) {
        usePresenceStore.getState().applyEvents(conversationId, result.events);
      }
    } catch {
      if (entry.stopped) return;
      await sleep(RETRY_DELAY_MS);
    }
  }
}

/**
 * Acquire a channel. Returns a release function; the channel stops and sends an
 * explicit `away` only when the last consumer releases it.
 */
export function subscribeConversationPresence(conversationId: string): () => void {
  if (!conversationId || conversationId.startsWith('burner_')) return () => {};

  let entry = entries.get(conversationId);
  if (!entry) {
    const abort = new AbortController();
    const created: ChannelEntry = {
      refs: 0,
      stopped: false,
      abort,
      loop: Promise.resolve(),
    };
    created.loop = runLoop(conversationId, created);
    entries.set(conversationId, created);
    entry = created;
  }
  entry.refs += 1;

  return () => {
    const current = entries.get(conversationId);
    if (!current) return;
    current.refs -= 1;
    if (current.refs > 0) return;
    entries.delete(conversationId);
    current.stopped = true;
    current.abort.abort();
    usePresenceStore.getState().removeChannel(conversationId);
    void conversationFetch(conversationId, pathFor(conversationId, '/away'), {
      method: 'POST',
      body: '{}',
      timeoutMs: 2_000,
      viaOhttp: true,
    }).catch(() => {});
  };
}

/** Best-effort typing signal; no recipient list and no account identity. */
export function sendConversationTyping(conversationId: string, isTyping: boolean): void {
  if (!entries.has(conversationId)) return;
  void conversationFetch(conversationId, pathFor(conversationId, '/typing'), {
    method: 'POST',
    body: JSON.stringify({ isTyping }),
    timeoutMs: 5_000,
    viaOhttp: true,
  }).catch(() => {});
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const [conversationId, entry] of entries) {
      if (entry.stopped) continue;
      entry.stopped = true;
      entry.abort.abort();
      usePresenceStore.getState().removeChannel(conversationId);
      void conversationFetch(conversationId, pathFor(conversationId, '/away'), {
        method: 'POST',
        body: '{}',
        timeoutMs: 2_000,
        viaOhttp: true,
      }).catch(() => {});
    }
    entries.clear();
  });
}
