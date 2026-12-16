// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { ContactRecord, Conversation } from '@nyx/shared';

vi.mock('@store/auth', async () => {
  const { mlDsaKeygen } = await import('@nyx/shared');
  const keypair = mlDsaKeygen(new Uint8Array(32).fill(7));
  return {
    useAuthStore: { getState: () => ({ getSigningV2KeyPair: async () => keypair }) },
  };
});

vi.mock('../contactStore', () => ({
  getAllContacts: async () => [
    {
      userId: 'peer-a',
      conversationId: 'conv-a',
      encryptedProfile: null,
      pqPublicKey: 'pk-a',
      firstSeenAt: 1,
      lastSeenAt: 2,
      blocked: false,
    },
  ],
  saveContactRecord: vi.fn(),
  pushContactBundle: vi.fn(),
}));

const HISTORY_MESSAGES = Array.from({ length: 5 }, (_, i) => ({
  id: `msg-${i}`,
  conversationId: 'conv-a',
  content: `message ${i}`,
  senderId: 'peer-a',
  sender: { id: 'peer-a', name: 'Peer' },
  createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
  status: 'SENT',
  seq: 100 + i,
}));

vi.mock('../keychainDb', () => ({
  listCachedGroupParticipants: async () => [
    { conversationId: 'conv-g', userIds: ['peer-a', 'peer-b'] },
  ],
  saveCachedGroupParticipants: vi.fn(async () => {}),
}));

vi.mock('../shadowVaultDb', () => ({
  shadowVault: {
    getAllConversations: async () => [
      {
        id: 'conv-a',
        isGroup: false,
        participants: [{ id: 'peer-a' }],
        unreadCount: 0,
        encryptionMode: 'SENDER_KEY',
        lastMessage: null,
      },
    ],
    getMessagesForExport: async () => HISTORY_MESSAGES,
    saveConversation: vi.fn(),
    upsertMessages: vi.fn(),
  },
}));

vi.mock('../linkHistoryClient', async () => {
  const mod = await import('libsodium-wrappers');
  const sodium = (mod as unknown as { default?: typeof mod }).default ?? mod;
  await sodium.ready;
  return {
    digestArchive: async (bytes: Uint8Array) =>
      sodium.to_hex(sodium.crypto_generichash(32, bytes)),
    generateArchiveKey: async () => sodium.randombytes_buf(32),
    getHistoryLimits: vi.fn(async () => ({ maxBytes: 500 * 1024 * 1024, verified: true, available: true })),
    markHistoryReady: vi.fn(),
    presignHistoryUpload: vi.fn(),
    sealArchiveKey: vi.fn(),
    uploadHistoryArchive: vi.fn(async () => {}),
    abortHistoryUpload: vi.fn(async () => {}),
    getHistoryStatus: vi.fn(),
    requestHistoryDownload: vi.fn(),
    fetchHistoryArchive: vi.fn(),
    openArchiveKey: vi.fn(),
    consumeHistoryArchive: vi.fn(),
  };
});

import {
  buildBackupArchive,
  libsodiumBackupCrypto,
  parseBackupArchive,
  type BackupCryptoBackend,
} from '../backupFormat';
import {
  buildBackupFrames,
  libsodiumBackupValueCodec,
  readBackupChunk,
  type BackupValueCodec,
} from '../backupPayload';
import { createFramedBackup, restoreFramedBackup, type BackupStore } from '../backupRestore';
import { getSodium } from '../sodiumInitializer';
import {
  HISTORY_MARKER,
  HistoryArchiveTooLargeError,
  countHistoryRecords,
  createHistoryArchive,
  parseHistoryTooLarge,
  readHistoryTables,
  sendHistoryArchive,
} from '../linkHistoryExport';
import { importHistoryArchive } from '../linkHistoryImport';
import { LinkTagError, computeLinkTag, type DeviceLinkTranscript } from '../deviceLinkTag';
import {
  abortHistoryUpload,
  getHistoryLimits,
  markHistoryReady,
  presignHistoryUpload,
  sealArchiveKey,
  uploadHistoryArchive,
} from '../linkHistoryClient';

