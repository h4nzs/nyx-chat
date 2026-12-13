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
import { ohttpFetch, ohttpServerAvailable } from './ohttpClient';
import { deriveConversationToken, getMyDeliveryToken } from './groupPseudonyms';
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
/** Groups whose membership row this session already proved to the server. */
const enrolledGroups = new Set<string>();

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

/**
 * [docs/44 §44.16.9] Tell the server that THIS account holds the group token it
 * received in the encrypted metadata. Only an account-authenticated call can do
 * that; the inviter also knows the token, so a bare token request proves
 * nothing. Best-effort: a failure leaves the row an unverified delivery address
 * and is retried on the next session, and it never blocks reading the chat.
 */
async function enrollGroupToken(conversationId: string, token: string): Promise<boolean> {
  try {
    await enrollOwnToken(conversationId, token);
    return true;
  } catch (error) {
    console.warn('[ConversationAuth] group token enrollment failed:', error);
    return false;
  }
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
    if (!enrolledGroups.has(conversationId) && await enrollGroupToken(conversationId, token)) {
      enrolledGroups.add(conversationId);
    }
    const epoch = epochHint ?? await fetchEpoch(conversationId);
    // The token belongs to encrypted metadata. Persist only the epoch; keeping
    // a second copy of the bearer secret here would also go stale on rotation.
    await writeState(conversationId, { epoch });
    return { token, epoch };
  }

  // 1:1: the token is derived from the account master seed, so every device of
  // this account derives the same value and enrollment is idempotent. A stored
  // token that differs (random token from an older build) is replaced.
  let token: string;
  try {
    token = await deriveConversationToken(conversationId);
  } catch (error) {
    // The vault is still locked (first paint after a reload). Keep using the
    // sealed token until unlock; a token the server no longer knows is fixed by
    // the 401 re-enroll path below.
    if (!stored?.token) throw error;
    return { token: stored.token, epoch: epochHint ?? await fetchEpoch(conversationId) };
  }
  if (stored?.token === token) {
    return { token, epoch: epochHint ?? await fetchEpoch(conversationId) };
  }
  // First enrollment: one account-authenticated request, then the token is
  // sealed and every later request is anonymous.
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
 * [docs/44 H] Fetch one conversation's encrypted metadata without the account
 * JWT. The route returns no participant roster; the client already owns it.
 *
 * There is no JWT fallback. A device obtains the group token from the encrypted
 * metadata it already holds (conversation event, link history or `.nyxbak`); if
 * that blob is missing, the refresh fails closed instead of teaching the server
 * which account is opening which conversation.
 */
export async function fetchConversationMetadata<T = unknown>(conversationId: string): Promise<T> {
  return conversationFetch<T>(
    conversationId,
    `/api/conversations/${encodeURIComponent(conversationId)}/metadata`,
  );
}

export interface ConversationFetchOptions extends ApiRequestOptions {
  /**
   * Route this request through OHTTP when the build enables it. The
   * conversation token is already inside the envelope; no account OHTTP bearer
   * is added (`withToken: false`).
   */
  viaOhttp?: boolean;
}

async function ohttpJson<T>(path: string, method: string, headers: Record<string, string>, body: string | null): Promise<T> {
  const result = await ohttpFetch(path, {
    method,
    headers: Object.entries(headers),
    body: body ? new TextEncoder().encode(body) : undefined,
    withToken: false,
  });
  const text = new TextDecoder().decode(result.body);
  if (result.status >= 400) throw new ApiError(result.status, text || `HTTP ${result.status}`);
  return (text ? JSON.parse(text) : null) as T;
}

/**
 * Send one token-authenticated request. Cookies, installation id and CSRF are
 * omitted. A stale epoch is refreshed once (and a 1:1 token is re-enrolled once
 * when the server no longer knows it); a group token the account cannot
 * re-enroll is not retried, so the caller can surface the real failure.
 */
export async function conversationFetch<T = unknown>(
  conversationId: string,
  path: string,
  options: ConversationFetchOptions = {},
): Promise<T> {
  const { viaOhttp, ...requestOptions } = options;
  const method = (requestOptions.method ?? 'GET').toUpperCase();
  const body = typeof requestOptions.body === 'string' ? requestOptions.body : null;
  let credential = await credentialOnce(conversationId);
  let headers = await buildHeaders(credential, method, path, body);

  try {
    if (viaOhttp === true && await ohttpServerAvailable()) {
      return await ohttpJson<T>(path, method, headers, body);
    }
    return await api<T>(path, {
      ...requestOptions,
      method,
      headers: { ...(requestOptions.headers as Record<string, string> | undefined), ...headers },
      anonymous: true,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const staleEpoch = error.status === 403 && String(error.message).includes('TOKEN_EPOCH_STALE');
    // A 1:1 membership row expires after 7 days; re-enrolling the derived token
    // refreshes `expiresAt` without touching the epoch. Groups keep failing
    // closed because their token is metadata-issued, not account-derived.
    const expiredToken = error.status === 403 && String(error.message).includes('TOKEN_EXPIRED');
    const unknownToken = error.status === 401;
    if (!staleEpoch && !unknownToken && !expiredToken) throw error;

    memoryCache.delete(conversationId);
    const isGroup = conversationIsGroup(conversationId) === true;
    // A group token is creator-issued inside the metadata; the account can only
    // fix its epoch, never re-mint the token.
    if (isGroup && !staleEpoch) throw error;

    let token: string;
    let epoch: number;
    if (isGroup) {
      const groupToken = getMyDeliveryToken(conversationId);
      if (!groupToken) throw error;
      token = groupToken;
      epoch = await fetchEpoch(conversationId);
    } else {
      token = await deriveConversationToken(conversationId);
      // 401 = the row no longer knows this (derived) token; an expired row is
      // refreshed the same way. Enrollment is idempotent because every device
      // derives the same value.
      epoch = unknownToken || expiredToken
        ? await enrollOwnToken(conversationId, token)
        : await fetchEpoch(conversationId);
    }
    credential = { token, epoch };
    // Groups re-read the token from metadata, so do not persist a second copy.
    await writeState(conversationId, isGroup ? { epoch } : credential);
    headers = await buildHeaders(credential, method, path, body);
    if (viaOhttp === true && await ohttpServerAvailable()) {
      return await ohttpJson<T>(path, method, headers, body);
    }
    return api<T>(path, {
      ...requestOptions,
      method,
      headers: { ...(requestOptions.headers as Record<string, string> | undefined), ...headers },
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
    // These entries come from anonymous group sync; the token lives in the
    // encrypted metadata, not in this store.
    memoryCache.set(conversationId, { epoch });
    try {
      const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
        import('@lib/storage/appKv'),
        import('@lib/keychainDb'),
      ]);
      await (await getKvStore()).put({
        key: stateKey(conversationId),
        value: await encryptValueAtRest(JSON.stringify({ epoch })),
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
  enrolledGroups.clear();
}

export const CONVERSATION_PROOF_WINDOW_SECONDS = PROOF_WINDOW_SECONDS;
