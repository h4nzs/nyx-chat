// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx.app.my.id].

/**
 * [docs/35 phase 3] OHTTP client.
 *
 * ON by default since docs/44 §44.17. `VITE_OHTTP_ENABLED=0` turns it off (local
 * dev and tests without a relay). A failed envelope is always an error: it is
 * never retried on the direct path, because that would send the same request
 * outside the envelope. When on:
 *   1. fetch `application/ohttp-keys` from `/api/ohttp/config`,
 *   2. pin the digest per key id (see `ohttpPin.ts`) — a change without an
 *      explicit rotation is fail-closed,
 *   3. request a short-lived OHTTP token (`POST /api/auth/ohttp-token`) and put
 *      it INSIDE the envelope as `authorization: Bearer …`,
 *   4. send the request through worker → relay → gateway.
 *
 * Why a token and not a cookie: the `HttpOnly` session cookie cannot be read by
 * JS, so it cannot enter the envelope. The token is scoped to the OHTTP
 * allowlist (GET search/prekey), lives 120 seconds, and cannot be used for
 * mutations — `requireAuth` enforces that on the server, not the client.
 */

import {
  OHTTP_KEM_XWING,
  OHTTP_XWING_ACCEPT,
  decodeOhttpKeyConfigCollection,
  isOhttpTargetAllowed,
} from '@nyx/shared';
import { authFetch, getClientInstallationId, getCsrfToken } from '@lib/api';
import { clientVersionHeaders } from './clientVersion';
import { evaluateOhttpConfigPin, OHTTP_CONFIG_PIN_KEY, OHTTP_HYBRID_PIN_KEY } from './ohttpPin';

export interface OhttpHttpResult {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}

export interface OhttpKeyMaterial {
  configB64: string;
  keyId: number;
}

interface WorkerSuccess {
  id: number;
  ok: true;
  status: number;
  headers: [string, string][];
  bodyB64: string;
}

interface WorkerFailure {
  id: number;
  ok: false;
  error: string;
}

interface OhttpTokenResponse {
  token: string;
  expiresInSeconds: number;
}

/** Token disegarkan lebih awal agar request tidak pernah memakai token kedaluwarsa. */
const TOKEN_REFRESH_SKEW_MS = 20_000;

export function ohttpEnabled(): boolean {
  // [docs/44 §44.17] The compiled default is on; only an explicit `0` opts out.
  return import.meta.env.VITE_OHTTP_ENABLED !== '0';
}

