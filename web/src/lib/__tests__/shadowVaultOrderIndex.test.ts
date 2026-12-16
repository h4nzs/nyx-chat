// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const MIN = 60 * 1000;
const BUCKET = 15 * MIN;
const B0 = Math.floor(Date.now() / BUCKET) * BUCKET - 4 * BUCKET;

type Row = {
  id: string;
  conversationId: string;
  content: string | null;
  createdAt: string | Date | null;
  createdAtSealed?: string | null;
  orderBucketMs?: number | null;
  expiresAt?: string | number | null;
  autoDelete?: boolean | string;
  seq?: number | string;
  senderId?: string;
  senderName?: string;
  senderUsername?: string;
  senderAvatarUrl?: string;
  isDeletedLocal?: boolean | string;
  isViewOnce?: boolean | string;
  repliedToId?: string;
  repliedTo?: string;
  fileMeta?: string;
};

const messageRows = new Map<string, Row>();

const conversationRows = new Map<string, Record<string, unknown>>();
const contactRows = new Map<string, Record<string, unknown>>();
const profileRows = new Map<string, Record<string, unknown>>();

vi.mock('@lib/storage/appStorage', () => ({
  getAppRow: async (table: string, id: string) =>
    (table === 'conversations' ? conversationRows : profileRows).get(id),
  putAppRow: async (table: string, id: string, row: unknown) => {
    (table === 'conversations' ? conversationRows : profileRows).set(id, row as Record<string, unknown>);
  },
  deleteAppRow: async (table: string, id: string) => {
    (table === 'conversations' ? conversationRows : profileRows).delete(id);
  },
  listAppRows: async (table: string) =>
    [...(table === 'conversations' ? conversationRows : profileRows).values()],
  putAppRows: async (table: string, rows: { id: string }[]) => {
    const target = table === 'conversations' ? conversationRows : profileRows;
    for (const row of rows) target.set(row.id, row as Record<string, unknown>);
  },
  clearAppTable: async (table: string) => {
    (table === 'conversations' ? conversationRows : profileRows).clear();
  },
}));

vi.mock('@lib/storage/sqliteMessages', async () => {
  const { memoryMessageModule } = await import('./helpers/memoryMessageModule');
  return memoryMessageModule(messageRows as never);
});

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn(async () => ({
    crypto_generichash: () => new Uint8Array(32),
    to_base64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
    base64_variants: { URLSAFE_NO_PADDING: 1 },
  })),
}));
vi.mock('@store/auth', () => {
  const privateKey = new Uint8Array(32);
  return {
    useAuthStore: {
      getState: () => ({
        getPqEncryptionKeyPair: async () => ({ publicKey: new Uint8Array(32), privateKey }),
        getMasterSeedIfUnlocked: () => new Uint8Array(32),
      }),
    },
  };
});
vi.mock('@lib/crypto-worker-proxy', () => ({
  workerXChaChaSeal: vi.fn(async (_key: string, text: string) =>
    'VAULT:' + Buffer.from(text, 'utf8').toString('base64')
  ),
  workerXChaChaOpen: vi.fn(async (_key: string, encrypted: string) =>
    encrypted.startsWith('VAULT:') ? Buffer.from(encrypted.slice(6), 'base64').toString('utf8') : null
  ),
}));

