// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [PQ v4 Fase 1.5 — AUDIT 2026-10-20] Regression guard for the class of bug
 * where "crypto fields silently disappear in the persistence layer".
 *
 * `keychainDb` stores the group ratchet state with a field-by-field mapper.
 * `signingKeyV2`/`senderKeyId` were once missing from that list, so the ML-DSA
 * verification key bound at distribution time was lost on every state read →
 * `sigV:2` group messages/metadata failed with "Missing sender signing key v2".
 * These tests lock the full round-trip for the receiver AND sender state
 * (including the multi-era archive), plus the v5 verified `senderUserId`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = { id?: string; conversationId?: string; state: Record<string, unknown> };

const { keyRows, keyStore } = vi.hoisted(() => {
  const keyRows = new Map<string, Uint8Array>();
  const keyStore = {
    get: async (key: string) => keyRows.get(key),
    put: async (key: string, value: Uint8Array) => { keyRows.set(key, value); },
    delete: async (key: string) => { keyRows.delete(key); },
    keys: async (prefix?: string) => [...keyRows.keys()].filter((key) => !prefix || key.startsWith(prefix)),
    clear: async () => { keyRows.clear(); },
  };
  return { keyRows, keyStore };
});

// `keychainDb` writes straight to the SQLite KeyStore; there is no Dexie path.
vi.mock('../storage/sqliteMessages', () => ({
  openSqliteKeyStore: async () => keyStore,
}));

// [audit D7] At-rest writes are fail-closed: without a masterSeed
// `encryptValueAtRest` THROWS (values used to be stored in plaintext). This test
// therefore supplies a seed and a crypto stub so the field mapper is exercised
// on the real path.
vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({ getMasterSeedIfUnlocked: () => new Uint8Array(32).fill(3) }),
  },
}));

vi.mock('@lib/crypto-worker-proxy', () => ({
  // Symmetric: seal reverses the bytes, open reverses them back → easy round-trip.
  worker_encrypt_session_key: async (bytes: Uint8Array) => bytes.slice().reverse(),
  worker_decrypt_session_key: async (bytes: Uint8Array) => bytes.slice().reverse(),
}));

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: async () => ({
    // The test environment has no 'base64url'; the URL-safe form is built manually.
    to_base64: (bytes: Uint8Array) =>
      Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
    from_base64: (value: string) =>
      new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    base64_variants: { URLSAFE_NO_PADDING: 1 },
  }),
}));

import {
  saveGroupReceiverState,
  getGroupReceiverState,
  listGroupReceiverStates,
  archiveGroupReceiverState,
  saveGroupSenderState,
  getGroupSenderState,
} from '../keychainDb';

const CONV = '11111111-2222-4333-8444-555555555555';
const SENDER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const RECEIVER_STATE = {
  id: `${CONV}_device-key`,
  conversationId: CONV,
  senderId: SENDER,
  CK: 'chain-key-b64',
  N: 3,
  eraCK: 'era-ck-b64',
  chainId: 'era-chain',
  metadataKey: 'meta-key-b64',
  skippedKeys: { '1': 'mk-one', '2': 'mk-two' },
  signingKeyV2: 'ml-dsa-65-pub-b64',
  senderKeyId: 'sender-key-id-b64',
  senderUserId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
} as const;

const SENDER_STATE = {
  conversationId: CONV,
  CK: 'my-chain-key-b64',
  N: 7,
  initialCK: 'my-initial-ck-b64',
  chainId: 'my-era-chain',
  metadataKey: 'my-meta-key-b64',
  createdAt: 1_700_000_000_000,
  messageCount: 7,
  lastActivityTime: 1_700_000_100_000,
  requiresImmediateRotation: false,
  signingKeyV2: 'my-ml-dsa-65-pub-b64',
} as const;

beforeEach(() => {
  keyRows.clear();
});