async function adapters(): Promise<{ crypto: BackupCryptoBackend; codec: BackupValueCodec }> {
  const sodium = await getSodium();
  return {
    crypto: libsodiumBackupCrypto(sodium as unknown as Parameters<typeof libsodiumBackupCrypto>[0]),
    codec: libsodiumBackupValueCodec(
      sodium as unknown as Parameters<typeof libsodiumBackupValueCodec>[0]
    ),
  };
}

function memoryStore(tables: Record<string, unknown[]>): BackupStore {
  return {
    readTables: async () => tables,
    writeTables: async () => {
      throw new Error('writeTables must not be called in this test');
    },
  };
}

describe('history archive: export', () => {
  it('reads domain objects, not Dexie rows', async () => {
    const tables = await readHistoryTables();
    expect(tables.contacts).toHaveLength(1);
    expect(tables.contacts[0]!.userId).toBe('peer-a');
    expect(tables.conversations).toHaveLength(1);
    expect(tables.conversations[0]!.id).toBe('conv-a');
    expect(tables.messages).toHaveLength(5);
    expect(tables.messages[0]!.seq).toBe(100);
    expect(tables.groupCachedParticipants).toHaveLength(1);
    expect(tables.groupCachedParticipants[0]!.conversationId).toBe('conv-g');
    expect(countHistoryRecords(tables)).toBe(8);
  });

  it('each chunk carries the history marker and the expected tables', async () => {
    const sodium = await getSodium();
    const { crypto, codec } = await adapters();
    const key = sodium.randombytes_buf(32);
    const tables = await readHistoryTables();

    const report = await createHistoryArchive({ key, tables });
    expect(report.records).toBe(8);
    expect(report.size).toBeGreaterThan(0);
    expect(report.digest).toMatch(/^[0-9a-f]{64}$/);

    const { frames } = parseBackupArchive(report.bytes, key, crypto);
    const chunks = frames.map((frame) => readBackupChunk(frame, codec));
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.k).toBe(HISTORY_MARKER);
    }
    expect([...new Set(chunks.map((c) => c.table))].sort()).toEqual([
      'contacts',
      'conversations',
      'groupCachedParticipants',
      'messages',
    ]);
  });
});

