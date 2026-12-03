/**
 * [docs/40] Arsip riwayat perangkat hasil link.
 *
 * Yang dikunci di sini:
 *   1. Arsip membawa objek DOMAIN (kontak + percakapan hasil pembaca yang
 *      mendekripsi), bukan baris Dexie — itulah yang membuat riwayat bisa
 *      dibaca identitas baru.
 *   2. Setiap chunk membawa penanda `k: 'history'` sehingga arsip ini TIDAK
 *      mungkin direstore sebagai `.nyxbak` (dan sebaliknya).
 *   3. Impor menulis lewat penulis yang disuntik (produksi: penulis domain yang
 *      menyegel ulang dengan kunci identitas baru).
 *
 * Database & transport di-stub; kripto arsip NYATA (libsodium + AEAD + frame)
 * supaya yang diuji adalah byte sungguhan, bukan tiruan.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { ContactRecord, Conversation } from '@nyx/shared';

// [SEC 2026-12-03] `sendHistoryArchive` menandatangani manifest dengan kunci
// identitas ML-DSA perangkat lama. Tes memakai keypair deterministik nyata.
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
      publicKey: 'pk-a',
      firstSeenAt: 1,
      lastSeenAt: 2,
      blocked: false,
    },
  ],
  saveContactRecord: vi.fn(),
  pushContactBundle: vi.fn(),
}));

// [docs/40 §40.7] Pesan dibaca lewat `decodeMessageRecord` (yang diuji terpisah
// di `linkHistoryMessages.test.ts`); di sini mock-nya hanya perlu bentuk
// `Message` yang sah, termasuk `seq` yang harus bertahan.
const HISTORY_MESSAGES = Array.from({ length: 5 }, (_, i) => ({
  id: `msg-${i}`,
  conversationId: 'conv-a',
  content: `pesan ${i}`,
  senderId: 'peer-a',
  sender: { id: 'peer-a', name: 'Peer' },
  createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
  status: 'SENT',
  seq: 100 + i,
}));

// [docs/40 §40.7] Cache partisipan grup ikut (id saja, bukan rahasia): tanpa
// ini grup hasil impor tampil tanpa anggota sampai server mengirim ulang.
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
        lastMessageAt: null,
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

// Transport tidak dipakai di tes ini; `digestArchive` dibuat nyata agar ukuran
// hash yang diuji sama dengan produksi.
vi.mock('../linkHistoryClient', async () => {
  const mod = await import('libsodium-wrappers');
  const sodium = (mod as unknown as { default?: typeof mod }).default ?? mod;
  await sodium.ready;
  return {
    digestArchive: async (bytes: Uint8Array) =>
      sodium.to_hex(sodium.crypto_generichash(32, bytes)),
    generateArchiveKey: async () => sodium.randombytes_buf(32),
    // [docs/40 §40.7 langkah 8] Kuota dibaca sebelum unggah; default "cukup".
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
      throw new Error('writeTables tidak boleh dipanggil di tes ini');
    },
  };
}

describe('arsip riwayat: ekspor', () => {
  it('membaca objek domain, bukan baris Dexie', async () => {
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

  it('setiap chunk membawa penanda history dan tabel yang diharapkan', async () => {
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

describe('arsip riwayat: impor', () => {
  it('mengembalikan catatan per tabel lewat penulis yang disuntik', async () => {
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
    // `seq` ikut supaya kursor paginasi server tetap presisi.
    expect(written.messages.map((m) => m.seq)).toEqual([100, 101, 102, 103, 104]);
  });

  it('menulis pesan per batch dan melaporkan progres', async () => {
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

  it('menolak arsip tanpa penanda (.nyxbak biasa)', async () => {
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

  // [docs/40 §40.8] Impor memvalidasi SEMUA frame sebelum menulis apa pun.
  // Kasus nyata: frame pesan valid di depan, frame terakhir bermarker salah —
  // versi lama sudah menulis pesan per batch sebelum sampai ke frame itu.
  it('tidak menulis apa pun bila frame terakhir bermarker salah', async () => {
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
        // batch 1 = frame pesan akan langsung ditulis kalau validasi tidak di depan.
        batchSize: 1,
      })
    ).rejects.toThrow(/HISTORY_MARKER_MISSING/);

    expect(writeMessages).not.toHaveBeenCalled();
    expect(writeContacts).not.toHaveBeenCalled();
  });

  it('menolak tabel di luar proyeksi riwayat walau penandanya benar', async () => {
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

/** Kunci X-Wing uji deterministik (base64url tanpa padding). */
const TEST_PQ_KEY = Buffer.from(new Uint8Array(1216).fill(7)).toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');

