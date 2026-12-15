// Copyright (c) 2026 [han]. All rights reserved.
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

  it('mengizinkan prefetch saat info koneksi tidak tersedia', () => {
    setConnection(undefined);
    expect(shouldPrefetch()).toBe(true);
  });

  it('melewati prefetch saat Data Saver aktif', () => {
    setConnection({ saveData: true, effectiveType: '4g' });
    expect(shouldPrefetch()).toBe(false);
  });

  it('melewati prefetch di 2G/slow-2G', () => {
    setConnection({ effectiveType: '2g' });
    expect(shouldPrefetch()).toBe(false);
    setConnection({ effectiveType: 'slow-2g' });
    expect(shouldPrefetch()).toBe(false);
  });

  it('tetap prefetch di 3G ke atas', () => {
    setConnection({ effectiveType: '3g' });
    expect(shouldPrefetch()).toBe(true);
  });
});
