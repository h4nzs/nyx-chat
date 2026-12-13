// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import type {
  GroupReceiverRow,
  GroupSenderRow,
  IdentityRow,
  PendingHeaderRow,
  PqDrSessionRecord,
  PreKeyRow,
} from './storage/types';
import { clearAppTable, listAppRows, putAppRows } from './storage/appStorage';
import type { StoryId } from '@nyx/shared';
import { base64UrlToBytes, bytesToBase64Url } from './base64url';
import { pickChainState } from './groupEra';
import { asConversationId, asUserId } from '@nyx/shared';
import type { ConversationId, UserId } from '@nyx/shared';
import type { KeyStore } from './storage/types';

const KEY_PREFIX = {
  session: 'sess:',
  group: 'gkey:',
  ratchet: 'ratchet:',
  skipped: 'skip:',
  groupSkipped: 'gskip:',
  preKey: 'pre:',
  identity: 'id:',
  pendingHeader: 'ph:',
  messageKey: 'mk:',
  groupSender: 'gs:',
  groupReceiver: 'gr:',
  groupParticipants: 'gcp:',
  pqDr: 'pq:',
} as const;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

async function sqliteKeys(): Promise<KeyStore> {
  const { openSqliteKeyStore } = await import('./storage/sqliteMessages');
  return openSqliteKeyStore();
}

async function keyNames(keys: KeyStore, prefix: string): Promise<string[]> {
  return (await keys.keys(prefix)).sort();
}

function encodeJson(value: unknown): Uint8Array {
  return Uint8Array.from(TEXT_ENCODER.encode(JSON.stringify(value)));
}

function decodeJson<T>(value: Uint8Array | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(TEXT_DECODER.decode(value)) as T;
  } catch {
    return undefined;
  }
}

type GroupParticipantsRow = { conversationId: string; userIds: string[] };

async function getGroupSenderRow(conversationId: string): Promise<GroupSenderRow | undefined> {
  const keys = await sqliteKeys();
  return decodeJson<GroupSenderRow>(await keys.get(`${KEY_PREFIX.groupSender}${conversationId}`));
}

async function putGroupSenderRow(row: GroupSenderRow): Promise<void> {
  const keys = await sqliteKeys();
  await keys.put(`${KEY_PREFIX.groupSender}${row.conversationId}`, encodeJson(row));
}

async function getGroupReceiverRow(id: string): Promise<GroupReceiverRow | undefined> {
  const keys = await sqliteKeys();
  return decodeJson<GroupReceiverRow>(await keys.get(`${KEY_PREFIX.groupReceiver}${id}`));
}

async function putGroupReceiverRow(row: GroupReceiverRow): Promise<void> {
  const keys = await sqliteKeys();
  await keys.put(`${KEY_PREFIX.groupReceiver}${row.id}`, encodeJson(row));
}

async function listGroupReceiverRows(prefix: string): Promise<GroupReceiverRow[]> {
  const keys = await sqliteKeys();
  const rows: GroupReceiverRow[] = [];
  for (const name of await keyNames(keys, `${KEY_PREFIX.groupReceiver}${prefix}`)) {
    const row = decodeJson<GroupReceiverRow>(await keys.get(name));
    if (row) rows.push(row);
  }
  return rows;
}

async function deleteGroupReceiverRows(prefix: string): Promise<void> {
  const keys = await sqliteKeys();
  await deleteByPrefix(keys, `${KEY_PREFIX.groupReceiver}${prefix}`);
}

async function deleteByPrefix(keys: KeyStore, prefix: string): Promise<void> {
  for (const name of await keys.keys(prefix)) await keys.delete(name);
}

async function wipeKeychainKeys(keys: KeyStore): Promise<void> {
  for (const prefix of Object.values(KEY_PREFIX)) await deleteByPrefix(keys, prefix);
}

function skippedOrder(name: string): number {
  const match = name.match(/_(\d+)$/);
  return match ? Number(match[1]) : -1;
}

// Sealed at-rest value shape. A bare value without this prefix is not readable.
export const AT_REST_PREFIX = 'ENC1:';

async function getMasterSeedOrUndefined(): Promise<Uint8Array | undefined> {
  const { useAuthStore } = await import('@store/auth');
  return useAuthStore.getState().getMasterSeedIfUnlocked();
}

