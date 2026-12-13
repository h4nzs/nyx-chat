// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// The server never advertises a capability the client did not offer.

import { SERVER_CAPABILITIES, negotiateCapabilities, sanitizeCapabilityList } from '@nyx/shared';
import { WSS_CAPABILITY, incCounter } from './metrics.js';

export function parseAnnouncedCapabilities(raw: unknown): string[] {
  return sanitizeCapabilityList(raw) ?? [];
}

export function negotiateWssCapabilities(raw: unknown): string[] {
  return negotiateCapabilities(parseAnnouncedCapabilities(raw), SERVER_CAPABILITIES);
}

export function recordWssCapabilities(agreed: readonly string[]): void {
  if (agreed.length === 0) {
    incCounter(WSS_CAPABILITY, { capability: 'none' });
    return;
  }
  for (const capability of agreed) {
    incCounter(WSS_CAPABILITY, { capability });
  }
}