vi.mock('../localAtRest', () => ({
  AT_REST_PREFIX: 'ENC1:',
  sealLocalNumber: vi.fn(async (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value)
      ? 'ENC1:' + Buffer.from(String(value), 'utf8').toString('base64')
      : null
  ),
  openLocalNumber: vi.fn(async (raw: number | string | null | undefined) => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string' || !raw.startsWith('ENC1:')) return null;
    const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8');
    if (payload.length === 0) return null;
    const parsed = Number(payload);
    return Number.isFinite(parsed) ? parsed : null;
  }),
  sealLocalText: vi.fn(async (value: string | null | undefined) =>
    typeof value === 'string' && value.length > 0
      ? 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')
      : null
  ),
  openLocalText: vi.fn(async (raw: unknown) => {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    if (!raw.startsWith('ENC1:')) return raw;
    const payload = Buffer.from(raw.slice(5), 'base64').toString('utf8');
    return payload.length > 0 ? payload : null;
  }),
  sealLocalFlag: vi.fn(async (value: boolean | null | undefined) =>
    typeof value === 'boolean'
      ? 'ENC1:' + Buffer.from(value ? 'true' : 'false', 'utf8').toString('base64')
      : null
  ),
  openLocalFlag: vi.fn(async (raw: unknown) => {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const payload = raw.startsWith('ENC1:')
      ? Buffer.from(raw.slice(5), 'base64').toString('utf8')
      : raw;
    if (payload === 'true') return true;
    if (payload === 'false') return false;
    return null;
  }),
  readLocalExpiresAt: async (raw: string | number | null | undefined) => {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    if (raw.startsWith('ENC1:')) {
      const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'));
      return Number.isFinite(parsed) ? parsed : null;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  },
  isExpiredMessageRow: async (
    row: { expiresAt?: string | number | null; autoDelete?: boolean | string | null },
    now: number,
  ) => {
    const flag = row.autoDelete;
    let auto = flag === true;
    if (typeof flag === 'string') {
      auto = flag === 'true'
        || (flag.startsWith('ENC1:')
          && Buffer.from(flag.slice(5), 'base64').toString('utf8') === 'true');
    }
    if (!auto) return false;
    const raw = row.expiresAt;
    let ms: number | null = null;
    if (typeof raw === 'number') ms = raw;
    else if (typeof raw === 'string') {
      if (raw.startsWith('ENC1:')) {
        const parsed = Number(Buffer.from(raw.slice(5), 'base64').toString('utf8'));
        ms = Number.isFinite(parsed) ? parsed : null;
      } else {
        const parsed = Date.parse(raw);
        ms = Number.isFinite(parsed) ? parsed : null;
      }
    }
    return ms !== null && ms <= now;
  },
}));

const { shadowVault } = await import('../shadowVaultDb');
const { sealOrderFields } = await import('../localOrderKey');

async function sealedRow(id: string, conversationId: string, ms: number, extra: Partial<Row> = {}): Promise<Row> {
  const fields = await sealOrderFields(ms);
  return { id, conversationId, content: null, createdAt: null, ...fields, ...extra };
}

beforeEach(() => {
  messageRows.clear();
  conversationRows.clear();
});

describe('shadowVault.normalizeOrderIndex', () => {
  it('repairs old rows after restore: bucket filled, precision sealed, plaintext removed', async () => {
    messageRows.set('old1', {
      id: 'old1',
      conversationId: 'conv_1',
      content: null,
      createdAt: new Date(B0 + 3 * MIN).toISOString(),
    });

    const repaired = await shadowVault.normalizeOrderIndex();
    expect(repaired).toBe(1);

    const row = messageRows.get('old1')!;
    expect(row.orderBucketMs).toBe(B0);
    expect(row.createdAtSealed).toMatch(/^ENC1:/);
    expect(row.createdAt).toBeNull();

    await expect(shadowVault.normalizeOrderIndex()).resolves.toBe(0);
  });

  it('rows that are already indexed and sealed are not rewritten', async () => {
    messageRows.set('new1', await sealedRow('new1', 'conv_1', B0 + MIN));
    await expect(shadowVault.normalizeOrderIndex()).resolves.toBe(0);
  });

  it('rows with no time at all are left alone (cannot be bucketed)', async () => {
    messageRows.set('broken', { id: 'broken', conversationId: 'conv_1', content: null, createdAt: null });
    await expect(shadowVault.normalizeOrderIndex()).resolves.toBe(0);
    expect(messageRows.get('broken')!.orderBucketMs ?? null).toBeNull();
  });
});

describe('shadowVault.importDatabase', () => {
  it('imported rows get a bucket so they show up in the query', async () => {
    const legacy = { id: 'imp1', conversationId: 'conv_1', content: null, createdAt: new Date(B0 + 2 * MIN).toISOString() };
    await shadowVault.importDatabase(JSON.stringify({ messages: [legacy] }));

    const row = messageRows.get('imp1')!;
    expect(row.orderBucketMs).toBe(B0);
    await expect(shadowVault.getMessagesByConversation('conv_1', 10)).resolves.toHaveLength(1);
  });
});

