// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import jwt from 'jsonwebtoken';
import { env } from '../config.js';
import { isOhttpTargetAllowed } from '@nyx/shared';

export const OHTTP_TOKEN_SCOPE = 'ohttp';
export const OHTTP_TOKEN_AUDIENCE = 'ohttp';
export const OHTTP_TOKEN_TTL_SEC = 120;

export interface OhttpTokenInput {
  userId: string;
  deviceId?: string;
  jti: string;
}

export function signOhttpToken(input: OhttpTokenInput): string {
  return jwt.sign(
    {
      id: input.userId,
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      // Not an access token: requireAuth accepts it only on the OHTTP allowlist.
      typ: 'ohttp',
      scope: OHTTP_TOKEN_SCOPE,
      aud: OHTTP_TOKEN_AUDIENCE,
      jti: input.jti,
    },
    env.jwtSecret,
    { expiresIn: OHTTP_TOKEN_TTL_SEC },
  );
}

export function isOhttpScopedPayload(payload: { scope?: unknown } | null | undefined): boolean {
  return payload?.scope === OHTTP_TOKEN_SCOPE;
}

export function isOhttpScopeRequestAllowed(method: string, originalUrl: string): boolean {
  return isOhttpTargetAllowed(method, originalUrl);
}
