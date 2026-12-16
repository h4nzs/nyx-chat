// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import { EVIDENCE_WRITE_INTERVAL_MS, evidenceDue } from '../privacyEvidence';

describe('evidenceDue', () => {
  it('the first evidence is always written', () => {
    expect(evidenceDue(undefined, 1_000)).toBe(true);
  });

  it('holds repeated writes within the throttle window', () => {
    expect(evidenceDue(1_000, 1_000 + EVIDENCE_WRITE_INTERVAL_MS - 1)).toBe(false);
  });

  it('writes again after the throttle window passes', () => {
    expect(evidenceDue(1_000, 1_000 + EVIDENCE_WRITE_INTERVAL_MS)).toBe(true);
  });

  it('a backwards device clock does not trigger a write', () => {
    expect(evidenceDue(10_000, 5_000)).toBe(false);
  });
});
