// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { CLIENT_CAPABILITIES } from '@nyx/shared';

import { SPQR_CAPABILITY, advertisedCapabilities } from '../spqrNegotiation';

describe('spqr — kapabilitas', () => {
  it('memakai konstanta bersama, bukan literal lokal', () => {
    expect(SPQR_CAPABILITY).toBe(CLIENT_CAPABILITIES.SPQR_RATCHET);
  });

  it('selalu mengiklankan kapabilitas (tidak ada saklar)', () => {
    expect(advertisedCapabilities()).toEqual([SPQR_CAPABILITY]);
  });
});