describe('history archive: import', () => {
  it('returns per-table records through the injected writer', async () => {
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);
    const tables = await readHistoryTables();
    const archive = await createHistoryArchive({ key, tables });

    const written: {
      contacts: ContactRecord[];
      conversations: Conversation[];
      messages: { id: string; seq?: number }[];
      groupCachedParticipants: { conversationId: string; userIds: string[] }[];
    } = { contacts: [], conversations: [], messages: [], groupCachedParticipants: [] };
    const report = await importHistoryArchive({
      bytes: archive.bytes,
      key,
      writers: {
        contacts: async (rows) => {
          written.contacts.push(...rows);
        },
        conversations: async (rows) => {
          written.conversations.push(...rows);
        },
        messages: async (rows) => {
          written.messages.push(...rows);
        },
        groupCachedParticipants: async (rows) => {
          written.groupCachedParticipants.push(...rows);
        },
      },
    });

    expect(report.records).toBe(8);
    expect(report.messages).toBe(5);
    expect(report.tables).toEqual({
      contacts: 1,
      conversations: 1,
      messages: 5,
      groupCachedParticipants: 1,
    });
    expect(written.contacts[0]!.userId).toBe('peer-a');
    expect(written.conversations[0]!.id).toBe('conv-a');
    expect(written.groupCachedParticipants[0]).toEqual({
      conversationId: 'conv-g',
      userIds: ['peer-a', 'peer-b'],
    });
    expect(written.messages.map((m) => m.seq)).toEqual([100, 101, 102, 103, 104]);
  });

  it('writes messages per batch and reports progress', async () => {
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);
    const tables = await readHistoryTables();
    const archive = await createHistoryArchive({ key, tables });

    const batches: number[] = [];
    const progress: { frame: number; totalFrames: number; messages: number }[] = [];
    const report = await importHistoryArchive({
      bytes: archive.bytes,
      key,
      batchSize: 2,
      writers: {
        contacts: async () => {},
        conversations: async () => {},
        groupCachedParticipants: async () => {},
        messages: async (rows) => {
          batches.push(rows.length);
        },
      },
      onProgress: (p) => progress.push(p),
    });

    expect(batches).toEqual([2, 2, 1]);
    expect(report.messages).toBe(5);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((p) => p.totalFrames === progress[0]!.totalFrames)).toBe(true);
    expect(progress[progress.length - 1]!.messages).toBe(5);
  });

  it('rejects an archive without the marker (a regular .nyxbak)', async () => {
    const { crypto, codec } = await adapters();
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);

    const plain = await createFramedBackup({
      store: memoryStore({ contacts: [{ userId: 'peer-a' }] }),
      key,
      crypto,
      codec,
      tables: ['contacts'],
    });

    await expect(importHistoryArchive({ bytes: plain.bytes, key })).rejects.toThrow(
      'HISTORY_MARKER_MISSING'
    );
  });

  it('writes nothing when the last frame has the wrong marker', async () => {
    const { crypto, codec } = await adapters();
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);

    const messageFrames = buildBackupFrames({
      recordsByTable: {
        messages: [
          {
            id: 'm1',
            conversationId: 'conv-a',
            content: 'halo',
            senderId: 'peer-a',
            createdAt: new Date(1_700_000_000_000).toISOString(),
          },
        ],
      },
      codec,
      marker: HISTORY_MARKER,
      key,
    });
    const wrongMarkerFrames = buildBackupFrames({
      recordsByTable: { contacts: [{ userId: 'peer-x' }] },
      codec,
      marker: 'backup',
      key,
    });
    const { bytes } = buildBackupArchive({
      frames: [...messageFrames, ...wrongMarkerFrames],
      key,
      crypto,
    });

    const writeMessages = vi.fn(async () => {});
    const writeContacts = vi.fn(async () => {});
    await expect(
      importHistoryArchive({
        bytes,
        key,
        crypto,
        codec,
        writers: { messages: writeMessages, contacts: writeContacts },
        batchSize: 1,
      })
    ).rejects.toThrow(/HISTORY_MARKER_MISSING/);

    expect(writeMessages).not.toHaveBeenCalled();
    expect(writeContacts).not.toHaveBeenCalled();
  });

  it('rejects tables outside the history projection even with the right marker', async () => {
    const { crypto, codec } = await adapters();
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);

    const foreign = await createFramedBackup({
      store: memoryStore({ kvStore: [{ key: 'theme', value: 'dark' }] }),
      key,
      crypto,
      codec,
      tables: ['kvStore'],
      marker: HISTORY_MARKER,
    });

    await expect(importHistoryArchive({ bytes: foreign.bytes, key })).rejects.toThrow(
      /HISTORY_TABLE_UNKNOWN:kvStore/
    );
  });
});

const TEST_PQ_KEY = Buffer.from(new Uint8Array(1216).fill(7)).toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');

const LINK_SECRET = 'A'.repeat(43);
const transcriptFor = (pqPublicKey: string): DeviceLinkTranscript => ({
  token: 'a'.repeat(64),
  pqPublicKey,
  signingKeyV2: 'c2lnbmluZy1rZXktdjI',
});
const tagFor = (pqPublicKey: string) => computeLinkTag(LINK_SECRET, transcriptFor(pqPublicKey));