describe('[step 3] structure columns are sealed in place', () => {
  const liveTombstone = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    conversationId: 'c1',
    content: null,
    createdAt: new Date(B0 + MIN).toISOString(),
    senderId: 'u_sender',
    isDeletedLocal: true,
    ...extra,
  });

  it('writes senderId/isDeletedLocal sealed, not plaintext', async () => {
    await shadowVault.upsertMessages([liveTombstone('m1') as never]);

    const raw = messageRows.get('m1')!;
    expect(typeof raw.senderId).toBe('string');
    expect(String(raw.senderId).startsWith('ENC1:')).toBe(true);
    expect(raw.senderId).not.toBe('u_sender');
    expect(typeof raw.isDeletedLocal).toBe('string');
    expect(raw.isDeletedLocal).not.toBe(true);

    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page[0]!.senderId).toBe('u_sender');
    expect(page[0]!.isDeletedLocal).toBe(true);
    expect(page[0]!.sender?.id).toBe('u_sender');
  });

  it('old plaintext rows (not yet rewritten) are still readable', async () => {
    messageRows.set('legacy', {
      id: 'legacy',
      conversationId: 'c1',
      content: null,
      createdAt: new Date(B0).toISOString(),
      orderBucketMs: B0,
      senderId: 'u_legacy',
      isDeletedLocal: true,
      isViewOnce: false,
      repliedToId: 'msg_parent',
    });

    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page.map((m) => m.id)).toEqual(['legacy']);
    expect(page[0]!.senderId).toBe('u_legacy');
    expect(page[0]!.isDeletedLocal).toBe(true);
    expect(page[0]!.isViewOnce).toBe(false);
    expect(page[0]!.repliedToId).toBe('msg_parent');
  });

  it('sealed expiresAt filters expired timer messages (and is kept on rewrite)', async () => {
    const aliveExpiry = new Date(Date.now() + 60 * MIN).toISOString();
    await shadowVault.upsertMessages([
      liveTombstone('expired', {
        autoDelete: true,
        expiresAt: new Date(Date.now() - MIN).toISOString(),
      }) as never,
      liveTombstone('alive', { autoDelete: true, expiresAt: aliveExpiry }) as never,
    ]);
    expect(String(messageRows.get('expired')!.expiresAt).startsWith('ENC1:')).toBe(true);

    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page.map((m) => m.id)).toEqual(['alive']);
    expect(page[0]!.expiresAt).toBe(aliveExpiry);

    await shadowVault.upsertMessages([liveTombstone('alive', { autoDelete: true }) as never]);
    const reread = await shadowVault.getMessagesByConversation('c1', 10);
    expect(reread.find((m) => m.id === 'alive')?.expiresAt).toBeDefined();
  });

  it('regular messages with a past expiresAt (server deadline) are NOT filtered and NOT deleted', async () => {
    const past = new Date(Date.now() - 3 * 24 * 60 * MIN).toISOString();
    await shadowVault.upsertMessages([
      liveTombstone('normal-old', { expiresAt: past }) as never,
      liveTombstone('normal-new') as never,
    ]);

    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page.map((m) => m.id).sort()).toEqual(['normal-new', 'normal-old']);

    await new Promise((r) => setTimeout(r, 0));
    expect(messageRows.has('normal-old')).toBe(true);
  });

  it('upserting a regular message does not store the wire deadline at all', async () => {
    await shadowVault.upsertMessages([
      liveTombstone('plain', { expiresAt: new Date(Date.now() + 14 * 24 * 60 * MIN).toISOString() }) as never,
    ]);
    expect(messageRows.get('plain')!.expiresAt ?? null).toBeNull();
  });

  it('migrateAtRestSealing seals legacy row structure columns (idempotent)', async () => {
    const expiry = new Date(Date.now() + 30 * MIN).toISOString();
    messageRows.set('legacy1', {
      id: 'legacy1',
      conversationId: 'c1',
      content: null,
      createdAt: new Date(B0 + MIN).toISOString(),
      senderId: 'u_legacy',
      isDeletedLocal: true,
      isViewOnce: false,
      repliedToId: 'msg_parent',
      expiresAt: expiry,
      seq: 7,
    });
    conversationRows.set('c1', { id: 'c1', isGroup: true, participants: 'VAULT:W10=' });
    contactRows.set('peer1', { userId: 'peer1', data: 'VAULT:W10=', updatedAt: 1_700_000_000_000 });

    await expect(shadowVault.migrateAtRestSealing()).resolves.toBe(2);

    const raw = messageRows.get('legacy1')!;
    const sealed = (v: unknown) => typeof v === 'string' && v.startsWith('ENC1:');
    expect(sealed(raw.senderId)).toBe(true);
    expect(sealed(raw.repliedToId)).toBe(true);
    expect(sealed(raw.isDeletedLocal)).toBe(true);
    expect(sealed(raw.isViewOnce)).toBe(true);
    expect(sealed(raw.expiresAt)).toBe(true);
    expect(sealed(raw.seq)).toBe(true);
    expect(raw.orderBucketMs).toBe(B0);
    expect(raw.createdAt).toBeNull();
    expect(sealed(conversationRows.get('c1')!.isGroup)).toBe(true);
    expect(contactRows.get('peer1')!.updatedAt).toBe(1_700_000_000_000);

    await expect(shadowVault.migrateAtRestSealing()).resolves.toBe(0);

    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page[0]!.senderId).toBe('u_legacy');
    expect(page[0]!.isDeletedLocal).toBe(true);
    expect(page[0]!.isViewOnce).toBe(false);
    expect(page[0]!.repliedToId).toBe('msg_parent');
    expect(page[0]!.seq).toBe(7);
    expect(page[0]!.expiresAt).toBe(expiry);
    const convs = await shadowVault.getAllConversations();
    expect(convs.find((c) => c.id === 'c1')!.isGroup).toBe(true);
  });

  it('vault locked → migration does NOT delete plaintext (only skips it)', async () => {
    const atRest = await import('../localAtRest');
    const mocks = {
      text: vi.mocked(atRest.sealLocalText),
      flag: vi.mocked(atRest.sealLocalFlag),
      num: vi.mocked(atRest.sealLocalNumber),
    };
    const original = {
      text: mocks.text.getMockImplementation(),
      flag: mocks.flag.getMockImplementation(),
      num: mocks.num.getMockImplementation(),
    };
    mocks.text.mockResolvedValue(null);
    mocks.flag.mockResolvedValue(null);
    mocks.num.mockResolvedValue(null);

    const createdAt = new Date(B0).toISOString();
    messageRows.set('locked1', {
      id: 'locked1',
      conversationId: 'c1',
      content: null,
      createdAt,
      senderId: 'u_plain',
      isDeletedLocal: true,
      seq: 9,
    });

    try {
      await expect(shadowVault.migrateAtRestSealing()).resolves.toBe(1);
    } finally {
      mocks.text.mockImplementation(original.text!);
      mocks.flag.mockImplementation(original.flag!);
      mocks.num.mockImplementation(original.num!);
    }

    const raw = messageRows.get('locked1')!;
    expect(raw.createdAt).toBe(createdAt);
    expect(raw.createdAtSealed).toBeUndefined();
    expect(raw.senderId).toBe('u_plain');
    expect(raw.isDeletedLocal).toBe(true);
    expect(raw.seq).toBe(9);
    const page = await shadowVault.getMessagesByConversation('c1', 10);
    expect(page.map((m) => m.id)).toEqual(['locked1']);
    expect(page[0]!.createdAt).toBe(createdAt);
  });

  it('Conversation.isGroup is sealed, and old boolean rows stay readable', async () => {
    await shadowVault.saveConversation({ id: 'c1', isGroup: true, participants: [] } as never);
    expect(typeof conversationRows.get('c1')!.isGroup).toBe('string');
    expect(String(conversationRows.get('c1')!.isGroup).startsWith('ENC1:')).toBe(true);

    const sealed = await shadowVault.getAllConversations();
    expect(sealed.find((c) => c.id === 'c1')!.isGroup).toBe(true);

    conversationRows.clear();
    conversationRows.set('c2', { id: 'c2', isGroup: false, participants: 'VAULT:W10=' });
    const legacy = await shadowVault.getAllConversations();
    expect(legacy.find((c) => c.id === 'c2')!.isGroup).toBe(false);

    conversationRows.clear();
    conversationRows.set('c3', { id: 'c3', isGroup: true, participants: 'VAULT:W10=' });
    const legacyGroup = await shadowVault.getAllConversations();
    expect(legacyGroup.find((c) => c.id === 'c3')!.isGroup).toBe(true);
  });
});

