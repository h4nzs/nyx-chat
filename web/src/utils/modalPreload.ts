// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export type LazyLoader = () => Promise<unknown>;

const preloadQueue: LazyLoader[] = [];
let scheduled = false;

const runPreload = async () => {
  for (const load of preloadQueue) {
    try {
      await load();
    } catch {
    }
  }
  preloadQueue.length = 0;
};

const scheduleIdle = (cb: () => void) => {
  const ric = (globalThis as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (typeof ric === 'function') {
    ric(cb, { timeout: 3000 });
  } else {
    setTimeout(cb, 1200);
  }
};

export const preloadOnIdle = (loaders: LazyLoader[]) => {
  preloadQueue.push(...loaders);
  if (scheduled) return;
  scheduled = true;
  scheduleIdle(() => {
    void runPreload();
  });
};