describe('history archive: quota', () => {
  beforeEach(() => {
    vi.mocked(abortHistoryUpload).mockClear();
    vi.mocked(presignHistoryUpload).mockClear();
    vi.mocked(uploadHistoryArchive).mockClear();
  });

  it('cancels the upload before presign when the archive exceeds the quota', async () => {
    vi.mocked(getHistoryLimits).mockResolvedValueOnce({ maxBytes: 64, verified: false, available: true });

    await expect(
      sendHistoryArchive({
        deviceId: 'device-quota',
        pqPublicKeyB64: TEST_PQ_KEY,
        linkSecret: LINK_SECRET,
        transcript: transcriptFor(TEST_PQ_KEY),
        linkTag: await tagFor(TEST_PQ_KEY),
      })
    ).rejects.toThrow(/^HISTORY_TOO_LARGE:/);

    expect(abortHistoryUpload).toHaveBeenCalledWith('device-quota');
    expect(presignHistoryUpload).not.toHaveBeenCalled();
    expect(uploadHistoryArchive).not.toHaveBeenCalled();
  });

  it('refuses to seal to a key other than the confirmed code', async () => {
    const genuineKey = TEST_PQ_KEY;
    const swappedKey = Buffer.from(new Uint8Array(1216).fill(9)).toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const linkTag = await tagFor(genuineKey);

    await expect(
      sendHistoryArchive({
        deviceId: 'device-swap',
        pqPublicKeyB64: swappedKey,
        linkSecret: LINK_SECRET,
        transcript: transcriptFor(genuineKey),
        linkTag,
      })
    ).rejects.toBeInstanceOf(LinkTagError);

    expect(presignHistoryUpload).not.toHaveBeenCalled();
    expect(uploadHistoryArchive).not.toHaveBeenCalled();
    expect(abortHistoryUpload).not.toHaveBeenCalled();
  });

  it('rejects an upload without a confirmation code (fail-closed)', async () => {
    await expect(
      sendHistoryArchive({
        deviceId: 'device-nos-tag',
        pqPublicKeyB64: TEST_PQ_KEY,
        linkSecret: LINK_SECRET,
        transcript: transcriptFor(TEST_PQ_KEY),
        linkTag: '',
      })
    ).rejects.toBeInstanceOf(LinkTagError);
    expect(presignHistoryUpload).not.toHaveBeenCalled();
  });

  it('sends the ML-DSA manifest signature with ready', async () => {
    vi.mocked(presignHistoryUpload).mockResolvedValueOnce({
      uploadUrl: 'https://r2.example/object',
      size: 1,
      urlTtl: 300,
    });
    vi.mocked(sealArchiveKey).mockResolvedValueOnce('sealed-key');

    await sendHistoryArchive({
      deviceId: 'device-sign',
      pqPublicKeyB64: TEST_PQ_KEY,
      linkSecret: LINK_SECRET,
      transcript: transcriptFor(TEST_PQ_KEY),
      linkTag: await tagFor(TEST_PQ_KEY),
    });

    const payload = vi.mocked(markHistoryReady).mock.calls.at(-1)?.[0];
    expect(payload?.records).toBeGreaterThan(0);
    expect(payload?.signature).toMatch(/^[A-Za-z0-9_-]{4412}$/);
    expect(payload?.signingKeyV2).toMatch(/^[A-Za-z0-9_-]{2603}$/);
  });

  it('parseHistoryTooLarge recognizes only the quota error and returns its number', () => {
    expect(parseHistoryTooLarge(new HistoryArchiveTooLargeError(640 * 1024 * 1024, 500 * 1024 * 1024))).toEqual({
      size: 640 * 1024 * 1024,
      limit: 500 * 1024 * 1024,
    });
    expect(parseHistoryTooLarge(new Error('offline'))).toBeNull();
    expect(parseHistoryTooLarge(null)).toBeNull();
  });
});

describe('two-way guard: history archive ≠ .nyxbak', () => {
  it('restore .nyxbak rejects a history archive before writing anything', async () => {
    const { crypto, codec } = await adapters();
    const sodium = await getSodium();
    const key = sodium.randombytes_buf(32);
    const tables = await readHistoryTables();
    const archive = await createHistoryArchive({ key, tables });

    const writeTables = vi.fn(async () => {});
    await expect(
      restoreFramedBackup({
        store: { readTables: async () => ({}), writeTables },
        bytes: archive.bytes,
        key,
        crypto,
        codec,
      })
    ).rejects.toThrow(/device history archive/);
    expect(writeTables).not.toHaveBeenCalled();
  });
});
