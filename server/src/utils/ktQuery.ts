// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Raw protobuf is forwarded as base64url; only the client verifies proofs.

import { incCounter, KT_QUERIES } from './metrics.js';

export type KtQueryErrorCode =
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'UNAVAILABLE'
  | 'MALFORMED_RESPONSE';

export class KtQueryError extends Error {
  constructor(public readonly code: KtQueryErrorCode, message: string) {
    super(message);
    this.name = 'KtQueryError';
  }
}

export function ktQueryBaseUrl(): string | null {
  const value = process.env.KT_QUERY_URL?.trim();
  return value ? value.replace(/\/+$/, '') : null;
}

export function ktQueryConfigured(): boolean {
  return ktQueryBaseUrl() !== null;
}

export interface KtProof {
  fullTreeHead: Uint8Array;
  condensed: Uint8Array;
}

export interface KtSearchInput {
  hash?: string;
  key?: string;
  last?: number;
  distinguished?: number;
}

const timeoutMs = () => {
  const parsed = Number(process.env.KT_QUERY_TIMEOUT_MS ?? '5000');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5000;
};

function record(result: 'ok' | 'not_found' | 'error' | 'disabled'): void {
  incCounter(KT_QUERIES, { result });
}

async function request(path: string, init?: RequestInit): Promise<Uint8Array> {
  const base = ktQueryBaseUrl();
  if (base === null) {
    record('disabled');
    throw new KtQueryError(
      'DISABLED',
      'KT_QUERY_URL is not set — key verification is unavailable'
    );
  }

  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (error) {
    record('error');
    throw new KtQueryError('UNAVAILABLE', `KT read service is unreachable: ${(error as Error).message}`);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    if (response.status === 404) {
      record('not_found');
      throw new KtQueryError('NOT_FOUND', body || 'search key is not in the KT log');
    }
    if (response.status === 400) {
      record('error');
      throw new KtQueryError('INVALID_ARGUMENT', body || 'invalid KT request');
    }
    record('error');
    throw new KtQueryError('UNAVAILABLE', `KT read service answered HTTP ${response.status}: ${body}`);
  }

  return new Uint8Array(await response.arrayBuffer());
}

export function parseFramedBytes(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (offset + 4 > bytes.byteLength) {
      throw new KtQueryError('MALFORMED_RESPONSE', 'KT frame truncated (length)');
    }
    const length = view.getUint32(offset, false);
    offset += 4;
    if (offset + length > bytes.byteLength) {
      throw new KtQueryError('MALFORMED_RESPONSE', 'KT frame truncated (payload)');
    }
    out.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return out;
}

function proofFromFrames(bytes: Uint8Array): KtProof {
  const frames = parseFramedBytes(bytes);
  if (frames.length !== 2) {
    throw new KtQueryError('MALFORMED_RESPONSE', `KT frames: ${frames.length}, expected 2`);
  }
  record('ok');
  return { fullTreeHead: frames[0]!, condensed: frames[1]! };
}

function searchQuery(input: KtSearchInput): string {
  const params = new URLSearchParams();
  if (input.hash !== undefined && input.key !== undefined) {
    throw new KtQueryError('INVALID_ARGUMENT', 'hash and key must not both be given');
  }
  if (input.hash !== undefined) params.set('hash', input.hash);
  if (input.key !== undefined) params.set('key', input.key);
  if (input.last !== undefined) params.set('last', String(input.last));
  if (input.distinguished !== undefined) params.set('distinguished', String(input.distinguished));
  const query = params.toString();
  return query ? `?${query}` : '';
}

export async function fetchKtProof(input: KtSearchInput): Promise<KtProof> {
  return proofFromFrames(await request(`/search${searchQuery(input)}`));
}

export async function fetchKtDistinguished(input: { last?: number; distinguished?: number } = {}): Promise<KtProof> {
  return proofFromFrames(await request(`/distinguished${searchQuery(input)}`));
}

export async function fetchKtMonitor(monitorRequest: Uint8Array): Promise<Uint8Array> {
  const bytes = await request('/monitor', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from(monitorRequest),
  });
  if (bytes.byteLength === 0) {
    throw new KtQueryError('MALFORMED_RESPONSE', 'monitor response is empty');
  }
  record('ok');
  return bytes;
}

export interface KtPublicConfig {
  mode: number;
  signatureKey: string;
  vrfKey?: string;
  auditorKeys: string[];
  searchKeyPrefix: string;
  distinguishedKey: string;
  valueFormat: string;
  abiVersion?: number;
}

export async function fetchKtPublicConfig(): Promise<KtPublicConfig> {
  const bytes = await request('/config');
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as KtPublicConfig;
  } catch {
    throw new KtQueryError('MALFORMED_RESPONSE', 'KT config is not JSON');
  }
}

export interface KtHead {
  treeSize: number;
  timestamp: number;
  root: string;
}

const HEX_32_BYTES = /^[0-9a-f]{64}$/;

export async function fetchKtHead(): Promise<KtHead> {
  const bytes = await request('/head');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new KtQueryError('MALFORMED_RESPONSE', 'KT head is not JSON');
  }
  const head = parsed as Partial<KtHead> | null;
  if (
    !head ||
    typeof head.treeSize !== 'number' ||
    !Number.isInteger(head.treeSize) ||
    head.treeSize <= 0 ||
    typeof head.timestamp !== 'number' ||
    typeof head.root !== 'string' ||
    !HEX_32_BYTES.test(head.root)
  ) {
    throw new KtQueryError('MALFORMED_RESPONSE', 'KT head is incomplete/invalid');
  }
  return { treeSize: head.treeSize, timestamp: head.timestamp, root: head.root };
}
