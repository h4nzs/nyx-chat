// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 H] Client half of conversation-token authentication.
 *
 * Send/fetch/receipts no longer use the session JWT. Each request carries the
 * membership token plus an HMAC proof over method, path, body digest and time.
 * A 1:1 conversation has no encrypted metadata channel, so the first use mints
 * a 32-byte token and enrolls its hash once (authenticated); the token is then
 * sealed in SQLite and every later request is anonymous.
 *
 * Group tokens already travel inside the encrypted metadata. Their epoch is
 * rotated server-side, so it is cached in the same sealed row and refreshed on
 * `TOKEN_EPOCH_STALE`.
 */

import { api, ApiError, authFetch, type ApiRequestOptions } from './api';
import { getMyDeliveryToken, generateDeliveryToken } from './groupPseudonyms';
import { useConversationStore } from '@store/conversation';

export const CONVERSATION_TOKEN_HEADERS = {
  token: 'X-Nyx-Conversation-Token',
  epoch: 'X-Nyx-Token-Epoch',
  time: 'X-Nyx-Token-Time',
  proof: 'X-Nyx-Token-Proof',
} as const;

const STATE_KEY_PREFIX = 'nyx_conversation_token_v1:';
const PROOF_WINDOW_SECONDS = 60;

interface CredentialState {
  token?: string;
  epoch: number;
}

const memoryCache = new Map<string, CredentialState>();
const pending = new Map<string, Promise<CredentialState>>();

function stateKey(conversationId: string): string {
  return `${STATE_KEY_PREFIX}${conversationId}`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const source = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', source);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function hmacBase64Url(token: string, material: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(token)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, toArrayBuffer(new TextEncoder().encode(material)));
  return bytesToBase64Url(new Uint8Array(signature));
}

/** `METHOD\npath\nsha256hex(body)\ntimestamp` — mirrors the server verifier. */
export async function conversationProof(
  token: string,
  request: { method: string; path: string; body: string | null; timestamp: number },
): Promise<string> {
  const digest = await sha256Hex(new TextEncoder().encode(request.body ?? ''));
  return hmacBase64Url(
    token,
    [request.method.toUpperCase(), request.path, digest, String(request.timestamp)].join('\n'),
  );
}

async function readState(conversationId: string): Promise<CredentialState | null> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb'),
    ]);
    const sealed = await (await getKvStore()).get<string>(stateKey(conversationId));
    if (!sealed) return null;
    const plain = await decryptValueAtRest(sealed);
    if (!plain) return null;
    const parsed = JSON.parse(plain) as { token?: unknown; epoch?: unknown };
    if (typeof parsed.epoch !== 'number') return null;
    return {
      epoch: parsed.epoch,
      ...(typeof parsed.token === 'string' ? { token: parsed.token } : {}),
    };
  } catch {
    return null;
  }
}

async function writeState(conversationId: string, state: CredentialState): Promise<void> {
  memoryCache.set(conversationId, state);
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb'),
    ]);
    await (await getKvStore()).put({
      key: stateKey(conversationId),
      value: await encryptValueAtRest(JSON.stringify(state)),
    });
  } catch {
    // Vault locked: memory cache still serves this session.
  }
}

async function fetchEpoch(conversationId: string): Promise<number> {
  const { tokenEpoch } = await authFetch<{ tokenEpoch: number }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/membership-token`,
  );
  if (typeof tokenEpoch !== 'number') throw new Error('CONVERSATION_TOKEN_UNAVAILABLE');
  return tokenEpoch;
}

function conversationIsGroup(conversationId: string): boolean | null {
  const conv = useConversationStore.getState().conversations.find((item) => item.id === conversationId);
  if (!conv) return null;
  return conv.isGroup === true;
}

async function enrollOwnToken(conversationId: string, token: string): Promise<number> {
  const response = await authFetch<{ tokenEpoch: number }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/membership-token`,
    { method: 'POST', body: JSON.stringify({ token }) },
  );
  if (typeof response.tokenEpoch !== 'number') throw new Error('CONVERSATION_TOKEN_UNAVAILABLE');
  return response.tokenEpoch;
}

