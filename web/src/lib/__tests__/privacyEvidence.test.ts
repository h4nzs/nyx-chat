// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx.app.my.id].

/**
 * Aturan throttle bukti round-trip: tanpa jeda, setiap ketikan di kotak
 * pencarian akan menulis SQLite + seal.
 */
import { describe, expect, it } from 'vitest';

import { EVIDENCE_WRITE_INTERVAL_MS, evidenceDue } from '../privacyEvidence';

describe('evidenceDue', () => {
  it('bukti pertama selalu ditulis', () => {
    expect(evidenceDue(undefined, 1_000)).toBe(true);
  });

  it('menahan penulisan berulang di dalam jendela throttle', () => {
    expect(evidenceDue(1_000, 1_000 + EVIDENCE_WRITE_INTERVAL_MS - 1)).toBe(false);
  });

  it('menulis lagi setelah jendela throttle lewat', () => {
    expect(evidenceDue(1_000, 1_000 + EVIDENCE_WRITE_INTERVAL_MS)).toBe(true);
  });

  it('jam perangkat mundur tidak memicu penulisan', () => {
    expect(evidenceDue(10_000, 5_000)).toBe(false);
  });
});
