// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { CLIENT_CAPABILITIES } from '@nyx/shared';

export const PQ_V2_CAPABILITY: string = CLIENT_CAPABILITIES.PQ_V2;

export function resolvePqV2Enabled(_env?: { VITE_PQ_V2?: string }): boolean {
  return true;
}

export function advertisedPqCapabilities(enabled: boolean = resolvePqV2Enabled()): string[] {
  return enabled ? [PQ_V2_CAPABILITY] : [];
}
