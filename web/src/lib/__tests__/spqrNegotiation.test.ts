// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { CLIENT_CAPABILITIES } from '@nyx/shared';

import { SPQR_CAPABILITY, advertisedCapabilities } from '../spqrNegotiation';

describe('spqr — capabilities', () => {
  it('uses shared constants, not local literals', () => {
    expect(SPQR_CAPABILITY).toBe(CLIENT_CAPABILITIES.SPQR_RATCHET);
  });

  it('always advertises the capability (no switch)', () => {
    expect(advertisedCapabilities()).toEqual([SPQR_CAPABILITY]);
  });
});