describe('shadowVault.getMessagesByConversation (indeks bucket)', () => {
  it('returns the latest `limit` messages, ordered old→new', async () => {
    for (const [i, off] of [0, 1, 2, 3].entries()) {
      const row = await sealedRow(`m${i}`, 'conv_1', B0 + off * MIN);
      messageRows.set(row.id, row);
    }

    const page = await shadowVault.getMessagesByConversation('conv_1', 2);
    expect(page.map((m) => m.id)).toEqual(['m2', 'm3']);
    expect(page.map((m) => m.createdAt)).toEqual([
      new Date(B0 + 2 * MIN).toISOString(),
      new Date(B0 + 3 * MIN).toISOString(),
    ]);
  });

  it('`beforeDate` cursor is inclusive and does not skip rows in the boundary bucket', async () => {
    for (const [i, off] of [0, 1, 2, 3].entries()) {
      const row = await sealedRow(`m${i}`, 'conv_1', B0 + off * MIN);
      messageRows.set(row.id, row);
    }

    const cursor = new Date(B0 + 2 * MIN).toISOString();
    const page = await shadowVault.getMessagesByConversation('conv_1', 2, cursor);
    expect(page.map((m) => m.id)).toEqual(['m1', 'm2']);

    const olderPage = await shadowVault.getMessagesByConversation('conv_1', 5, new Date(B0 + MIN).toISOString());
    expect(olderPage.map((m) => m.id)).toEqual(['m0', 'm1']);
  });

  it('fetches older buckets until the page is full', async () => {
    for (const [i, off] of [0, 1].entries()) {
      const row = await sealedRow(`new${i}`, 'conv_1', B0 + off * MIN);
      messageRows.set(row.id, row);
    }
    for (const [i, off] of [0, 1].entries()) {
      const row = await sealedRow(`old${i}`, 'conv_1', B0 - BUCKET + off * MIN);
      messageRows.set(row.id, row);
    }

    const page = await shadowVault.getMessagesByConversation('conv_1', 3);
    expect(page.map((m) => m.id)).toEqual(['old1', 'new0', 'new1']);
  });

  it('does not fetch messages from another conversation', async () => {
    messageRows.set('a', await sealedRow('a', 'conv_1', B0));
    messageRows.set('b', await sealedRow('b', 'conv_2', B0));
    const page = await shadowVault.getMessagesByConversation('conv_2', 10);
    expect(page.map((m) => m.id)).toEqual(['b']);
  });

  it('filters expired messages from the page', async () => {
    messageRows.set('fresh', await sealedRow('fresh', 'conv_1', B0 + MIN));
    messageRows.set(
      'expired',
      await sealedRow('expired', 'conv_1', B0 + 2 * MIN, {
        autoDelete: true,
        expiresAt: new Date(Date.now() - MIN).toISOString(),
      })
    );

    const page = await shadowVault.getMessagesByConversation('conv_1', 10);
    expect(page.map((m) => m.id)).toEqual(['fresh']);
  });

  it('restores the sealed seq (server pagination cursor)', async () => {
    const row = await sealedRow('withSeq', 'conv_1', B0);
    row.seq = 'ENC1:' + Buffer.from('42', 'utf8').toString('base64');
    messageRows.set('withSeq', row);

    const page = await shadowVault.getMessagesByConversation('conv_1', 10);
    expect(page[0]!.seq).toBe(42);
  });
});

