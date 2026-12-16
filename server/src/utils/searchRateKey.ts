// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// The key is an HMAC tag, not a userId or IP.

import type { Request } from 'express';
import { clientIpTag } from './clientIp.js';
import { identityTag } from './redisIdentity.js';

export function searchRateKey(req: Request): string {
  const userId = (req as Request & { user?: { id?: string } }).user?.id;
  return userId ? identityTag(userId) : clientIpTag(req);
}
