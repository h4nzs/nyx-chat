// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { isTrustedProxyHop, trustedRelayClientTag } from '../ohttp/clientTag.js';
import { pepperedIdentifier } from './atRestSecrets.js';
import { verifyJwt } from './jwt.js';

type ClientIpRequest = Pick<Request, 'headers' | 'ip'> & { socket?: { remoteAddress?: string } };

// CF-Connecting-IP is only trusted from a trusted hop. A client that reaches
// Express directly could otherwise send a new value per request and get a fresh
// rate-limit and CSRF bucket every time.
export function cfAwareClientIp(req: ClientIpRequest): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim() !== '' && isTrustedProxyHop(req)) {
    return cfIp;
  }
  if (req.ip && req.ip !== 'unknown') return req.ip;
  return 'unknown';
}

// HMAC tag, not the address: a Redis dump must not hold a list of client IPs.
export function clientIpTag(req: ClientIpRequest): string {
  return pepperedIdentifier(`clientip:${ipKeyGenerator(cfAwareClientIp(req))}`);
}

export function ohttpTokenSubjectTag(req: Pick<Request, 'headers'>): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const payload = verifyJwt(header.slice('Bearer '.length).trim());
  if (!payload || typeof payload !== 'object') return undefined;
  if (payload.scope !== 'ohttp') return undefined;
  const subject = payload.id ?? payload.sub;
  if (typeof subject !== 'string' || subject.length === 0) return undefined;
  return pepperedIdentifier(`ohttp-sub:${subject}`);
}

export function ohttpRelayClientTag(req: Pick<Request, 'headers'>): string | undefined {
  const tag = trustedRelayClientTag(req);
  return tag ? pepperedIdentifier(`ohttp-client:${tag}`) : undefined;
}

// OHTTP traffic reaches the API over loopback, so the address would give every
// OHTTP user one shared bucket; prefer the relay tag or the OHTTP subject.
export function clientRateLimitTag(req: ClientIpRequest): string {
  return ohttpRelayClientTag(req) ?? ohttpTokenSubjectTag(req) ?? clientIpTag(req);
}
