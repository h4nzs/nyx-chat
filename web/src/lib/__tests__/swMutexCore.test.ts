// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import {
  createMutexRegistry,
  acquireLock,
  heartbeatLock,
  releaseLock,
  handleMutexRequest,
  LOCK_STALE_MS,
  type MutexRequest,
} from '../swMutexCore';

const REQ = <T extends MutexRequest['type']>(
  type: T,
  lockName: string,
  holderId: string,
  now: number
): Extract<MutexRequest, { type: T }> => ({ type, lockName, holderId, now }) as Extract<MutexRequest, { type: T }>;

describe('swMutexCore — true cross-tab exclusion', () => {
  it('a second ACQUIRE from another tab is REJECTED while the holder is still fresh', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    const a = acquireLock(reg, REQ('ACQUIRE', 'nyx:auth-refresh', 'tab-A', t0));
    expect(a).toEqual({ granted: true, holder: 'you' });

    const b = acquireLock(reg, REQ('ACQUIRE', 'nyx:auth-refresh', 'tab-B', t0 + 100));
    expect(b).toEqual({ granted: false, holder: 'other' });
  });

  it('re-entrant per tab: the same holder acquiring again is still granted', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    expect(acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0)).granted).toBe(true);
    expect(acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0 + 500)).granted).toBe(true);
  });

  it('heartbeat prevents the lock being swept as stale', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0));
    heartbeatLock(reg, REQ('HEARTBEAT', 'L', 'tab-A', t0 + 3000));

    const b = acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-B', t0 + 6000));
    expect(b.granted).toBe(false);
  });

  it('a crashed holder (no heartbeat > LOCK_STALE_MS) loses the lock', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0));
    const b = acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-B', t0 + LOCK_STALE_MS + 1));
    expect(b).toEqual({ granted: true, holder: 'you' });
  });

  it('RELEASE from another party does NOT release the legitimate holder\'s lock', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0));
    const evil = releaseLock(reg, REQ('RELEASE', 'L', 'tab-evil', t0 + 100));
    expect(evil).toEqual({ granted: false, holder: 'other' });

    expect(acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-B', t0 + 200)).granted).toBe(false);
  });

  it('RELEASE by the legitimate holder frees the lock → the next requester is granted', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-A', t0));
    expect(releaseLock(reg, REQ('RELEASE', 'L', 'tab-A', t0 + 100)).granted).toBe(true);
    expect(acquireLock(reg, REQ('ACQUIRE', 'L', 'tab-B', t0 + 200)).granted).toBe(true);
  });

  it('sweep stale does not affect other fresh locks', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    acquireLock(reg, REQ('ACQUIRE', 'L-fresh', 'tab-A', t0 + 9000));
    acquireLock(reg, REQ('ACQUIRE', 'L-stale', 'tab-A', t0));
    const res = handleMutexRequest(reg, REQ('ACQUIRE', 'L-fresh', 'tab-B', t0 + 10000));
    expect(res.granted).toBe(false);
    expect(handleMutexRequest(reg, REQ('ACQUIRE', 'L-stale', 'tab-B', t0 + 10000)).granted).toBe(true);
  });

  it('handleMutexRequest dispatches all three actions', () => {
    const reg = createMutexRegistry();
    const t0 = 1000;

    expect(handleMutexRequest(reg, REQ('ACQUIRE', 'L', 'tab-A', t0)).granted).toBe(true);
    expect(handleMutexRequest(reg, REQ('HEARTBEAT', 'L', 'tab-A', t0 + 100)).granted).toBe(true);
    expect(handleMutexRequest(reg, REQ('RELEASE', 'L', 'tab-A', t0 + 200)).granted).toBe(true);
  });
});
