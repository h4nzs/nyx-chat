// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { CLIENT_CAPABILITIES } from '@nyx/shared';

export const SPQR_CAPABILITY: string = CLIENT_CAPABILITIES.SPQR_RATCHET;

export function advertisedCapabilities(): string[] {
  return [SPQR_CAPABILITY];
}
