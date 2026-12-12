import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ipKeyGenerator } from 'express-rate-limit';
import { cfAwareClientIp, clientIpTag } from '../src/utils/clientIp.js';
import { pepperedIdentifier } from '../src/utils/atRestSecrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

// Minimal fake request — the helpers only read { headers, ip, socket }.
const mkReq = (headers: Record<string, unknown>, ip?: string, peer: string = '127.0.0.1') =>
  ({ headers, ip, socket: { remoteAddress: peer } }) as unknown as Parameters<typeof cfAwareClientIp>[0];

test('cfAwareClientIp: CF-Connecting-IP wins over req.ip (from a trusted hop)', () => {
  const req = mkReq({ 'cf-connecting-ip': '1.2.3.4' }, '5.6.7.8');
  assert.equal(cfAwareClientIp(req), '1.2.3.4');
});

test('cfAwareClientIp: a header from an untrusted peer is ignored', () => {
  // Without this gate a client that reaches Express directly picks its own
  // limiter bucket per request, which removes the brute-force limits.
  const req = mkReq({ 'cf-connecting-ip': '1.2.3.4' }, '5.6.7.8', '203.0.113.9');
  assert.equal(cfAwareClientIp(req), '5.6.7.8');
});

test('cfAwareClientIp: NYX_TRUSTED_PROXIES opens a container network', () => {
  const prev = process.env.NYX_TRUSTED_PROXIES;
  process.env.NYX_TRUSTED_PROXIES = '172.16.0.0/12';
  try {
    assert.equal(cfAwareClientIp(mkReq({ 'cf-connecting-ip': '1.2.3.4' }, '5.6.7.8', '172.18.0.5')), '1.2.3.4');
    assert.equal(cfAwareClientIp(mkReq({ 'cf-connecting-ip': '1.2.3.4' }, '5.6.7.8', '203.0.113.9')), '5.6.7.8');
  } finally {
    if (prev === undefined) delete process.env.NYX_TRUSTED_PROXIES;
    else process.env.NYX_TRUSTED_PROXIES = prev;
  }
});

test('cfAwareClientIp: falls back to req.ip when the header is absent', () => {
  const req = mkReq({}, '10.0.0.7');
  assert.equal(cfAwareClientIp(req), '10.0.0.7');
});

test('cfAwareClientIp: "unknown" when both are absent', () => {
  const req = mkReq({});
  assert.equal(cfAwareClientIp(req), 'unknown');
});

test('cfAwareClientIp: empty or whitespace header is ignored', () => {
  assert.equal(cfAwareClientIp(mkReq({ 'cf-connecting-ip': '' }, '10.0.0.7')), '10.0.0.7');
  assert.equal(cfAwareClientIp(mkReq({ 'cf-connecting-ip': '   ' }, '10.0.0.7')), '10.0.0.7');
});

test('cfAwareClientIp: an array-typed header is ignored (not a single string)', () => {
  const req = mkReq({ 'cf-connecting-ip': ['1.1.1.1', '2.2.2.2'] }, '10.0.0.7');
  assert.equal(cfAwareClientIp(req), '10.0.0.7');
});

test('cfAwareClientIp: req.ip literal "unknown" counts as absent', () => {
  const req = mkReq({}, 'unknown');
  assert.equal(cfAwareClientIp(req), 'unknown');
});

// ============================================================================
// [docs/30 §30.12 WS-H] The Redis key must not contain the client address.
//
// `RedisStore` writes `rl:<prefix>:<keyGenerator(req)>`, so a keyGenerator that
// returns an IP means a list of client addresses in a Redis snapshot (which
// breaks the WS-H audit rule "no IP in DB/Redis").
// ============================================================================

test('clientIpTag: peppered HMAC tag, with no client address inside it', () => {
  const req = mkReq({ 'cf-connecting-ip': '203.0.113.7' }, '10.0.0.7');
  const tag = clientIpTag(req);

  assert.match(tag, /^[a-f0-9]{64}$/, 'HMAC-SHA256 hex');
  assert.ok(!tag.includes('203.0.113.7'), 'the CF address must not be in the key');
  assert.ok(!tag.includes('10.0.0.7'), 'nor the req.ip fallback');

  // Deterministic → the limiter counter stays idempotent per client; and the
  // value is exactly the pepper HMAC of the address ALREADY normalised by
  // `ipKeyGenerator` (the library's IPv6 normalisation is kept).
  assert.equal(tag, pepperedIdentifier(`clientip:${ipKeyGenerator('203.0.113.7')}`));
  assert.equal(clientIpTag(req), tag);
  assert.notEqual(clientIpTag(mkReq({ 'cf-connecting-ip': '203.0.113.8' })), tag);
});

test('clientIpTag: an invalid address still gives one stable tag (no throw)', () => {
  const weird = mkReq({ 'cf-connecting-ip': 'not-an-ip' });
  assert.match(clientIpTag(weird), /^[a-f0-9]{64}$/);
  assert.equal(clientIpTag(weird), clientIpTag(weird));
});

test('limiter wiring: keyGenerator uses clientRateLimitTag, not a raw IP', () => {
  const limiter = read('../src/middleware/rateLimiter.ts');
  assert.match(limiter, /const secureKeyGenerator = \(req: Request\): string => clientRateLimitTag\(req\)/);
  assert.doesNotMatch(limiter, /ipKeyGenerator\(cfAwareClientIp/);
  // A Redis outage must not answer 500 on every route (the library default
  // passes the store error to Express) and there is only ONE store factory.
  assert.match(limiter, /passOnStoreError: true/);
  assert.equal(limiter.match(/new RedisStore\(/g)?.length, 1, 'one factory, one store construction');

  const app = read('../src/app.ts');
  assert.match(app, /keyGenerator: \(req\) => clientIpTag\(req\)/);
  assert.doesNotMatch(app, /ipKeyGenerator\(cfAwareClientIp/);

  // The only place `ipKeyGenerator` may be used is inside `clientIpTag` — using
  // it anywhere else means an IP could leak into a new key.
  const clientIp = read('../src/utils/clientIp.ts');
  assert.match(clientIp, /export function clientIpTag\(req[\s\S]*ipKeyGenerator\(cfAwareClientIp\(req\)\)/);
});