describe('expiry rules: groups & attachments (AUDIT 2026-10-30)', () => {
  const past = () => new Date(Date.now() - 3 * 24 * 60 * MIN).toISOString();
  const sealedText = (text: string) => 'VAULT:' + Buffer.from(text, 'utf8').toString('base64');

  it('a regular group message past the server TTL still shows, a group timer message is still filtered', async () => {
    messageRows.set(
      'grp-plain',
      await sealedRow('grp-plain', 'grp_1', B0 + MIN, {
        content: sealedText('hello group'),
        senderId: 'ENC1:' + Buffer.from('pseudonym-1', 'utf8').toString('base64'),
        expiresAt: past(),
      })
    );
    messageRows.set(
      'grp-timer',
      await sealedRow('grp-timer', 'grp_1', B0 + 2 * MIN, {
        content: sealedText('timer message'),
        autoDelete: true,
        expiresAt: past(),
      })
    );

    const page = await shadowVault.getMessagesByConversation('grp_1', 10);
    expect(page.map((m) => m.id)).toEqual(['grp-plain']);
    expect(page[0]!.content).toBe('hello group');

    await new Promise((r) => setTimeout(r, 0));
    expect(messageRows.has('grp-plain')).toBe(true);
    expect(messageRows.has('grp-timer')).toBe(false);
  });

  it('attachments (fileMeta) on past messages stay readable — the gallery/attachment is not empty', async () => {
    messageRows.set(
      'file-old',
      await sealedRow('file-old', 'conv_file', B0 + MIN, {
        expiresAt: past(),
        fileMeta: sealedText(
          JSON.stringify({
            fileUrl: 'https://cdn.example/attachment.enc',
            fileKey: 'k'.repeat(43),
            fileName: 'document.pdf',
            fileType: 'application/pdf',
            fileSize: 1234,
          })
        ),
      })
    );

    const page = await shadowVault.getMessagesByConversation('conv_file', 10);
    expect(page.map((m) => m.id)).toEqual(['file-old']);
    expect(page[0]!.fileUrl).toBe('https://cdn.example/attachment.enc');
    expect(page[0]!.fileName).toBe('document.pdf');
    expect(page[0]!.fileKey).toBe('k'.repeat(43));

    const exported = await shadowVault.getMessagesForExport();
    expect(exported.map((m) => m.id)).toEqual(['file-old']);
  });
});