async function resolveCredential(conversationId: string): Promise<CredentialState> {
  const cached = memoryCache.get(conversationId);
  if (cached?.token) return cached;

  const stored = await readState(conversationId);
  // An epoch-only cache comes from anonymous group sync; it is a hint, never a
  // credential on its own.
  const epochHint = cached?.epoch ?? stored?.epoch;
  const isGroup = conversationIsGroup(conversationId);
  if (isGroup === null) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE');

  if (isGroup) {
    // The group token belongs to the encrypted metadata, never to this store.
    const token = getMyDeliveryToken(conversationId);
    if (!token) throw new Error('CONVERSATION_TOKEN_UNAVAILABLE');
    const epoch = epochHint ?? await fetchEpoch(conversationId);
    const state: CredentialState = { token, epoch };
    await writeState(conversationId, state);
    return state;
  }

  if (stored?.token) {
    const epoch = epochHint ?? await fetchEpoch(conversationId);
    return { token: stored.token, epoch };
  }

  // First use of a 1:1 conversation: mint once, enroll the hash, then forget
  // that this request was account-authenticated.
  const token = await generateDeliveryToken();
  const epoch = await enrollOwnToken(conversationId, token);
  const state: CredentialState = { token, epoch };
  await writeState(conversationId, state);
  return state;
}

async function credentialOnce(conversationId: string): Promise<CredentialState> {
  let inflight = pending.get(conversationId);
  if (!inflight) {
    inflight = resolveCredential(conversationId).finally(() => pending.delete(conversationId));
    pending.set(conversationId, inflight);
  }
  return inflight;
}

function proofPath(path: string): string {
  const query = path.indexOf('?');
  return query === -1 ? path : path.slice(0, query);
}

async function buildHeaders(
  credential: CredentialState,
  method: string,
  path: string,
  body: string | null,
): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000);
  return {
    [CONVERSATION_TOKEN_HEADERS.token]: credential.token!,
    [CONVERSATION_TOKEN_HEADERS.epoch]: String(credential.epoch),
    [CONVERSATION_TOKEN_HEADERS.time]: String(timestamp),
    [CONVERSATION_TOKEN_HEADERS.proof]: await conversationProof(credential.token!, {
      method,
      path: proofPath(path),
      body,
      timestamp,
    }),
  };
}

/**
 * Send one token-authenticated request. Cookies, installation id and CSRF are
 * omitted. A stale epoch is refreshed once; a kicked/expired token is not
 * retried, so the caller can surface the real failure.
 */
export async function conversationFetch<T = unknown>(
  conversationId: string,
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const body = typeof options.body === 'string' ? options.body : null;
  let credential = await credentialOnce(conversationId);
  let headers = await buildHeaders(credential, method, path, body);

  try {
    return await api<T>(path, {
      ...options,
      method,
      headers: { ...(options.headers as Record<string, string> | undefined), ...headers },
      anonymous: true,
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 403 || !String(error.message).includes('TOKEN_EPOCH_STALE')) {
      throw error;
    }
    // Rotation raced this request. Refresh the epoch (and group token, if the
    // metadata update already arrived), then retry exactly once.
    memoryCache.delete(conversationId);
    const stored = await readState(conversationId);
    const token = conversationIsGroup(conversationId)
      ? getMyDeliveryToken(conversationId)
      : stored?.token;
    if (!token) throw error;
    const epoch = await fetchEpoch(conversationId);
    credential = { token, epoch };
    await writeState(conversationId, credential);
    headers = await buildHeaders(credential, method, path, body);
    return api<T>(path, {
      ...options,
      method,
      headers: { ...(options.headers as Record<string, string> | undefined), ...headers },
      anonymous: true,
    });
  }
}

/**
 * Cache the epochs returned by token-only group sync, so the first send/fetch
 * after a reload does not need an account-authenticated epoch lookup.
 */
export async function rememberConversationEpochs(
  entries: Array<{ conversationId: string; epoch: number }>,
): Promise<void> {
  await Promise.all(entries.map(async ({ conversationId, epoch }) => {
    if (!Number.isSafeInteger(epoch) || epoch < 0) return;
    const current = memoryCache.get(conversationId) ?? await readState(conversationId);
    memoryCache.set(conversationId, {
      epoch,
      ...(current?.token ? { token: current.token } : {}),
    });
    try {
      const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
        import('@lib/storage/appKv'),
        import('@lib/keychainDb'),
      ]);
      await (await getKvStore()).put({
        key: stateKey(conversationId),
        value: await encryptValueAtRest(JSON.stringify({
          epoch,
          ...(current?.token ? { token: current.token } : {}),
        })),
      });
    } catch {
      // Memory cache still helps this session.
    }
  }));
}

/** Test seam: drop in-memory credentials without touching sealed storage. */
export function resetConversationAuthForTests(): void {
  memoryCache.clear();
  pending.clear();
}

export const CONVERSATION_PROOF_WINDOW_SECONDS = PROOF_WINDOW_SECONDS;