function relayUrl(): string {
  const configured = import.meta.env.VITE_OHTTP_RELAY_URL;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  return `${window.location.origin}/api/ohttp/relay`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

let cachedConfig: OhttpKeyMaterial | null = null;

/**
 * Fetch the key config collection, evaluate the rotation pin, and store the new
 * pin when it changed. The config lives until the page reloads (a pinned key id
 * does not change within one session).
 */
export async function loadOhttpConfig(): Promise<OhttpKeyMaterial> {
  if (cachedConfig) return cachedConfig;
  // Direct REST path (not `api()`): the version header must be present, or the
  // server's `MIN_CLIENT_VERSION` gate rejects the key config.
  const response = await fetch('/api/ohttp/config', {
    credentials: 'include',
    headers: {
      ...clientVersionHeaders(),
      // [docs/43 §43.12.4] Old clients do not send this header and still get a
      // P-256 collection; new clients receive X-Wing first.
      accept: OHTTP_XWING_ACCEPT,
    },
  });
  if (!response.ok) throw new Error(`OHTTP config: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const configs = decodeOhttpKeyConfigCollection(bytes);
  const hybrid = configs.some((config) => config.kemId === OHTTP_KEM_XWING);
  if (!hybrid && localStorage.getItem(OHTTP_HYBRID_PIN_KEY)) {
    // Never fall back silently to P-256 after the hybrid suite was pinned.
    throw new Error('OHTTP_HYBRID_REMOVED');
  }
  const pinKey = hybrid ? OHTTP_HYBRID_PIN_KEY : OHTTP_CONFIG_PIN_KEY;
  const decision = await evaluateOhttpConfigPin(configs, localStorage.getItem(pinKey));
  if (decision.changed) localStorage.setItem(pinKey, decision.pinJson);
  cachedConfig = { configB64: bytesToBase64(bytes), keyId: decision.keyId };
  return cachedConfig;
}

let serverAvailability: Promise<boolean> | null = null;

/**
 * Whether the server actually exposes the OHTTP config. The compiled default is
 * on, but a self-host without `OHTTP_ENABLED=1` answers 404 and every envelope
 * would fail; callers that have a direct path use it instead. Any other failure
 * (bad pin, hybrid removed, network) stays fail-closed and is rethrown.
 */
export function ohttpServerAvailable(): Promise<boolean> {
  if (!ohttpEnabled()) return Promise.resolve(false);
  if (!serverAvailability) {
    serverAvailability = loadOhttpConfig()
      .then(() => true)
      .catch((error: unknown) => {
        if (error instanceof Error && /HTTP 404\b/.test(error.message)) {
          console.warn('[OHTTP] Server has no OHTTP config; using the direct path.');
          return false;
        }
        serverAvailability = null;
        throw error;
      });
  }
  return serverAvailability;
}

let cachedToken: { token: string; expiresAt: number } | null = null;

/**
 * Token bearer berumur pendek untuk carriage di dalam amplop OHTTP. Diambil
 * lewat `authFetch` (cookie + CSRF otomatis); tidak pernah disimpan di
 * `localStorage` dan tidak pernah dikirim di luar amplop.
 */
export async function getOhttpToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_SKEW_MS > Date.now()) {
    return cachedToken.token;
  }
  const issued = await authFetch<OhttpTokenResponse>('/api/auth/ohttp-token', { method: 'POST' });
  if (!issued?.token || typeof issued.expiresInSeconds !== 'number') {
    throw new Error('OHTTP_TOKEN_INVALID');
  }
  cachedToken = {
    token: issued.token,
    expiresAt: Date.now() + issued.expiresInSeconds * 1000,
  };
  return cachedToken.token;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (value: OhttpHttpResult) => void; reject: (error: Error) => void }>();

/**
 * Bukti untuk panel Privacy Self-Check: amplop ini benar-benar melewati relay.
 * Impor dinamis (bukan statis) supaya modul bukti tidak ikut graf awal dan
 * tidak membuat siklus dengan keychainDb; kegagalannya sengaja ditelan.
 */
function noteOhttpRoundTrip(): void {
  void import('./privacyEvidence')
    .then(({ recordPrivacyRoundTrip }) => recordPrivacyRoundTrip('ohttp'))
    .catch(() => {});
}

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/ohttp.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (event: MessageEvent<WorkerSuccess | WorkerFailure>) => {
    const message = event.data;
    const slot = pending.get(message.id);
    if (!slot) return;
    pending.delete(message.id);
    if (message.ok) {
      noteOhttpRoundTrip();
      slot.resolve({
        status: message.status,
        headers: message.headers,
        body: base64ToBytes(message.bodyB64),
      });
    } else {
      slot.reject(new Error(message.error));
    }
  };
  worker.onerror = (event) => {
    const error = new Error(event.message || 'OHTTP worker error');
    for (const slot of pending.values()) slot.reject(error);
    pending.clear();
    worker = null;
  };
  return worker;
}

/**
 * Mode token carriage. `off` = relay yang sudah diautentikasi cookie+CSRF
 * mencetak token scoped di server; klien tidak pernah memanggil
 * `/api/auth/ohttp-token`. Hanya aman untuk relay loopback/same-host.
 */
function ohttpTokenMode(): 'on' | 'off' {
  return import.meta.env.VITE_OHTTP_TOKEN_MODE === 'off' ? 'off' : 'on';
}

/**
 * Kirim satu request melalui OHTTP. URL boleh relatif (di-resolve terhadap
 * origin saat ini). Target di luar allowlist ditolak di klien sebelum enkripsi —
 * gateway juga menolaknya, jadi ini hanya gagal-cepat, bukan kontrol keamanan.
 */
export async function ohttpFetch(
  input: string,
  init: {
    method?: string;
    headers?: [string, string][];
    body?: Uint8Array;
    withToken?: boolean;
    /** Relay khusus untuk request ini (PIR memakai dua relay berbeda). */
    relayUrl?: string;
  } = {},
): Promise<OhttpHttpResult> {
  if (!ohttpEnabled()) throw new Error('OHTTP_DISABLED');
  const url = new URL(input, window.location.origin);
  const method = (init.method ?? 'GET').toUpperCase();
  if (url.origin !== window.location.origin) throw new Error('OHTTP_CROSS_ORIGIN');
  if (!isOhttpTargetAllowed(method, url.pathname)) throw new Error('OHTTP_TARGET_NOT_ALLOWED');

  const tokenMode = ohttpTokenMode();
  const headers: [string, string][] = [...(init.headers ?? [])];
  let csrfToken: string | undefined;
  let installationId: string | undefined;

  if (tokenMode === 'off') {
    // Jangan pernah menaruh Authorization dari klien di dalam amplop: gateway
    // hanya menerima token yang dicetak relay.
    for (let i = headers.length - 1; i >= 0; i -= 1) {
      const header = headers[i];
      if (header && header[0].toLowerCase() === 'authorization') headers.splice(i, 1);
    }
    [csrfToken, installationId] = await Promise.all([getCsrfToken(), getClientInstallationId()]);
  } else if (
    init.withToken !== false &&
    !headers.some(([name]) => name.toLowerCase() === 'authorization')
  ) {
    headers.push(['authorization', `Bearer ${await getOhttpToken()}`]);
  }

  const config = await loadOhttpConfig();
  const id = nextId++;
  const request = {
    id,
    configB64: config.configB64,
    keyId: config.keyId,
    relayUrl: init.relayUrl ?? relayUrl(),
    method,
    url: url.toString(),
    headers,
    bodyB64: init.body ? bytesToBase64(init.body) : undefined,
    csrfToken,
    installationId,
  };

  return new Promise<OhttpHttpResult>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ensureWorker().postMessage(request);
  });
}

/** Decode JSON dari body hasil OHTTP (dipakai hook pencarian). */
export async function ohttpJson<T>(input: string): Promise<T> {
  const result = await ohttpFetch(input);
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`OHTTP_HTTP_${result.status}`);
  }
  return JSON.parse(new TextDecoder().decode(result.body)) as T;
}

/** Test-only: buang cache config/worker/pin. */
export function _resetOhttpClientForTests(): void {
  cachedConfig = null;
  cachedToken = null;
  serverAvailability = null;
  worker?.terminate();
  worker = null;
  pending.clear();
  nextId = 1;
}