export async function deriveKtSearchIndexKey(): Promise<Uint8Array> {
  const masterSeed = await getMasterSeedOrUndefined();
  if (!masterSeed) {
    throw new AtRestSealUnavailableError(
      'masterSeed belum tersedia — indeks pencarian KT tidak dapat diturunkan'
    );
  }
  const sodium = await import('@lib/sodiumInitializer').then((m) => m.getSodium());
  const subkey = sodium.crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed);
  if (subkey.length !== 32) {
    throw new AtRestSealUnavailableError('indeks pencarian KT berukuran salah');
  }
  return subkey;
}

export class AtRestSealUnavailableError extends Error {
  constructor (message: string) {
    super(message);
    this.name = 'AtRestSealUnavailableError';
  }
}

export async function encryptValueAtRest(value: string): Promise<string> {
  if (value.startsWith(AT_REST_PREFIX)) return value;
  const masterSeed = await getMasterSeedOrUndefined();
  if (!masterSeed) {
    throw new AtRestSealUnavailableError(
      'masterSeed belum tersedia — nilai tidak disegel dan tidak boleh ditulis plaintext'
    );
  }
  const { worker_encrypt_session_key } = await import('@lib/crypto-worker-proxy');
  const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
  const bytes = await worker_encrypt_session_key(new TextEncoder().encode(value), masterSeed);
  return AT_REST_PREFIX + sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export async function decryptValueAtRest(value: string): Promise<string | null> {
  if (!value.startsWith(AT_REST_PREFIX)) return value;
  try {
    const masterSeed = await getMasterSeedOrUndefined();
    if (!masterSeed) return null;
    const { worker_decrypt_session_key } = await import('@lib/crypto-worker-proxy');
    const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
    const bytes = await worker_decrypt_session_key(
      sodium.from_base64(value.slice(AT_REST_PREFIX.length), sodium.base64_variants.URLSAFE_NO_PADDING),
      masterSeed
    );
    return new TextDecoder().decode(bytes);
  } catch (e) {
    console.warn('[KeychainDB] At-rest decryption failed:', e);
    return null;
  }
}

async function encryptSkippedKeysAtRest(skippedKeys: Record<string, string> | undefined): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!skippedKeys) return out;
  for (const [k, v] of Object.entries(skippedKeys)) {
    out[k] = await encryptValueAtRest(v);
  }
  return out;
}

async function decryptSkippedKeysAtRest(skippedKeys: Record<string, string> | undefined): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!skippedKeys) return out;
  for (const [k, v] of Object.entries(skippedKeys)) {
    const plain = await decryptValueAtRest(v);
    if (plain === null) continue;
    out[k] = plain;
  }
  return out;
}

export interface GroupSenderState {
  conversationId: ConversationId;
  CK: string;
  N: number;
  initialCK?: string;
  chainId?: string;
  metadataKey?: string;
  createdAt?: number;
  messageCount?: number;
  lastActivityTime?: number;
  requiresImmediateRotation?: boolean;
  signingKeyV2?: string;
}

export interface GroupReceiverState {
  id: string;
  conversationId: ConversationId;
  senderId: UserId;
  senderUserId?: string;
  CK: string;
  N: number;
  eraCK?: string;
  chainId?: string;
  metadataKey?: string;
  skippedKeys?: Record<string, string>;
  signingKeyV2?: string;
  senderKeyId?: string;
}

const dbWriteQueue: Promise<unknown> = Promise.resolve();
let queueTail = dbWriteQueue;

async function enqueueWrite<T>(op: () => Promise<T>): Promise<T> {
    const prev = queueTail;
    queueTail = (async () => {
        try {
            await prev;
        } catch (_e) {}
        return op();
    })();
    return queueTail as Promise<T>;
}

export async function closeDatabaseConnection() {
  const { closeSqliteMessages } = await import('./storage/sqliteMessages');
  await closeSqliteMessages().catch(() => {});
}

export async function getGroupSenderState(conversationId: string): Promise<GroupSenderState | null> {
  return enqueueWrite(async () => {
    const record = await getGroupSenderRow(conversationId);
    let ckString = '';
    if (record) {
        const rawCk: unknown = record.state.CK;
        if (typeof rawCk === 'string') {
            ckString = rawCk;
        } else if (rawCk instanceof Uint8Array) {
            const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
            ckString = sodium.to_base64(rawCk, sodium.base64_variants.URLSAFE_NO_PADDING);
        }
    }

    const ckPlain = await decryptValueAtRest(ckString);
    if (ckPlain === null) return null;

    return record ? {
        conversationId: asConversationId(record.conversationId),
        CK: ckPlain,
        N: record.state.N,
        initialCK: record.state.initialCK
            ? (await decryptValueAtRest(record.state.initialCK)) ?? undefined
            : undefined,
        chainId: record.state.chainId,
        metadataKey: record.state.metadataKey
            ? (await decryptValueAtRest(record.state.metadataKey)) ?? undefined
            : undefined,
        createdAt: record.state.createdAt,
        messageCount: record.state.messageCount,
        lastActivityTime: record.state.lastActivityTime,
        requiresImmediateRotation: record.state.requiresImmediateRotation,
        signingKeyV2: record.state.signingKeyV2
    } : null;
  });
}