/** [SEC 2026-12-03] Rahasia QR + transkrip uji untuk verifikasi tag arsip. */
const LINK_SECRET = 'A'.repeat(43);
const transcriptFor = (pqPublicKey: string): DeviceLinkTranscript => ({
  token: 'a'.repeat(64),
  publicKey: 'cHVibGljLWtleQ',
  pqPublicKey,
  signingKey: 'c2lnbmluZy1rZXk',
});
const tagFor = (pqPublicKey: string) => computeLinkTag(LINK_SECRET, transcriptFor(pqPublicKey));

describe('arsip riwayat: kuota', () => {
  // Call-count dari kasus di atas tidak boleh bocor ke asersi "tidak dipanggil".
  beforeEach(() => {
    vi.mocked(abortHistoryUpload).mockClear();
    vi.mocked(presignHistoryUpload).mockClear();
    vi.mocked(uploadHistoryArchive).mockClear();
  });

  it('membatalkan unggah sebelum presign bila arsip melebihi kuota', async () => {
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

    // Intent dibersihkan supaya perangkat baru tidak menunggu 60 detik, dan
    // tidak ada byte yang dikirim ke R2.
    expect(abortHistoryUpload).toHaveBeenCalledWith('device-quota');
    expect(presignHistoryUpload).not.toHaveBeenCalled();
    expect(uploadHistoryArchive).not.toHaveBeenCalled();
  });

  // [SEC 2026-10-30] Autentikasi kunci perangkat baru: kode SAS yang
  // dikonfirmasi pengguna harus sama dengan kunci yang akan dipakai menyegel
  // `K`. Server yang menukar kunci = kode berbeda = tidak ada presign/ready.
  it('menolak menyegel ke kunci yang berbeda dari kode yang dikonfirmasi', async () => {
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
        // Transkrip masih menyebut kunci asli; kunci yang akan dipakai disegel
        // sudah ditukar → tag tidak mengikatnya lagi.
        transcript: transcriptFor(genuineKey),
        linkTag,
      })
    ).rejects.toBeInstanceOf(LinkTagError);

    expect(presignHistoryUpload).not.toHaveBeenCalled();
    expect(uploadHistoryArchive).not.toHaveBeenCalled();
    // Tidak ada intent yang perlu dibatalkan: gagal sebelum menyentuh server.
    expect(abortHistoryUpload).not.toHaveBeenCalled();
  });

  it('menolak unggah tanpa kode konfirmasi (fail-closed)', async () => {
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

  it('mengirim tanda tangan ML-DSA manifest bersama ready', async () => {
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

  it('parseHistoryTooLarge hanya mengenali error kuota dan mengembalikan angkanya', () => {
    expect(parseHistoryTooLarge(new HistoryArchiveTooLargeError(640 * 1024 * 1024, 500 * 1024 * 1024))).toEqual({
      size: 640 * 1024 * 1024,
      limit: 500 * 1024 * 1024,
    });
    expect(parseHistoryTooLarge(new Error('offline'))).toBeNull();
    expect(parseHistoryTooLarge(null)).toBeNull();
  });
});

describe('pagar dua arah: arsip riwayat ≠ .nyxbak', () => {
  it('restore .nyxbak menolak arsip riwayat sebelum menulis apa pun', async () => {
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
    ).rejects.toThrow(/arsip riwayat perangkat/);
    expect(writeTables).not.toHaveBeenCalled();
  });
});
