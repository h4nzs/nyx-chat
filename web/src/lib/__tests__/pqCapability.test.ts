// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { CLIENT_CAPABILITIES, SERVER_CAPABILITIES } from '@nyx/shared';
import { PQ_V2_CAPABILITY, advertisedPqCapabilities, resolvePqV2Enabled } from '../pqCapability';

describe('pq-v2 capabilities', () => {
  it('capability names from @nyx/shared', () => {
    expect(PQ_V2_CAPABILITY).toBe(CLIENT_CAPABILITIES.PQ_V2);
    expect(SERVER_CAPABILITIES).toContain(CLIENT_CAPABILITIES.PQ_V2);
  });

  it('PQ-only: v2 is always enabled and always advertised', () => {
    expect(resolvePqV2Enabled({})).toBe(true);
    expect(resolvePqV2Enabled({ VITE_PQ_V2: '0' })).toBe(true);
    expect(advertisedPqCapabilities()).toEqual([CLIENT_CAPABILITIES.PQ_V2]);
    expect(advertisedPqCapabilities(false)).toEqual([]);
  });
});