export async function saveGroupSenderState(state: GroupSenderState): Promise<void> {
  return enqueueWrite(async () => {
      await putGroupSenderRow({
          conversationId: state.conversationId,
          state: {
            CK: await encryptValueAtRest(state.CK),
            N: state.N,
            initialCK: state.initialCK ? await encryptValueAtRest(state.initialCK) : undefined,
            chainId: state.chainId,
            metadataKey: state.metadataKey ? await encryptValueAtRest(state.metadataKey) : undefined,
            createdAt: state.createdAt,
            messageCount: state.messageCount,
            lastActivityTime: state.lastActivityTime,
            requiresImmediateRotation: state.requiresImmediateRotation,
            signingKeyV2: state.signingKeyV2
          }
      });  });
}

export async function getGroupReceiverState(conversationId: string, senderId: string, senderDeviceKey?: string): Promise<GroupReceiverState | null> {
  return enqueueWrite(async () => {
    const record = senderDeviceKey
        ? (await getGroupReceiverRow(`${conversationId}_${senderDeviceKey}`))
          ?? (await getGroupReceiverRow(`${conversationId}_${senderId}_${senderDeviceKey}`))
        : await getGroupReceiverRow(`${conversationId}_${senderId}`);

    let ckString = '';
    if (record) {
        const rawCk: unknown = record.state.CK;
        if (typeof rawCk === 'string') {
            ckString = rawCk;
        } else if (rawCk instanceof Uint8Array) {
            const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
            ckString = sodium.to_base64(rawCk, sodium.base64_variants.URLSAFE_NO_PADDING);
        }
    }

    const ckPlain = await decryptValueAtRest(ckString);
    if (ckPlain === null) return null;

    return record ? {
        id: record.id,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(record.state.senderId || senderId),
        CK: ckPlain,
        N: record.state.N,
        eraCK: record.state.eraCK,
        chainId: record.state.chainId,
        metadataKey: record.state.metadataKey
            ? (await decryptValueAtRest(record.state.metadataKey)) ?? undefined
            : undefined,
        skippedKeys: await decryptSkippedKeysAtRest(record.state.skippedKeys),
        signingKeyV2: record.state.signingKeyV2,
        senderKeyId: record.state.senderKeyId,
        senderUserId: record.state.senderUserId
            ? (await decryptValueAtRest(record.state.senderUserId)) ?? undefined
            : undefined
    } : null;
  });
}

export async function saveGroupReceiverState(state: GroupReceiverState): Promise<void> {
  return enqueueWrite(async () => {
      await putGroupReceiverRow({
          id: state.id,
          state: {
            CK: await encryptValueAtRest(state.CK),
            N: state.N,
            eraCK: state.eraCK,
            chainId: state.chainId,
            metadataKey: state.metadataKey ? await encryptValueAtRest(state.metadataKey) : undefined,
            senderId: state.senderId,
            skippedKeys: await encryptSkippedKeysAtRest(state.skippedKeys),
            signingKeyV2: state.signingKeyV2,
            senderKeyId: state.senderKeyId,
            senderUserId: state.senderUserId ? await encryptValueAtRest(state.senderUserId) : undefined
          }
      });
  });
}

const MAX_ARCHIVED_RECEIVER_STATES = 5;

export async function archiveGroupReceiverState(state: GroupReceiverState): Promise<void> {
  return enqueueWrite(async () => {
    const chainId = state.chainId ?? state.eraCK?.substring(0, 8) ?? state.CK.substring(0, 8);
    const archivedId = `${state.id}#era_${chainId}`;
    const existing = await getGroupReceiverRow(archivedId);
    if (existing) return;

    const prefix = `${state.id.split('#')[0]}#era_`;
    const archived = (await listGroupReceiverRows(prefix))
      .map(r => ({ id: r.id, archivedAt: (r.state as { archivedAt?: number }).archivedAt ?? 0 }))
      .sort((a, b) => a.archivedAt - b.archivedAt);
    while (archived.length >= MAX_ARCHIVED_RECEIVER_STATES) {
      const oldest = archived.shift();
      if (oldest) {
        const keys = await sqliteKeys();
        await keys.delete(`${KEY_PREFIX.groupReceiver}${oldest.id}`);
      }
    }

    await putGroupReceiverRow({
        id: archivedId,
        state: {
          CK: await encryptValueAtRest(state.CK),
          N: state.N,
          eraCK: state.eraCK ?? state.CK,
          chainId,
          metadataKey: state.metadataKey ? await encryptValueAtRest(state.metadataKey) : undefined,
          senderId: state.senderId,
          skippedKeys: await encryptSkippedKeysAtRest(state.skippedKeys),
          signingKeyV2: state.signingKeyV2,
          senderKeyId: state.senderKeyId,
          senderUserId: state.senderUserId ? await encryptValueAtRest(state.senderUserId) : undefined,
          archivedAt: Date.now()
        }
    });
  });
}

