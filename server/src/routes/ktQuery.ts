// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { generalLimiter, ktProofLimiter } from '../middleware/rateLimiter.js';
import {
  KtQueryError,
  fetchKtDistinguished,
  fetchKtHead,
  fetchKtMonitor,
  fetchKtProof,
  fetchKtPublicConfig,
  ktQueryConfigured,
} from '../utils/ktQuery.js';

const router: Router = Router();

const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_ANY = /^[A-Za-z0-9_-]{1,128}$/;

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function parseTreeSize(value: unknown, field: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new KtQueryError('INVALID_ARGUMENT', `${field} must be a number`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new KtQueryError('INVALID_ARGUMENT', `${field} must be an integer > 0`);
  }
  return parsed;
}

function sendKtError(res: import('express').Response, error: unknown): void {
  if (error instanceof KtQueryError) {
    switch (error.code) {
      case 'DISABLED':
        res.status(503).json({ error: 'KT_QUERY_DISABLED', message: error.message });
        return;
      case 'INVALID_ARGUMENT':
        res.status(400).json({ error: 'KT_INVALID_ARGUMENT', message: error.message });
        return;
      case 'NOT_FOUND':
        res.status(404).json({ error: 'KT_NOT_FOUND', message: error.message });
        return;
      case 'MALFORMED_RESPONSE':
        res.status(502).json({ error: 'KT_UNAVAILABLE', message: error.message });
        return;
      default:
        res.status(502).json({ error: 'KT_UNAVAILABLE', message: error.message });
        return;
    }
  }
  res.status(502).json({ error: 'KT_UNAVAILABLE', message: (error as Error).message });
}

function searchInputFromQuery(query: Record<string, unknown>): {
  hash?: string;
  key?: string;
  last?: number;
  distinguished?: number;
} {
  const hash = typeof query.hash === 'string' ? query.hash : undefined;
  const key = typeof query.key === 'string' ? query.key : undefined;

  if (hash === undefined && key === undefined) {
    throw new KtQueryError('INVALID_ARGUMENT', 'exactly one is required: hash or key');
  }
  if (hash !== undefined && key !== undefined) {
    throw new KtQueryError('INVALID_ARGUMENT', 'hash and key must not both be given');
  }
  if (hash !== undefined && !BASE64URL_32.test(hash)) {
    throw new KtQueryError('INVALID_ARGUMENT', 'hash must be base64url of 32 bytes');
  }
  if (key !== undefined && !BASE64URL_ANY.test(key)) {
    throw new KtQueryError('INVALID_ARGUMENT', 'key must be base64url');
  }

  return {
    hash,
    key,
    last: parseTreeSize(query.last, 'last'),
    distinguished: parseTreeSize(query.distinguished, 'distinguished'),
  };
}

router.post('/search', ktProofLimiter, async (req, res) => {
  try {
    const proof = await fetchKtProof(searchInputFromQuery((req.body ?? {}) as Record<string, unknown>));
    res.json({ fullTreeHead: encode(proof.fullTreeHead), condensed: encode(proof.condensed) });
  } catch (error) {
    sendKtError(res, error);
  }
});

router.get('/search', generalLimiter, requireAuth, async (req, res) => {
  try {
    const proof = await fetchKtProof(searchInputFromQuery(req.query as Record<string, unknown>));
    res.json({ fullTreeHead: encode(proof.fullTreeHead), condensed: encode(proof.condensed) });
  } catch (error) {
    sendKtError(res, error);
  }
});

router.get('/distinguished', generalLimiter, requireAuth, async (req, res) => {
  try {
    const proof = await fetchKtDistinguished({
      last: parseTreeSize(req.query.last, 'last'),
      distinguished: parseTreeSize(req.query.distinguished, 'distinguished'),
    });
    res.json({ fullTreeHead: encode(proof.fullTreeHead), condensed: encode(proof.condensed) });
  } catch (error) {
    sendKtError(res, error);
  }
});

router.post('/monitor', generalLimiter, requireAuth, async (req, res) => {
  try {
    const encoded = (req.body as { monitorRequest?: unknown } | undefined)?.monitorRequest;
    if (typeof encoded !== 'string' || !BASE64URL_ANY.test(encoded)) {
      throw new KtQueryError('INVALID_ARGUMENT', 'monitorRequest (base64url) is required');
    }
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.byteLength === 0 || bytes.byteLength > 1 << 20) {
      throw new KtQueryError('INVALID_ARGUMENT', 'monitorRequest has an unreasonable size');
    }
    const response = await fetchKtMonitor(new Uint8Array(bytes));
    res.json({ monitorResponse: encode(response) });
  } catch (error) {
    sendKtError(res, error);
  }
});

router.get('/config', generalLimiter, requireAuth, async (_req, res) => {
  if (!ktQueryConfigured()) {
    res.status(503).json({
      error: 'KT_QUERY_DISABLED',
      message: 'KT_QUERY_URL is not set — key verification is unavailable',
    });
    return;
  }
  try {
    res.json(await fetchKtPublicConfig());
  } catch (error) {
    sendKtError(res, error);
  }
});

router.get('/head', generalLimiter, requireAuth, async (_req, res) => {
  try {
    res.json(await fetchKtHead());
  } catch (error) {
    sendKtError(res, error);
  }
});

export default router;