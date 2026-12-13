// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import type { NextFunction, Request, Response } from 'express';
import { CLIENT_VERSION_REJECTED, incCounter } from '../utils/metrics.js';
import { sanitizeForLog } from '../utils/logger.js';
import {
  clientVersionRejectionMessage,
  evaluateClientVersion,
  type ClientVersionPolicy,
} from '../utils/clientVersion.js';

export const CLIENT_VERSION_HEADER = 'x-nyx-client-version';

const ALWAYS_ALLOWED = new Set(['/health', '/health/live', '/health/ready']);

export function clientVersionGate(policyFromEnv: () => ClientVersionPolicy) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (ALWAYS_ALLOWED.has(req.path)) {
      next();
      return;
    }

    const decision = evaluateClientVersion(
      req.headers[CLIENT_VERSION_HEADER],
      policyFromEnv(),
      req.method
    );
    if (decision.ok) {
      next();
      return;
    }

    incCounter(CLIENT_VERSION_REJECTED, { result: decision.reason });
    console.warn(
      `[ClientVersion] ditolak (${decision.reason}): klien ${sanitizeForLog(decision.clientVersion ?? 'tidak diketahui')} < minimum ${sanitizeForLog(decision.minimumVersion ?? '?')} (${sanitizeForLog(req.method)} ${sanitizeForLog(req.originalUrl)})`
    );
    res.status(426).json({
      error: decision.reason === 'strict-no-header' ? 'CLIENT_VERSION_REQUIRED' : 'CLIENT_TOO_OLD',
      message: clientVersionRejectionMessage(decision),
      clientVersion: decision.clientVersion,
      minimumVersion: decision.minimumVersion,
    });
  };
}