export async function storeGroupSkippedKey(conversationId: string, senderId: string, senderDeviceKey: string, n: number, mk: string, keyId?: string): Promise<void> {
    return enqueueWrite(async () => {
        const key = keyId ? `${conversationId}_${senderId}_${senderDeviceKey}_${keyId}_${n}` : `${conversationId}_${senderId}_${senderDeviceKey}_${n}`;
        const MAX_SKIPPED_KEYS = 200;
        const keys = await sqliteKeys();
        const names = await keys.keys(`${KEY_PREFIX.groupSkipped}${conversationId}_`);
        if (names.length >= MAX_SKIPPED_KEYS) {
            const oldest = names.sort((a, b) => skippedOrder(a) - skippedOrder(b))
                .slice(0, names.length - MAX_SKIPPED_KEYS + 1);
            for (const name of oldest) await keys.delete(name);
        }
        await keys.put(`${KEY_PREFIX.groupSkipped}${key}`, Uint8Array.from(TEXT_ENCODER.encode(await encryptValueAtRest(mk))));
    });
}

export async function getGroupSkippedKey(conversationId: string, senderId: string, senderDeviceKey: string | undefined, n: number, keyId?: string): Promise<string | null> {
    return enqueueWrite(async () => {
        const keys = await sqliteKeys();
        if (senderDeviceKey && senderDeviceKey !== 'undefined') {
            const key = keyId ? `${conversationId}_${senderId}_${senderDeviceKey}_${keyId}_${n}` : `${conversationId}_${senderId}_${senderDeviceKey}_${n}`;
            const record = await keys.get(`${KEY_PREFIX.groupSkipped}${key}`);
            if (record) return decryptValueAtRest(TEXT_DECODER.decode(record));
            if (keyId) {
                const fallbackKey = `${conversationId}_${senderId}_${senderDeviceKey}_${n}`;
                const fallbackRecord = await keys.get(`${KEY_PREFIX.groupSkipped}${fallbackKey}`);
                if (fallbackRecord) return decryptValueAtRest(TEXT_DECODER.decode(fallbackRecord));
            }

            return null;
        }

        const prefix = `${KEY_PREFIX.groupSkipped}${conversationId}_${senderId}_`;
        for (const name of await keyNames(keys, prefix)) {
            if (!name.endsWith(`_${n}`)) continue;
            const record = await keys.get(name);
            if (record) return decryptValueAtRest(TEXT_DECODER.decode(record));
        }
        return null;
    });
}

export async function deleteGroupSkippedKey(conversationId: string, senderId: string, senderDeviceKey: string | undefined, n: number): Promise<void> {
    return enqueueWrite(async () => {
        const keys = await sqliteKeys();
        if (senderDeviceKey && senderDeviceKey !== 'undefined') {
            await keys.delete(`${KEY_PREFIX.groupSkipped}${conversationId}_${senderId}_${senderDeviceKey}_${n}`);
            return;
        }

        const prefix = `${KEY_PREFIX.groupSkipped}${conversationId}_${senderId}_`;
        for (const name of await keyNames(keys, prefix)) {
            if (name.endsWith(`_${n}`)) await keys.delete(name);
        }
    });
}

export async function deleteGroupStates(conversationId: string): Promise<void> {
  await enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.groupSender}${conversationId}`);
      await deleteGroupReceiverRows(`${conversationId}_`);
      await deleteByPrefix(keys, `${KEY_PREFIX.groupSkipped}${conversationId}_`);
  });
}

export async function deleteGroupSenderState(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.groupSender}${conversationId}`);
  });
}

