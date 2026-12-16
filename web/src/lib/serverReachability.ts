// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { ApiError } from './api';

export function isServerUnreachable(err: unknown): boolean {
  if (err instanceof ApiError) {
    const s = err.status;
    return s === 0 || s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530);
  }
  return err instanceof TypeError;
}
