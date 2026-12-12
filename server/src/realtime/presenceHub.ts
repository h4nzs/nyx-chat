// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Anonymous presence/typing hub.
 *
 * The wire identity is `UserHiddenConversation.readerTag` — an opaque,
 * conversation-scoped tag. No userId is written to Redis, published on
 * `nyx:presence:*`, or returned in an event. Presence state is an expiring
 * sorted set per conversation; fan-out for long-poll waiters rides Redis
 * pub/sub so every API replica can serve a poller connected to any other
 * replica.
 */

import type { RedisClientType } from 'redis';
import { redisClient } from '../lib/redis.js';

export const PRESENCE_ONLINE_TTL_MS = 45_000;
export const PRESENCE_POLL_HOLD_MS = 4_000;
export const PRESENCE_EVENT_PAD = '0'.repeat(96);
/** Parallel long polls one membership may keep open. */
export const PRESENCE_MAX_WAITERS_PER_TAG = 2;
/** Hard cap on parked polls for one conversation, across all members. */
export const PRESENCE_MAX_WAITERS_PER_CONVERSATION = 512;
/**
 * [audit] `leave` messages published per touch. After a network blip a whole
 * group can expire at once; one publish per member would hold the poller for
 * hundreds of round trips. The roster already travels with the new `rev`, so
 * the rest of the edges can wait for the next poll.
 */
export const PRESENCE_MAX_LEAVE_PUBLISHES = 25;

const CHANNEL_PREFIX = 'nyx:presence:';
const ONLINE_KEY_PREFIX = 'nyx:presence:online:';
const REV_KEY_PREFIX = 'nyx:presence:rev:';

export interface PresenceEvent {
  type: 'join' | 'leave' | 'typing';
  tag: string;
  isTyping?: boolean;
  pad: string;
}

interface PresenceWaiter {
  tag: string;
  settle: (events: PresenceEvent[]) => void;
  timer: ReturnType<typeof setTimeout>;
}

const waiters = new Map<string, Set<PresenceWaiter>>();

let publisher: RedisClientType | null = null;
let subscriber: RedisClientType | null = null;
let ready: Promise<void> | null = null;

function onlineKey(conversationId: string): string {
  return `${ONLINE_KEY_PREFIX}${conversationId}`;
}

/**
 * Monotonic revision of the online set. Long polls send the revision they
 * already hold; the full roster is only repeated when it changed. A lost
 * pub/sub event or a restart that drops the counter therefore costs one
 * snapshot, never a permanently stale UI.
 */
function revKey(conversationId: string): string {
  return `${REV_KEY_PREFIX}${conversationId}`;
}

export interface PresenceState {
  online: string[];
  rev: number;
}

function channel(conversationId: string): string {
  return `${CHANNEL_PREFIX}${conversationId}`;
}

function deliverLocal(conversationId: string, event: PresenceEvent): void {
  const set = waiters.get(conversationId);
  if (!set) return;
  for (const waiter of Array.from(set)) {
    // The sender already knows it is online/typing; do not echo its own tag.
    if (waiter.tag === event.tag) continue;
    set.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.settle([event]);
  }
  if (set.size === 0) waiters.delete(conversationId);
}