export async function deleteGroupReceiverState(id: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.groupReceiver}${id}`);
  });
}

export async function clearIdentitySessions(): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await deleteByPrefix(keys, KEY_PREFIX.session);
      await deleteByPrefix(keys, KEY_PREFIX.ratchet);
      await deleteByPrefix(keys, KEY_PREFIX.groupSender);
  });
}

type StoredPreKey = Omit<PreKeyRow, 'encryptedPrivateKey'> & { encryptedPrivateKey: string };

async function getPendingHeaderRow(conversationId: string): Promise<PendingHeaderRow | undefined> {
  const keys = await sqliteKeys();
  return decodeJson<PendingHeaderRow>(await keys.get(`${KEY_PREFIX.pendingHeader}${conversationId}`));
}

export async function storePendingHeader(conversationId: string, header: Record<string, unknown>): Promise<void> {
  return enqueueWrite(async () => {
      const row = { conversationId: conversationId as ConversationId, header };
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.pendingHeader}${conversationId}`, encodeJson(row));
  });
}

export async function getPendingHeader(conversationId: string): Promise<Record<string, unknown> | null> {
  const record = await getPendingHeaderRow(conversationId);
  return record ? record.header : null;
}

export async function deletePendingHeader(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.pendingHeader}${conversationId}`);
  });
}

export async function storeOneTimePreKey(keyId: number, encryptedPrivateKey: Uint8Array, pqPublicKey?: string): Promise<void> {
  return enqueueWrite(async () => {
      try {
          const keys = await sqliteKeys();
          const row: StoredPreKey = {
              keyId: Number(keyId),
              pqPublicKey,
              encryptedPrivateKey: bytesToBase64Url(encryptedPrivateKey),
          };
          await keys.put(`${KEY_PREFIX.preKey}${keyId}`, encodeJson(row));
      } catch (err) {
          console.error(`[KeychainDB] CRITICAL: Failed to save OneTimePreKey ${keyId}`, err);
          throw err;
      }
  });
}

export async function getOneTimePreKey(keyId: number): Promise<Uint8Array | null> {
  const keys = await sqliteKeys();
  const row = decodeJson<StoredPreKey>(await keys.get(`${KEY_PREFIX.preKey}${keyId}`));
  return row ? base64UrlToBytes(row.encryptedPrivateKey) : null;
}

export async function deleteOneTimePreKey(keyId: number): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.preKey}${keyId}`);
  });
}

export async function getLastOtpkId(): Promise<number> {
  const keys = await sqliteKeys();
  let max = 0;
  for (const name of await keys.keys(KEY_PREFIX.preKey)) {
      const id = Number(name.slice(KEY_PREFIX.preKey.length));
      if (Number.isFinite(id) && id > max) max = id;
  }
  return max;
}

export async function addSessionKey(
  conversationId: string,
  sessionId: string,
  key: Uint8Array
): Promise<void> {
  return enqueueWrite(async () => {
      const storageKey = `${conversationId}_${sessionId}`;
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.session}${storageKey}`, key);
  });
}

export async function getSessionKey(
  conversationId: string,
  sessionId: string
): Promise<Uint8Array | null> {
  const storageKey = `${conversationId}_${sessionId}`;
  const keys = await sqliteKeys();
  return (await keys.get(`${KEY_PREFIX.session}${storageKey}`)) ?? null;
}

export async function listSessionKeys(
  conversationId: string
): Promise<Array<{ sessionId: string; key: Uint8Array }>> {
  const prefix = `${KEY_PREFIX.session}${conversationId}_`;
  const keys = await sqliteKeys();
  const rows: Array<{ sessionId: string; key: Uint8Array }> = [];
  for (const name of await keys.keys(prefix)) {
    const key = await keys.get(name);
    if (key) rows.push({ sessionId: name.slice(prefix.length), key });
  }
  return rows;
}

export async function getLatestSessionKey(
  conversationId: string
): Promise<{ sessionId: string; key: Uint8Array } | null> {
  const keys = await sqliteKeys();
  const prefix = `${KEY_PREFIX.session}${conversationId}_`;
  const names = await keyNames(keys, prefix);
  const name = names[names.length - 1];
  if (!name) return null;
  const key = await keys.get(name);
  return key ? { sessionId: name.slice(prefix.length), key } : null;
}

export async function storeGroupKey(conversationId: string, key: Uint8Array): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.group}${conversationId}`, key);
  });
}

export async function getGroupKey(conversationId: string): Promise<Uint8Array | null> {
  const keys = await sqliteKeys();
  return (await keys.get(`${KEY_PREFIX.group}${conversationId}`)) ?? null;
}

export async function receiveGroupKey(conversationId: string, key: Uint8Array): Promise<void> {
  return storeGroupKey(conversationId, key);
}

