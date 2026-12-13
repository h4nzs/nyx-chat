// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export const OHTTP_INTERNAL_HEADER = 'x-nyx-ohttp-internal';
export const OHTTP_CLIENT_TAG_HEADER = 'x-nyx-ohttp-client-tag';

const CLIENT_TAG_RE = /^[A-Za-z0-9_-]{16,128}$/;

let internalToken: string | undefined;

export function setOhttpInternalToken(token: string | undefined): void {
  internalToken = token && token.length > 0 ? token : undefined;
}

export function getOhttpInternalToken(): string | undefined {
  return internalToken;
}

function tokenMatches(presented: string): boolean {
  if (!internalToken) return false;
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(internalToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface OhttpClientAddressOptions {
  trustedProxies?: readonly string[];
}

const DEFAULT_TRUSTED_PROXIES: readonly string[] = ['127.0.0.1', '::1'];
const CLIENT_ADDRESS_RE = /^[0-9a-fA-F:.[\]]{2,64}$/;

let cachedTrustedProxies: { raw: string; list: readonly string[] } | null = null;

function defaultTrustedProxies(): readonly string[] {
  const raw = (process.env.OHTTP_TRUSTED_PROXIES ?? '').trim();
  // Empty means loopback only. A containerised nginx must set its range, or
  // every client ends up sharing the proxy's tag.
  if (raw === '') return DEFAULT_TRUSTED_PROXIES;
  if (cachedTrustedProxies?.raw === raw) return cachedTrustedProxies.list;
  const list = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  cachedTrustedProxies = { raw, list };
  return list;
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim().split('%')[0] ?? value.trim();
  const lower = trimmed.toLowerCase();
  return lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
}

function ipv4ToInt(value: string): number | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    acc = acc * 256 + byte;
  }
  return acc >>> 0;
}

function ipv6ToBigInt(value: string): bigint | null {
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (head.length + tail.length > 8) return null;
  if ([...head, ...tail].some((group) => group === '')) return null;
  const fill =
    halves.length === 2
      ? Array.from({ length: 8 - head.length - tail.length }, () => '0')
      : [];
  const groups = [...head, ...fill, ...tail];
  if (groups.length !== 8) return null;
  let acc = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    acc = (acc << 16n) + BigInt(Number.parseInt(group, 16));
  }
  return acc;
}

// A malformed entry never matches, even when it happens to parse as a number:
// `10.0.0.0/` must not turn into `/0` (trust every hop).
function parseProxyEntry(entry: string): { base: string; bits: number | null } | null {
  const parts = entry.split('/');
  if (parts.length > 2) return null;
  const base = normalizeAddress(parts[0] ?? '');
  if (base === '') return null;
  if (parts.length === 1) return { base, bits: null };
  const bitsRaw = parts[1] ?? '';
  if (!/^\d{1,3}$/.test(bitsRaw)) return null;
  return { base, bits: Number(bitsRaw) };
}

function proxyMatches(peer: string, entry: string): boolean {
  const parsed = parseProxyEntry(entry);
  if (!parsed) return false;
  const { base, bits } = parsed;
  if (bits === null) return base === peer;

  if (peer.includes(':')) {
    if (bits > 128) return false;
    const peerInt = ipv6ToBigInt(peer);
    const baseInt = ipv6ToBigInt(base);
    if (peerInt === null || baseInt === null) return false;
    const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
    return (peerInt & mask) === (baseInt & mask);
  }

  if (bits > 32) return false;
  const peerInt = ipv4ToInt(peer);
  const baseInt = ipv4ToInt(base);
  if (peerInt === null || baseInt === null) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((peerInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
}

export function invalidTrustedProxyReason(entry: string): string | null {
  const parts = entry.split('/');
  if (parts.length > 2) return 'lebih dari satu tanda garis miring';
  const base = normalizeAddress(parts[0] ?? '');
  if (base === '') return 'entri kosong';
  const isV4 = ipv4ToInt(base) !== null;
  const isV6 = !isV4 && ipv6ToBigInt(base) !== null;
  if (!isV4 && !isV6) return 'bukan alamat IP';
  if (parts.length === 1) return null;
  const max = isV4 ? 32 : 128;
  const bitsRaw = parts[1] ?? '';
  if (bitsRaw === '') return `prefix kosong setelah garis miring (0–${max})`;
  if (!/^\d+$/.test(bitsRaw)) return `prefix /${bitsRaw} bukan angka (0–${max})`;
  const bits = Number(bitsRaw);
  if (bits > max) {
    return `prefix /${bitsRaw} tidak sah untuk ${isV4 ? 'IPv4' : 'IPv6'} (0–${max})`;
  }
  return null;
}

export function ohttpClientAddress(
  req: Pick<Request, 'headers' | 'ip'> & { socket?: { remoteAddress?: string } },
  options: OhttpClientAddressOptions = {},
): string {
  const peer = normalizeAddress(
    req.socket?.remoteAddress ?? (typeof req.ip === 'string' ? req.ip : ''),
  );
  const trusted = options.trustedProxies ?? defaultTrustedProxies();
  const fromTrustedProxy = peer !== '' && trusted.some((entry) => proxyMatches(peer, entry));
  const cfIp = req.headers['cf-connecting-ip'];
  if (fromTrustedProxy && typeof cfIp === 'string' && CLIENT_ADDRESS_RE.test(cfIp.trim())) {
    return normalizeAddress(cfIp);
  }
  if (peer !== '') return peer;
  return 'unknown';
}

// Same rule the OHTTP relay applies, now used by the API's own limiters.
export function isTrustedProxyHop(
  req: Pick<Request, 'headers' | 'ip'> & { socket?: { remoteAddress?: string } },
): boolean {
  const raw = (process.env.NYX_TRUSTED_PROXIES ?? '').trim();
  const trusted = raw === ''
    ? DEFAULT_TRUSTED_PROXIES
    : raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  const peer = normalizeAddress(
    req.socket?.remoteAddress ?? (typeof req.ip === 'string' ? req.ip : ''),
  );
  return peer !== '' && trusted.some((entry) => proxyMatches(peer, entry));
}

export function relayClientTag(secret: string, clientAddress: string): string {
  return createHmac('sha256', secret)
    .update(`nyx-ohttp-client-tag-v1:${clientAddress}`)
    .digest('base64url');
}

export function trustedRelayClientTag(
  req: Pick<Request, 'headers'>
): string | undefined {
  const presented = req.headers[OHTTP_INTERNAL_HEADER];
  if (typeof presented !== 'string' || !tokenMatches(presented)) return undefined;
  const tag = req.headers[OHTTP_CLIENT_TAG_HEADER];
  if (typeof tag !== 'string' || !CLIENT_TAG_RE.test(tag)) return undefined;
  return tag;
}

export type OhttpClientTagStatus = 'tagged' | 'untagged' | 'untrusted' | 'no-token';

export function classifyOhttpClientTag(
  req: Pick<Request, 'headers'>
): OhttpClientTagStatus {
  if (!internalToken) return 'no-token';
  const tag = req.headers[OHTTP_CLIENT_TAG_HEADER];
  const internal = req.headers[OHTTP_INTERNAL_HEADER];
  const hasTag = typeof tag === 'string' && tag.length > 0;
  const hasInternal = typeof internal === 'string' && internal.length > 0;
  if (!hasTag && !hasInternal) return 'untagged';
  return trustedRelayClientTag(req) ? 'tagged' : 'untrusted';
}
