// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const OFF_VALUES = new Set(['0', 'false', 'off'])

// Default-on client features only turn off through an explicit kill switch.
export function isClientFlagEnabled(value: string | undefined): boolean {
  const raw = (value ?? '').trim().toLowerCase()
  return !OFF_VALUES.has(raw)
}
