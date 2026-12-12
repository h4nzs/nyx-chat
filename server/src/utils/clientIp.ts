import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { isTrustedProxyHop, trustedRelayClientTag } from '../ohttp/clientTag.js';
import { pepperedIdentifier } from './atRestSecrets.js';
import { verifyJwt } from './jwt.js';

/** A request shape that carries the peer address (Express adds `socket`). */
type ClientIpRequest = Pick<Request, 'headers' | 'ip'> & { socket?: { remoteAddress?: string } };

/**
 * Client IP that resists forgery on the Cloudflare topology.
 *
 * Through the Cloudflare edge, `CF-Connecting-IP` is ALWAYS overwritten by CF
 * with the real client address, so it cannot be forged. `X-Forwarded-For`, by
 * contrast, carries attacker-controlled entries at the front, and `req.ip`
 * (the result of trust proxy) can fall back to such an entry when traffic does
 * not pass an nginx layer that normalises XFF (e.g. a tunnel straight to
 * Express).
 *
 * [audit N10-03] The header is trusted **only when the direct peer is a trusted
 * proxy hop** (`NYX_TRUSTED_PROXIES`, default loopback). Without that check a
 * client that reaches Express directly — a self-host without nginx rewriting the
 * header, or a misconfigured HOST — sends a fresh value per request and gets a
 * fresh rate-limit and CSRF bucket every time, which removes the brute-force
 * limits entirely. This is the same rule the OHTTP relay already applies.
 */
export function cfAwareClientIp(req: ClientIpRequest): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim() !== '' && isTrustedProxyHop(req)) {
    return cfIp;
  }
  if (req.ip && req.ip !== 'unknown') return req.ip;
  return 'unknown';
}

/**
 * [docs/30 §30.12 WS-H] Rate-limit key for one client: **the HMAC pepper tag**,
 * not the address.
 *
 * Why: `express-rate-limit` + `RedisStore` writes `${prefix}${key}` to Redis, so
 * a keyGenerator that returns a raw IP means a Redis snapshot holds a list of
 * client addresses (and their history for the 15 min – 1 h TTL). That breaks the
 * WS-H audit rule "no IP in DB/Redis".
 *
 * The HMAC input is the output of `ipKeyGenerator` (not the raw IP) so its
 * built-in IPv6 normalisation is kept — limiting behaviour does not change (same
 * IP → same tag → same counter), only the key shape. An operator who wants to
 * trace one address can still compute the tag from the pepper
 * (`pepperedIdentifier('clientip:' + ipKeyGenerator(address))`), so ops
 * visibility is not lost — the tag is just no longer readable from a Redis
 * snapshot.
 *
 * Deliberate consequence: rotating the pepper (or the first deploy after this
 * change) resets the rate-limit counters. That is fine — counters have a short
 * TTL anyway.
 */
export function clientIpTag(req: ClientIpRequest): string {
  return pepperedIdentifier(`clientip:${ipKeyGenerator(cfAwareClientIp(req))}`);
}

/**
 * [audit N8-02] Limiter tag for traffic that arrives through an OHTTP envelope.
 *
 * The gateway forwards requests to the API over loopback, so `req.ip` is
 * `127.0.0.1` and `clientIpTag` gives **one** bucket for every OHTTP user — one
 * client verifying many contacts could drain the 300/15 min budget of everyone.
 * The identity available here that cannot be forged is the OHTTP token (a JWT
 * with `scope: 'ohttp'`), so the key is derived from that token's `sub`: one
 * account = one bucket, and an attacker cannot pick another account's bucket
 * without a valid signature.
 *
 * `undefined` = not OHTTP traffic (normal session token, no token, invalid
 * token) → the caller uses `clientIpTag` as before. An expired token falls back
 * to the IP too: `requireAuth` rejects it after this point.
 */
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

/**
 * [audit N9-01] Client tag for **account-less** OHTTP traffic.
 *
 * The relay is the only party that still sees the client address, so it computes
 * `HMAC(secret, address)` and sends that as an internal header
 * (`ohttp/clientTag.ts`). The API peppers that tag again, so what reaches Redis
 * stays opaque: not an IP, not an account id.
 *
 * `undefined` = not traffic through the trusted relay (or the header is not
 * valid) → the caller falls back to the token subject / IP as before. A header
 * without the internal token is NOT trusted; if it were, an attacker could make
 * up a new tag per request and get an unlimited bucket.
 */
export function ohttpRelayClientTag(req: Pick<Request, 'headers'>): string | undefined {
  const tag = trustedRelayClientTag(req);
  return tag ? pepperedIdentifier(`ohttp-client:${tag}`) : undefined;
}

/**
 * General limiter key: OHTTP relay client, then OHTTP account, otherwise the IP.
 * The order matters: the KT proof route deliberately carries no token, so
 * without the relay tag it would share one `127.0.0.1` bucket for every user.
 */
export function clientRateLimitTag(req: ClientIpRequest): string {
  return ohttpRelayClientTag(req) ?? ohttpTokenSubjectTag(req) ?? clientIpTag(req);
}
