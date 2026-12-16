// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  CHAFF_BASE_INTERVAL_MS,
  CHAFF_MAX_DATAGRAM_BYTES,
  CHAFF_MAXIMUM_INTERVAL_MS,
  resolveChaffProfile,
} from '../chaff';

describe('resolveChaffProfile', () => {
  it('background tab: chaff stops', () => {
    const profile = resolveChaffProfile({ visible: false });
    expect(profile.enabled).toBe(false);
  });

  it('visible tab: default interval 3 s, datagram ≤ MTU', () => {
    const profile = resolveChaffProfile({ visible: true });
    expect(profile.enabled).toBe(true);
    expect(profile.intervalMs).toBe(CHAFF_BASE_INTERVAL_MS);
    expect(profile.sizeBytes).toBeLessThanOrEqual(CHAFF_MAX_DATAGRAM_BYTES);
  });

  it('Maximum mode: tighter cadence without enlarging the datagram', () => {
    const base = resolveChaffProfile({ visible: true });
    const maximum = resolveChaffProfile({ visible: true, maximum: true });
    expect(maximum.intervalMs).toBe(CHAFF_MAXIMUM_INTERVAL_MS);
    expect(maximum.intervalMs).toBeLessThan(base.intervalMs);
    expect(maximum.sizeBytes).toBe(base.sizeBytes);
    expect(maximum.jitterMs).toBeLessThanOrEqual(base.jitterMs);
  });
});