describe('GroupReceiverState persistence', () => {
  it('round-trip keeps signingKeyV2, senderKeyId and the verified senderUserId', async () => {
    await saveGroupReceiverState(RECEIVER_STATE as never);
    const loaded = await getGroupReceiverState(CONV, SENDER, 'device-key');

    expect(loaded).not.toBeNull();
    expect(loaded!.signingKeyV2).toBe(RECEIVER_STATE.signingKeyV2);
    expect(loaded!.senderKeyId).toBe(RECEIVER_STATE.senderKeyId);
    expect(loaded!.senderUserId).toBe(RECEIVER_STATE.senderUserId);
  });

  it('round-trip keeps every ratchet field and verification key', async () => {
    await saveGroupReceiverState(RECEIVER_STATE as never);
    const loaded = await getGroupReceiverState(CONV, SENDER, 'device-key');

    expect(loaded).toMatchObject({
      id: RECEIVER_STATE.id,
      conversationId: CONV,
      senderId: SENDER,
      senderUserId: RECEIVER_STATE.senderUserId,
      CK: RECEIVER_STATE.CK,
      N: RECEIVER_STATE.N,
      eraCK: RECEIVER_STATE.eraCK,
      chainId: RECEIVER_STATE.chainId,
      metadataKey: RECEIVER_STATE.metadataKey,
      skippedKeys: RECEIVER_STATE.skippedKeys,
      signingKeyV2: RECEIVER_STATE.signingKeyV2,
      senderKeyId: RECEIVER_STATE.senderKeyId,
    });
  });

  it('listGroupReceiverStates also carries the v2 keys (era routing path)', async () => {
    await saveGroupReceiverState(RECEIVER_STATE as never);
    const all = await listGroupReceiverStates(CONV);

    expect(all).toHaveLength(1);
    expect(all[0]!.signingKeyV2).toBe(RECEIVER_STATE.signingKeyV2);
    expect(all[0]!.senderKeyId).toBe(RECEIVER_STATE.senderKeyId);
    expect(all[0]!.senderUserId).toBe(RECEIVER_STATE.senderUserId);
  });

  it('stored values are really sealed (not plaintext) — [audit D7]', async () => {
    await saveGroupReceiverState(RECEIVER_STATE as never);
    const row = JSON.parse(new TextDecoder().decode(keyRows.get(`gr:${RECEIVER_STATE.id}`)!)) as Row;
    const state = row.state as Record<string, unknown>;

    expect(String(state.CK).startsWith('ENC1:')).toBe(true);
    expect(String(state.CK)).not.toContain(RECEIVER_STATE.CK);
    expect(String(state.metadataKey).startsWith('ENC1:')).toBe(true);
    // The real account id is identity-shaped, so it is sealed too.
    expect(String(state.senderUserId).startsWith('ENC1:')).toBe(true);
    expect(String(state.senderUserId)).not.toContain(RECEIVER_STATE.senderUserId);
  });

  it('archiveGroupReceiverState keeps the v2 keys and the verified account', async () => {
    await saveGroupReceiverState(RECEIVER_STATE as never);
    const active = await getGroupReceiverState(CONV, SENDER, 'device-key');
    await archiveGroupReceiverState(active!);

    const all = await listGroupReceiverStates(CONV);
    const archived = all.find(s => s.id.includes('#era_'));
    expect(archived).toBeDefined();
    expect(archived!.signingKeyV2).toBe(RECEIVER_STATE.signingKeyV2);
    expect(archived!.senderKeyId).toBe(RECEIVER_STATE.senderKeyId);
    expect(archived!.senderUserId).toBe(RECEIVER_STATE.senderUserId);
  });
});

describe('GroupSenderState persistence', () => {
  it('round-trip keeps signingKeyV2', async () => {
    await saveGroupSenderState(SENDER_STATE as never);
    const loaded = await getGroupSenderState(CONV);

    expect(loaded).not.toBeNull();
    expect(loaded!.signingKeyV2).toBe(SENDER_STATE.signingKeyV2);
  });

  it('round-trip keeps every sender ratchet field', async () => {
    await saveGroupSenderState(SENDER_STATE as never);
    const loaded = await getGroupSenderState(CONV);

    expect(loaded).toMatchObject({
      conversationId: CONV,
      CK: SENDER_STATE.CK,
      N: SENDER_STATE.N,
      initialCK: SENDER_STATE.initialCK,
      chainId: SENDER_STATE.chainId,
      metadataKey: SENDER_STATE.metadataKey,
      createdAt: SENDER_STATE.createdAt,
      messageCount: SENDER_STATE.messageCount,
      lastActivityTime: SENDER_STATE.lastActivityTime,
      requiresImmediateRotation: SENDER_STATE.requiresImmediateRotation,
      signingKeyV2: SENDER_STATE.signingKeyV2,
    });
  });
});
