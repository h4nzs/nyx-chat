// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx.app.my.id].

// The key is an HMAC tag, not a userId or IP.

import type { Request } from 'express';
import { clientIpTag } from './clientIp.js';
import { identityTag } from './redisIdentity.js';

export function searchRateKey(req: Request): string {
  const userId = (req as Request & { user?: { id?: string } }).user?.id;
  return userId ? identityTag(userId) : clientIpTag(req);
}
