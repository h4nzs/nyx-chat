// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Without a per-pair quota one account can drain a victim's OTPK pool.

import { ApiError } from './errors.js';
// Redis keys use an HMAC tag, not a raw userId.
import { identityTag } from './redisIdentity.js';

export const OTPK_FETCH_DAILY_MAX = 30;

export const OTPK_QUOTA_TTL_SECONDS = 86400;

export const otpkQuotaKey = (requesterId: string, targetId: string): string =>
  `otpkq:${identityTag(requesterId)}:${identityTag(targetId)}`;

export type OtpkCounterFn = (key: string, ttlSeconds: number) => Promise<number>;

export const makeOtpkQuotaGate =
  (incr: OtpkCounterFn) =>
  async (requesterId: string, targetIds: string[]): Promise<void> => {
    const counts = await Promise.all(
      targetIds.map((targetId) =>
        incr(otpkQuotaKey(requesterId, targetId), OTPK_QUOTA_TTL_SECONDS)
      )
    );

    const exceeded = counts.some(
      (count) => !Number.isNaN(count) && count > OTPK_FETCH_DAILY_MAX
    );
    if (exceeded) {
      throw new ApiError(429, 'Pre-key bundle quota exceeded for one or more users');
    }
  };
