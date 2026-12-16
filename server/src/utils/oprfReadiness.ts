// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface OprfReadinessCounts {
  total: number;
  indexed: number;
  malformed: number;
}

export interface OprfReadinessOptions {
  requireReady: boolean;
  oprfEnabled: boolean;
}

export interface OprfReadinessVerdict {
  ready: boolean;
  usable: number;
  missing: number;
  code: number;
  lines: string[];
}

function safeCount(value: number): number {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function oprfReadinessVerdict(
  counts: OprfReadinessCounts,
  options: OprfReadinessOptions
): OprfReadinessVerdict {
  const total = safeCount(counts.total);
  const indexed = Math.min(safeCount(counts.indexed), total);
  const malformed = Math.min(safeCount(counts.malformed), indexed);
  const usable = indexed - malformed;
  const missing = total - indexed;

  const lines = [
    `OPRF readiness: total=${total} usable=${usable} missing=${missing} malformed=${malformed}`,
  ];

  if (!options.oprfEnabled) {
    lines.push(
      'PIR_OPRF_ENABLED is not 1 yet: login will not fill oprfIndex. Enable the server gate (and client) before PIR.'
    );
  }
  if (total === 0) {
    lines.push('No user yet: the PIR snapshot rejects an empty index.');
  } else if (missing > 0) {
    lines.push(
      `${missing} accounts without an oprfIndex will be filled at the next login; there is no server-side backfill because raw identifiers are not stored.`
    );
  }
  if (malformed > 0) {
    lines.push(
      `${malformed} rows have an oprfIndex that is not 32 bytes of lowercase hex — check the seed/keyring before PIR.`
    );
  }

  const ready = options.oprfEnabled && total > 0 && missing === 0 && malformed === 0;
  if (ready) {
    lines.push(
      'Every account has a valid oprfIndex; safe to enable PIR after two sidecars + OHTTP are tested.'
    );
  }

  return {
    ready,
    usable,
    missing: missing + malformed,
    code: options.requireReady && !ready ? 1 : 0,
    lines,
  };
}
