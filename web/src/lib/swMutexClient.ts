// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { LOCK_STALE_MS } from './swMutexCore';

const HEARTBEAT_INTERVAL_MS = LOCK_STALE_MS / 4;

const ACQUIRE_POLL_MS = 30;

const ACQUIRE_TIMEOUT_MS = 10_000;

const TAB_ID: string = crypto.randomUUID();

interface MutexResponse {
  granted: boolean;
  holder: 'you' | 'other' | 'none';
  id: number;
}

type MutexRequestPayload = {
  type: 'ACQUIRE' | 'HEARTBEAT' | 'RELEASE';
  lockName: string;
  holderId: string;
};

export function isSwMutexAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.serviceWorker?.controller
  );
}

interface MutexEnvelope {
  __nyxMutex: true;
  id: number;
  req: MutexRequestPayload;
}

let port: MessagePort | null = null;
let channel: MessageChannel | null = null;
let nextRequestId = 0;
const pending = new Map<number, (v: MutexResponse | null) => void>();

function ensurePort(): MessagePort | null {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker?.controller) {
    return null;
  }
  if (port) return port;
  channel = new MessageChannel();
  channel.port1.onmessage = (event: MessageEvent) => {
    const data = event.data as MutexResponse | undefined;
    if (data && typeof data.id === 'number') {
      const resolve = pending.get(data.id);
      pending.delete(data.id);
      resolve?.(data);
    }
  };
  port = channel.port2;
  return port;
}

function requestMutex(req: MutexRequestPayload): Promise<MutexResponse | null> {
  const p = ensurePort();
  if (!p) return Promise.resolve(null);
  const id = ++nextRequestId;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    try {
      const envelope: MutexEnvelope = { __nyxMutex: true, id, req };
      p.postMessage(envelope);
    } catch {
      pending.delete(id);
      resolve(null);
    }
  });
}

export async function tryAcquireSwMutex(lockName: string): Promise<boolean> {
  const res = await requestMutex({ type: 'ACQUIRE', lockName, holderId: TAB_ID });
  return res?.granted === true;
}

export async function acquireSwMutexWithRetry(
  lockName: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<boolean> {
  if (!isSwMutexAvailable()) return false;
  const deadline = Date.now() + (opts.timeoutMs ?? ACQUIRE_TIMEOUT_MS);
  while (true) {
    if (await tryAcquireSwMutex(lockName)) return true;
    if (Date.now() > deadline) return false;
    if (opts.signal?.aborted) return false;
    await new Promise((r) => setTimeout(r, ACQUIRE_POLL_MS));
    if (opts.signal?.aborted) return false;
  }
}

function sendHeartbeat(lockName: string): Promise<boolean> {
  return requestMutex({ type: 'HEARTBEAT', lockName, holderId: TAB_ID }).then(
    (res) => res?.granted === true
  );
}

export function releaseSwMutex(lockName: string): void {
  stopHeartbeat();
  void requestMutex({ type: 'RELEASE', lockName, holderId: TAB_ID });
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function startHeartbeat(lockName: string): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat(lockName).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

export type SwMutexResult<T> = { ok: true; value: T } | { ok: false };

export async function withSwMutex<T>(
  lockName: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number } = {}
): Promise<SwMutexResult<T>> {
  const ok = await acquireSwMutexWithRetry(lockName, { timeoutMs: opts.timeoutMs });
  if (!ok) return { ok: false };
  startHeartbeat(lockName);
  try {
    return { ok: true, value: await fn() };
  } finally {
    releaseSwMutex(lockName);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    stopHeartbeat();
  });
}
