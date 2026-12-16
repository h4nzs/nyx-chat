// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, afterEach } from 'vitest';
import { shouldPrefetch } from '../prefetch';

type Connection = { saveData?: boolean; effectiveType?: string };

function setConnection(value: Connection | undefined): void {
  Object.defineProperty(navigator, 'connection', { value, configurable: true });
}

describe('shouldPrefetch', () => {
  afterEach(() => {
    setConnection(undefined);
  });

  it('allows prefetch when connection info is unavailable', () => {
    setConnection(undefined);
    expect(shouldPrefetch()).toBe(true);
  });

  it('skips prefetch when Data Saver is active', () => {
    setConnection({ saveData: true, effectiveType: '4g' });
    expect(shouldPrefetch()).toBe(false);
  });

  it('skips prefetch on 2G/slow-2G', () => {
    setConnection({ effectiveType: '2g' });
    expect(shouldPrefetch()).toBe(false);
    setConnection({ effectiveType: 'slow-2g' });
    expect(shouldPrefetch()).toBe(false);
  });

  it('still prefetches on 3G and above', () => {
    setConnection({ effectiveType: '3g' });
    expect(shouldPrefetch()).toBe(true);
  });
});