async function ensureHub(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    publisher = redisClient.duplicate();
    subscriber = redisClient.duplicate();
    publisher.on('error', (error) => console.error('[Presence] Redis publisher error:', error));
    subscriber.on('error', (error) => console.error('[Presence] Redis subscriber error:', error));
    await Promise.all([publisher.connect(), subscriber.connect()]);
    await subscriber.pSubscribe(`${CHANNEL_PREFIX}*`, (message, receivedChannel) => {
      try {
        const conversationId = receivedChannel.slice(CHANNEL_PREFIX.length);
        if (!conversationId) return;
        const event = JSON.parse(message) as PresenceEvent;
        if (typeof event?.tag !== 'string' || typeof event?.type !== 'string') return;
        deliverLocal(conversationId, event);
      } catch {
        // A malformed publication is not allowed to kill the subscriber.
      }
    });
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

export async function publishPresenceEvent(
  conversationId: string,
  event: PresenceEvent,
): Promise<void> {
  await ensureHub();
  await publisher!.publish(channel(conversationId), JSON.stringify(event));
}

export interface PresenceRedis {
  zAdd(key: string, member: { score: number; value: string }): Promise<number>;
  zRange(key: string, start: number, stop: number): Promise<string[]>;
  zRangeByScore(key: string, min: string | number, max: string | number): Promise<string[]>;
  zRem(key: string, member: string): Promise<number>;
  zRemRangeByScore(key: string, min: string | number, max: string | number): Promise<number>;
  incr(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  publish(channel: string, message: string): Promise<number>;
}

/**
 * Touch a member's online lease, expire stale leases, and publish the resulting
 * join/leave edges. Exported with injected redis/publish so the transition
 * logic is testable without a real Redis.
 */
export async function touchPresenceWith(
  redis: PresenceRedis,
  conversationId: string,
  tag: string,
  now: number,
): Promise<PresenceState> {
  const key = onlineKey(conversationId);
  let changed = false;

  const stale = await redis.zRangeByScore(key, '-inf', now);
  let gone: string[] = [];
  if (stale.length > 0) {
    // One range removal instead of one ZREM per member: cleanup cost no longer
    // grows with the number of stale members. A concurrent replica may remove
    // the same window first; duplicate `leave` edges are harmless in the store.
    const removed = await redis.zRemRangeByScore(key, '-inf', now);
    if (removed > 0) {
      // A member that refreshed between the read and the removal keeps a future
      // score, so it is still online. Publish `leave` only for the tags that are
      // really gone, or its dot flickers for one poll.
      const stillOnline = new Set(await redis.zRange(key, 0, -1));
      gone = stale.filter((staleTag) => !stillOnline.has(staleTag));
    }
  }
  if (gone.length > 0) {
    changed = true;
    for (const staleTag of gone.slice(0, PRESENCE_MAX_LEAVE_PUBLISHES)) {
      await redis.publish(channel(conversationId), JSON.stringify({
        type: 'leave',
        tag: staleTag,
        pad: PRESENCE_EVENT_PAD,
      } satisfies PresenceEvent));
    }
  }

  const added = await redis.zAdd(key, { score: now + PRESENCE_ONLINE_TTL_MS, value: tag });
  if (added > 0) {
    changed = true;
    await redis.publish(channel(conversationId), JSON.stringify({
      type: 'join',
      tag,
      pad: PRESENCE_EVENT_PAD,
    } satisfies PresenceEvent));
  }

  const online = await redis.zRange(key, 0, -1);
  const rev = changed
    ? await redis.incr(revKey(conversationId))
    : Number(await redis.get(revKey(conversationId)) ?? 0);
  return { online, rev };
}

export async function touchPresence(
  conversationId: string,
  tag: string,
): Promise<PresenceState> {
  await ensureHub();
  return touchPresenceWith(publisher!, conversationId, tag, Date.now());
}

export async function markPresenceOffline(
  conversationId: string,
  tag: string,
): Promise<void> {
  await ensureHub();
  const removed = await publisher!.zRem(onlineKey(conversationId), tag);
  if (removed > 0) {
    await publisher!.incr(revKey(conversationId));
    await publishPresenceEvent(conversationId, {
      type: 'leave',
      tag,
      pad: PRESENCE_EVENT_PAD,
    });
  }
}

/**
 * Wait for one event addressed to this membership. A long poll resolves as soon
 * as an event arrives; otherwise it resolves empty after the hold window.
 * Returns `null` when this membership (or the conversation) already parks the
 * maximum number of polls, so the route can answer 429 instead of buffering
 * unbounded responses.
 */
export async function waitForPresenceEvent(
  conversationId: string,
  tag: string,
  holdMs: number = PRESENCE_POLL_HOLD_MS,
): Promise<PresenceEvent[] | null> {
  await ensureHub();
  return new Promise((resolve) => {
    let set = waiters.get(conversationId);
    if (!set) {
      set = new Set();
      waiters.set(conversationId, set);
    }
    const parked = Array.from(set).filter((waiter) => waiter.tag === tag).length;
    if (parked >= PRESENCE_MAX_WAITERS_PER_TAG || set.size >= PRESENCE_MAX_WAITERS_PER_CONVERSATION) {
      resolve(null);
      return;
    }
    const waiter: PresenceWaiter = {
      tag,
      settle: resolve,
      timer: setTimeout(() => {
        const current = waiters.get(conversationId);
        current?.delete(waiter);
        if (current?.size === 0) waiters.delete(conversationId);
        resolve([]);
      }, holdMs),
    };
    set.add(waiter);
  });
}
