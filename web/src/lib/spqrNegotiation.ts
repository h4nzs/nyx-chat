// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { CLIENT_CAPABILITIES } from '@nyx/shared';

export const SPQR_CAPABILITY: string = CLIENT_CAPABILITIES.SPQR_RATCHET;

export function advertisedCapabilities(): string[] {
  return [SPQR_CAPABILITY];
}