export async function deleteGroupKey(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.group}${conversationId}`);
  });
}

export const RATCHET_ARCHIVE_SLOTS = 3;

export function ratchetArchiveIds(conversationId: string): string[] {
  return Array.from(
    { length: RATCHET_ARCHIVE_SLOTS },
    (_, i) => `${conversationId}#archived_${i}`
  );
}

export async function storeRatchetSession(conversationId: string, encryptedState: Uint8Array): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      const main = `${KEY_PREFIX.ratchet}${conversationId}`;
      const ids = ratchetArchiveIds(conversationId).map(id => `${KEY_PREFIX.ratchet}${id}`);
      const existing = await keys.get(main);
      if (existing) {
          for (let i = ids.length - 1; i > 0; i--) {
              const older = await keys.get(ids[i - 1]!);
              if (older) await keys.put(ids[i]!, older);
          }
          await keys.put(ids[0]!, existing);
          await keys.delete(`${KEY_PREFIX.ratchet}${conversationId}#archived`);
      }
      await keys.put(main, encryptedState);
  });
}

export async function getRatchetSession(conversationId: string): Promise<Uint8Array | null> {
  const keys = await sqliteKeys();
  return (await keys.get(`${KEY_PREFIX.ratchet}${conversationId}`)) ?? null;
}

export async function getArchivedRatchetSessions(conversationId: string): Promise<Uint8Array[]> {
  const ids = ratchetArchiveIds(conversationId);
  const keys = await sqliteKeys();
  const states: Uint8Array[] = [];
  for (const id of [...ids, `${conversationId}#archived`]) {
      const state = await keys.get(`${KEY_PREFIX.ratchet}${id}`);
      if (state) states.push(state);
  }
  return states;
}

export async function storeSkippedKey(headerKey: string, encryptedKey: Uint8Array): Promise<void> {
  return enqueueWrite(async () => {
      const convId = headerKey.split('_').slice(0, 2).join('_');
      const MAX_SKIPPED_DR = 200;
      const keys = await sqliteKeys();
      const prefix = `${KEY_PREFIX.skipped}${convId}_`;
      const names = await keys.keys(prefix);
      if (names.length >= MAX_SKIPPED_DR) {
          const oldest = names.sort((a, b) => skippedOrder(a) - skippedOrder(b))
              .slice(0, names.length - MAX_SKIPPED_DR + 1);
          for (const name of oldest) await keys.delete(name);
      }
      await keys.put(`${KEY_PREFIX.skipped}${headerKey}`, encryptedKey);
  });
}

export async function getSkippedKey(headerKey: string): Promise<Uint8Array | null> {
  const keys = await sqliteKeys();
  return (await keys.get(`${KEY_PREFIX.skipped}${headerKey}`)) ?? null;
}

export async function deleteSkippedKey(_headerKey: string): Promise<void> {
  return Promise.resolve();
}

export async function deleteRatchetSession(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      for (const id of [conversationId, ...ratchetArchiveIds(conversationId), `${conversationId}#archived`]) {
          await keys.delete(`${KEY_PREFIX.ratchet}${id}`);
      }
  });
}

export async function deleteSessionKeys(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await deleteByPrefix(keys, `${KEY_PREFIX.session}${conversationId}_`);
  });
}

export async function deleteGroupReceiverStates(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
     const keys = await sqliteKeys();
     await deleteGroupReceiverRows(`${conversationId}_`);
     await deleteByPrefix(keys, `${KEY_PREFIX.groupSkipped}${conversationId}_`);
  });
}

export async function storeMessageKey(messageId: string, encryptedMk: Uint8Array): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.messageKey}${messageId}`, encryptedMk);
  });
}

export async function getMessageKey(messageId: string): Promise<Uint8Array | null> {
  const keys = await sqliteKeys();
  return (await keys.get(`${KEY_PREFIX.messageKey}${messageId}`)) ?? null;
}

export async function deleteMessageKey(messageId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.messageKey}${messageId}`);
  });
}

export async function deleteConversationKeychain(conversationId: string): Promise<void> {
  await Promise.all([
    deleteSessionKeys(conversationId),
    deleteGroupKey(conversationId),
    deleteRatchetSession(conversationId),
    deletePendingHeader(conversationId),
    deleteGroupSenderState(conversationId),
    deleteGroupReceiverStates(conversationId)
  ]);
}

async function getIdentityRow(userId: string): Promise<IdentityRow | undefined> {
  const keys = await sqliteKeys();
  return decodeJson<IdentityRow>(await keys.get(`${KEY_PREFIX.identity}${userId}`));
}

async function putIdentityRow(userId: string, key: string): Promise<void> {
  const row = { userId: userId as UserId, key };
  const keys = await sqliteKeys();
  await keys.put(`${KEY_PREFIX.identity}${userId}`, encodeJson(row));
}

