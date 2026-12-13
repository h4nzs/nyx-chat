// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { BACKUP_SALT_BYTES, libsodiumBackupCrypto } from './backupFormat';
import { libsodiumBackupValueCodec } from './backupPayload';
import { createFramedBackup, type BackupStore, type CreateBackupReport } from './backupRestore';
import { getSodium } from './sodiumInitializer';
import { getAllContacts } from './contactStore';
import { listCachedGroupParticipants } from './keychainDb';
import { shadowVault } from './shadowVaultDb';
import type { ContactRecord } from '@nyx/shared';
import type { Conversation, Message } from '@store/conversation';

import {
  digestArchive,
  generateArchiveKey,
  getHistoryLimits,
  markHistoryReady,
  presignHistoryUpload,
  sealArchiveKey,
  uploadHistoryArchive,
  abortHistoryUpload,
} from './linkHistoryClient';
import { LinkTagError, verifyLinkTag, type DeviceLinkTranscript } from './deviceLinkTag';
import { HistorySignatureError, signHistoryManifest } from './historyArchiveSignature';
import { useAuthStore } from '@store/auth';

export const HISTORY_MARKER = 'history';

export const HISTORY_TOO_LARGE_PREFIX = 'HISTORY_TOO_LARGE';

export class HistoryArchiveTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number
  ) {
    super(`${HISTORY_TOO_LARGE_PREFIX}:${size}:${limit}`);
    this.name = 'HistoryArchiveTooLargeError';
  }
}

export function parseHistoryTooLarge(error: unknown): { size: number; limit: number } | null {
  const message = error instanceof Error ? error.message : '';
  if (!message.startsWith(`${HISTORY_TOO_LARGE_PREFIX}:`)) return null;
  const [, rawSize, rawLimit] = message.split(':');
  const size = Number(rawSize);
  const limit = Number(rawLimit);
  if (!Number.isFinite(size) || !Number.isFinite(limit)) return null;
  return { size, limit };
}

export const HISTORY_TABLES = [
  'contacts',
  'conversations',
  'messages',
  'groupCachedParticipants',
] as const;

export interface CachedGroupParticipantsRecord {
  conversationId: string;
  userIds: string[];
}

export interface HistoryTables {
  contacts: ContactRecord[];
  conversations: Conversation[];
  messages: Message[];
  groupCachedParticipants: CachedGroupParticipantsRecord[];
}

export interface HistoryArchiveReport extends CreateBackupReport {
  digest: string;
}

export async function readHistoryTables(): Promise<HistoryTables> {
  const [contacts, conversations, messages, groupCachedParticipants] = await Promise.all([
    getAllContacts(),
    shadowVault.getAllConversations(),
    shadowVault.getMessagesForExport(),
    listCachedGroupParticipants(),
  ]);
  return { contacts, conversations, messages, groupCachedParticipants };
}

export function countHistoryRecords(tables: HistoryTables): number {
  return (
    tables.contacts.length +
    tables.conversations.length +
    tables.messages.length +
    tables.groupCachedParticipants.length
  );
}

function historyStore(tables: HistoryTables): BackupStore {
  return {
    readTables: async () => ({
      contacts: tables.contacts,
      conversations: tables.conversations,
      messages: tables.messages,
      groupCachedParticipants: tables.groupCachedParticipants,
    }),
    writeTables: async () => {
      throw new Error('Arsip riwayat tidak ditulis lewat store backup');
    },
  };
}

export async function createHistoryArchive(opts: {
  key: Uint8Array;
  tables: HistoryTables;
  salt?: Uint8Array;
}): Promise<HistoryArchiveReport> {
  const sodium = await getSodium();
  const crypto = libsodiumBackupCrypto(sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]);
  const codec = libsodiumBackupValueCodec(
    sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
  );

  const report = await createFramedBackup({
    store: historyStore(opts.tables),
    key: opts.key,
    salt: opts.salt ?? sodium.randombytes_buf(BACKUP_SALT_BYTES),
    crypto,
    codec,
    tables: HISTORY_TABLES,
    marker: HISTORY_MARKER,
    chunkBytes: 256 * 1024,
    scramble: true,
  });

  return { ...report, digest: await digestArchive(report.bytes) };
}

export interface SendHistoryResult {
  size: number;
  records: number;
  digest: string;
}

export async function sendHistoryArchive(input: {
  deviceId: string;
  pqPublicKeyB64: string;
  linkSecret?: string;
  transcript: DeviceLinkTranscript;
  linkTag: string;
  onProgress?: (label: 'exporting' | 'uploading' | 'ready') => void;
}): Promise<SendHistoryResult> {
  if (!input.linkSecret || !input.linkTag) throw new LinkTagError();
  if (!(await verifyLinkTag(input.linkSecret, input.transcript, input.linkTag))) {
    throw new LinkTagError();
  }
  if (input.transcript.pqPublicKey !== input.pqPublicKeyB64) throw new LinkTagError();

  const key = await generateArchiveKey();

  try {
    input.onProgress?.('exporting');
    const tables = await readHistoryTables();
    const records = countHistoryRecords(tables);
    if (records === 0) {
      await abortHistoryUpload(input.deviceId);
      return { size: 0, records: 0, digest: '' };
    }

    const archive = await createHistoryArchive({ key, tables });

    const signingKeys = await useAuthStore.getState().getSigningV2KeyPair();
    if (!signingKeys) {
      throw new HistorySignatureError('This device has no ML-DSA identity key for history signing.');
    }
    const sodium = await getSodium();
    const signature = await signHistoryManifest(
      { deviceId: input.deviceId, size: archive.size, records, digest: archive.digest },
      signingKeys.secretKey
    );
    const signingKeyV2 = sodium.to_base64(
      signingKeys.publicKey,
      sodium.base64_variants.URLSAFE_NO_PADDING
    );

    const limits = await getHistoryLimits().catch(() => null);
    if (limits && limits.available === false) throw new Error('HISTORY_UNAVAILABLE');
    if (limits && limits.maxBytes > 0 && archive.size > limits.maxBytes) {
      throw new HistoryArchiveTooLargeError(archive.size, limits.maxBytes);
    }

    input.onProgress?.('uploading');
    const presigned = await presignHistoryUpload(input.deviceId, archive.size);
    await uploadHistoryArchive(presigned.uploadUrl, archive.bytes);

    const sealedKey = await sealArchiveKey({
      key,
      pqPublicKeyB64: input.pqPublicKeyB64,
      records,
    });
    await markHistoryReady({
      deviceId: input.deviceId,
      size: archive.size,
      digest: archive.digest,
      sealedKey,
      records,
      signature,
      signingKeyV2,
    });

    input.onProgress?.('ready');
    return { size: archive.size, records, digest: archive.digest };
  } catch (error) {
    await abortHistoryUpload(input.deviceId).catch(() => {});
    throw error;
  }
}