export async function saveProfileKey(userId: string, keyB64: string): Promise<void> {
  return enqueueWrite(async () => {
      await putIdentityRow(userId, keyB64);
  });
}

export async function getProfileKey(userId: string): Promise<string | undefined> {
  const record = await getIdentityRow(userId);
  return record?.key;
}

export async function clearIdentityKeys(): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await deleteByPrefix(keys, KEY_PREFIX.identity);
  });
}

export async function putPqDrSessionRow(row: PqDrSessionRecord): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.pqDr}${row.id}`, encodeJson(row));
  });
}

export async function getPqDrSessionRow(id: string): Promise<PqDrSessionRecord | undefined> {
  const keys = await sqliteKeys();
  return decodeJson<PqDrSessionRecord>(await keys.get(`${KEY_PREFIX.pqDr}${id}`));
}

export async function listPqDrSessionRows(conversationId?: string): Promise<PqDrSessionRecord[]> {
  const keys = await sqliteKeys();
  const rows: PqDrSessionRecord[] = [];
  for (const name of await keyNames(keys, KEY_PREFIX.pqDr)) {
      const row = decodeJson<PqDrSessionRecord>(await keys.get(name));
      if (row && (!conversationId || row.conversationId === conversationId)) rows.push(row);
  }
  return rows;
}

export async function deletePqDrSessionRow(id: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      await keys.delete(`${KEY_PREFIX.pqDr}${id}`);
  });
}

export async function deletePqDrSessionRows(conversationId: string): Promise<void> {
  return enqueueWrite(async () => {
      const keys = await sqliteKeys();
      for (const name of await keyNames(keys, KEY_PREFIX.pqDr)) {
          const row = decodeJson<PqDrSessionRecord>(await keys.get(name));
          if (row?.conversationId === conversationId) await keys.delete(name);
      }
  });
}

export async function clearAllKeys(): Promise<void> {
  return enqueueWrite(async () => {
      const { resetSqliteMessages, closeSqliteMessages } = await import('./storage/sqliteMessages');
      await resetSqliteMessages().catch(() => {});
      const keys = await sqliteKeys();
      await wipeKeychainKeys(keys).catch(() => {});
      const kv = await import('./storage/appKv')
        .then((m) => m.getKvStore())
        .catch(() => null);
      if (kv) await kv.clear().catch(() => {});
      await import('./storage/dbKey')
        .then((m) => m.clearSqliteMessagesKey())
        .catch(() => {});
      await closeSqliteMessages().catch(() => {});
      await Promise.all([
          clearAppTable('storyKeys'),
          clearAppTable('offlineQueue'),
          clearAppTable('conversations'),
          clearAppTable('profileCache'),
      ]);
  });
}

export async function migrateKeychainAtRestEncryption(): Promise<void> {
  return enqueueWrite(async () => {
    const masterSeed = await getMasterSeedOrUndefined();
    if (!masterSeed) return;

    const keys = await sqliteKeys();

    for (const name of await keyNames(keys, KEY_PREFIX.groupSender)) {
      const row = decodeJson<GroupSenderRow>(await keys.get(name));
      if (!row?.state) continue;
      const state = row.state as unknown as Record<string, unknown>;
      const rawCk = state.CK;
      const rawInitialCk = state.initialCK;
      const needsCk = typeof rawCk === 'string' && !rawCk.startsWith(AT_REST_PREFIX);
      const needsInitialCk = typeof rawInitialCk === 'string' && !rawInitialCk.startsWith(AT_REST_PREFIX);
      if (!needsCk && !needsInitialCk) continue;
      await keys.put(name, encodeJson({
        ...row,
        state: {
          ...state,
          CK: needsCk ? await encryptValueAtRest(rawCk as string) : state.CK,
          initialCK: needsInitialCk ? await encryptValueAtRest(rawInitialCk as string) : state.initialCK,
        },
      }));
    }

    for (const name of await keyNames(keys, KEY_PREFIX.groupReceiver)) {
      const row = decodeJson<GroupReceiverRow>(await keys.get(name));
      if (!row?.state) continue;
      const state = row.state as unknown as Record<string, unknown>;
      const rawCk = state.CK;
      const needsCk = typeof rawCk === 'string' && !rawCk.startsWith(AT_REST_PREFIX);
      const skipped = (state.skippedKeys ?? {}) as Record<string, string>;
      const needsSkipped = Object.values(skipped).some(
        (value) => typeof value === 'string' && !value.startsWith(AT_REST_PREFIX),
      );
      if (!needsCk && !needsSkipped) continue;
      await keys.put(name, encodeJson({
        ...row,
        state: {
          ...state,
          CK: needsCk ? await encryptValueAtRest(rawCk as string) : state.CK,
          skippedKeys: needsSkipped ? await encryptSkippedKeysAtRest(skipped) : state.skippedKeys,
        },
      }));
    }

    for (const name of await keyNames(keys, KEY_PREFIX.groupSkipped)) {
      const stored = await keys.get(name);
      if (!stored) continue;
      const raw = TEXT_DECODER.decode(stored);
      if (raw.startsWith(AT_REST_PREFIX)) continue;
      await keys.put(name, Uint8Array.from(TEXT_ENCODER.encode(await encryptValueAtRest(raw))));
    }

    const storyRecords = await listAppRows<{ storyId: StoryId; key: string }>('storyKeys');
    const sealedStoryKeys: Array<{ storyId: StoryId; key: string }> = [];
    for (const r of storyRecords) {
      if (!r.key.startsWith(AT_REST_PREFIX)) {
        sealedStoryKeys.push({ storyId: r.storyId, key: await encryptValueAtRest(r.key) });
      }
    }
    if (sealedStoryKeys.length > 0) await putAppRows('storyKeys', sealedStoryKeys);
  });
}

export async function saveCachedGroupParticipants(conversationId: string, userIds: string[]): Promise<void> {
  return enqueueWrite(async () => {
      const row: GroupParticipantsRow = { conversationId, userIds };
      const keys = await sqliteKeys();
      await keys.put(`${KEY_PREFIX.groupParticipants}${conversationId}`, encodeJson(row));
  });
}

export async function getCachedGroupParticipants(conversationId: string): Promise<string[] | null> {
  const keys = await sqliteKeys();
  const row = decodeJson<GroupParticipantsRow>(await keys.get(`${KEY_PREFIX.groupParticipants}${conversationId}`));
  return row ? row.userIds : null;
}

export async function listCachedGroupParticipants(): Promise<
  Array<{ conversationId: string; userIds: string[] }>
> {
  const keys = await sqliteKeys();
  const rows: GroupParticipantsRow[] = [];
  for (const name of await keyNames(keys, KEY_PREFIX.groupParticipants)) {
      const row = decodeJson<GroupParticipantsRow>(await keys.get(name));
      if (row) rows.push(row);
  }
  return rows;
}

export async function listGroupReceiverStates(
  conversationId: string
): Promise<Array<GroupReceiverState & { archivedAt?: number }>> {
  return enqueueWrite(async () => {
    const records = await listGroupReceiverRows(`${conversationId}_`);
    const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
    const out: Array<GroupReceiverState & { archivedAt?: number }> = [];

    for (const record of records) {
      const rawCk: unknown = record.state.CK;
      const ckString = typeof rawCk === 'string'
        ? rawCk
        : rawCk instanceof Uint8Array
          ? sodium.to_base64(rawCk, sodium.base64_variants.URLSAFE_NO_PADDING)
          : '';
      const ckPlain = await decryptValueAtRest(ckString);
      if (ckPlain === null) continue;

      out.push({
        id: record.id,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(record.state.senderId || ''),
        CK: ckPlain,
        N: record.state.N,
        eraCK: record.state.eraCK,
        chainId: record.state.chainId,
        metadataKey: record.state.metadataKey
            ? (await decryptValueAtRest(record.state.metadataKey)) ?? undefined
            : undefined,
        skippedKeys: await decryptSkippedKeysAtRest(record.state.skippedKeys ?? {}),
        signingKeyV2: record.state.signingKeyV2,
        senderKeyId: record.state.senderKeyId,
        senderUserId: record.state.senderUserId
            ? (await decryptValueAtRest(record.state.senderUserId)) ?? undefined
            : undefined,
        archivedAt: (record.state as { archivedAt?: number }).archivedAt
      });
    }
    return out;
  });
}

export async function findGroupReceiverState(
  conversationId: string,
  ref: { chainId?: string },
  senderId?: string,
  senderDeviceKey?: string
): Promise<GroupReceiverState | null> {
  const all = await listGroupReceiverStates(conversationId);
  const forDevice = senderDeviceKey
    ? all.filter(s => s.id.includes(senderDeviceKey))
    : all;

  const picked = pickChainState(forDevice.length > 0 ? forDevice : all, ref);
  if (picked) return picked;

  if (senderDeviceKey || senderId) {
    return getGroupReceiverState(conversationId, senderId ?? '', senderDeviceKey);
  }
  return null;
}

