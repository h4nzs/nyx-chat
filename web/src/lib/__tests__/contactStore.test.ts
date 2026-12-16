// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { rows, kvStore, authFetchMock } = vi.hoisted(() => {
    const rows = new Map<string, { userId: string; data: string; updatedAt: number | string }>();
    const kvStore = {
        get: async (key: string) => rows.get(key),
        put: async (item: { key: string; value: unknown }) => {
            rows.set(item.key, item.value as { userId: string; data: string; updatedAt: number | string });
        },
        delete: async (key: string) => {
            rows.delete(key);
        },
        clear: async () => {
            rows.clear();
        },
        keys: async () => [...rows.keys()],
        deleteByPrefix: async (prefix: string) => {
            for (const key of rows.keys()) if (key.startsWith(prefix)) rows.delete(key);
        },
    };
    return { rows, kvStore, authFetchMock: vi.fn() };
});

vi.mock('../storage/sqliteMessages', () => ({
    openSqliteKvStore: async () => kvStore,
}));

const CONTACTS_PREFIX = 'contacts:';
const storedContact = (userId: string) => rows.get(`${CONTACTS_PREFIX}${userId}`);

vi.mock('../shadowVaultDb', () => ({
    encryptVaultText: vi.fn(async (text: string) => 'ENC1:' + Buffer.from(text, 'utf8').toString('base64')),
    decryptVaultText: vi.fn(async (enc: string) =>
        enc.startsWith('ENC1:') ? Buffer.from(enc.slice(5), 'base64').toString('utf8') : null
    ),
}));

vi.mock('@store/auth', () => ({
    useAuthStore: {
        getState: () => ({ user: { id: 'me-user-id' } }),
    },
}));

vi.mock('@lib/api', () => ({
    authFetch: (...args: unknown[]) => authFetchMock(...(args as [])),
}));

vi.mock('@lib/sodiumInitializer', () => ({
    getSodium: vi.fn(async () => null),
}));

vi.mock('@lib/keychainDb', () => ({
    AT_REST_PREFIX: 'ENC1:',
    encryptValueAtRest: vi.fn(async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')),
    decryptValueAtRest: vi.fn(async (stored: string) =>
        stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
    ),
}));

import {
    getParticipantUserId,
    serializeContactBundle,
    parseContactBundle,
    type ContactRecord,
    type Conversation,
} from '@nyx/shared';
import { openLocalNumber } from '../localAtRest';
import {
    upsertContact,
    setContactBlocked,
    getContact,
    getAllContacts,
    getActiveContacts,
    subscribeToContacts,
    deleteContact,
    seedContactsFromConversations,
    seedContactsFromConversation,
    noteDirectMessageContact,
    buildPeerParticipantsFromContacts,
    pushContactBundle,
    replaceContactBundleWithLocal,
    restoreContactsFromBundle,
    wipeContactBackup,
} from '../contactStore';

describe('getParticipantUserId', () => {
    it('priority userId > user.id > id (legacy || semantics)', () => {
        expect(getParticipantUserId({ id: 'a', userId: 'b' })).toBe('b');
        expect(getParticipantUserId({ id: 'a', user: { id: 'c' } })).toBe('c');
        expect(getParticipantUserId({ id: 'a' })).toBe('a');
    });

    it('empty-string userId falls through to the next candidate (not ??)', () => {
        expect(getParticipantUserId({ id: 'a', userId: '' })).toBe('a');
        expect(getParticipantUserId({ id: 'a', userId: '', user: { id: 'c' } })).toBe('c');
    });

    it('empty object → empty string, not a crash', () => {
        expect(getParticipantUserId({})).toBe('');
        expect(getParticipantUserId({ id: undefined, userId: null })).toBe('');
    });
});

describe('serializeContactBundle', () => {
    it('dedupe by userId — latest lastSeenAt wins; userId order is deterministic', () => {
        const out = serializeContactBundle([
            { userId: 'b', conversationId: 'c1', firstSeenAt: 1, lastSeenAt: 10 },
            { userId: 'a', conversationId: 'c2', firstSeenAt: 2, lastSeenAt: 20 },
            { userId: 'b', conversationId: 'c3', firstSeenAt: 3, lastSeenAt: 30 },
        ]);
        const parsed = parseContactBundle(out)!;
        expect(parsed.contacts.map(c => c.userId)).toEqual(['a', 'b']);
        expect(parsed.contacts.find(c => c.userId === 'b')!.conversationId).toBe('c3');
        expect(parsed.userIds).toEqual(['a', 'b']);
    });

    it('serialize → parse round-trip mempertahankan field', () => {
        const rec: ContactRecord = {
            userId: 'u1', conversationId: 'conv1', encryptedProfile: 'ep', pqPublicKey: 'pk', signingKeyV2: null,
            firstSeenAt: 100, lastSeenAt: 200, alias: 'Budi', blocked: false
        };
        const parsed = parseContactBundle(serializeContactBundle([rec]))!;
        expect(parsed.v).toBe(1);
        expect(parsed.contacts[0]).toEqual(rec);
    });
});

describe('parseContactBundle', () => {
    it('corrupt JSON → null (fail-open, not a throw)', () => {
        expect(parseContactBundle('{{{not json')).toBeNull();
        expect(parseContactBundle('')).toBeNull();
    });

    it('unknown version / contacts not an array → null', () => {
        expect(parseContactBundle('{"v":2,"contacts":[]}')).toBeNull();
        expect(parseContactBundle('{"v":1,"contacts":"nope"}')).toBeNull();
    });

    it('invalid entries are skipped; missing fields get defaults', () => {
        const parsed = parseContactBundle(JSON.stringify({
            v: 1,
            contacts: [
                null,
                { userId: '' },
                { userId: 'ok', encryptedProfile: 5, lastSeenAt: 'not-a-number' },
            ],
        }))!;
        expect(parsed.contacts.length).toBe(1);
        const c = parsed.contacts[0]!;
        expect(c.userId).toBe('ok');
        expect(c.encryptedProfile).toBeNull();
        expect(typeof c.lastSeenAt).toBe('number');
    });
});

beforeEach(() => {
    rows.clear();
    authFetchMock.mockClear();
    authFetchMock.mockImplementation(async () => ({ success: true }));
    vi.useFakeTimers();
});

afterEach(async () => {
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
});

async function flushPush(): Promise<void> {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_500);
}

describe('contactStore CRUD', () => {
    it('upsert creates an at-rest encrypted record', async () => {
        await upsertContact({ userId: 'peer1', conversationId: 'conv1', encryptedProfile: 'ep1' });
        const row = storedContact('peer1')!;
        expect(row).toBeDefined();
        expect(row.data.startsWith('ENC1:')).toBe(true);
        const rec = await getContact('peer1');
        expect(rec!.conversationId).toBe('conv1');
        expect(rec!.encryptedProfile).toBe('ep1');
        expect(rec!.blocked).toBe(false);
    });

    it('upsert merge is non-destructive: old fields are kept when new ones are empty', async () => {
        await upsertContact({ userId: 'peer1', conversationId: 'conv1', encryptedProfile: 'ep1' });
        await upsertContact({ userId: 'peer1', conversationId: 'conv1' });
        const rec = await getContact('peer1');
        expect(rec!.encryptedProfile).toBe('ep1');
    });

    it('[docs/30 WS-F] the row timestamp column (`updatedAt`) is stored SEALED, not a plaintext number', async () => {
        await upsertContact({ userId: 'peer-time', conversationId: null });
        const row = storedContact('peer-time')!;
        expect(typeof row.updatedAt).toBe('string');
        expect(String(row.updatedAt).startsWith('ENC1:')).toBe(true);
        expect(String(row.updatedAt)).not.toContain(String(Date.now()));
        expect(await openLocalNumber(row.updatedAt)).toBe(Date.now());
    });

    it('[docs/30 WS-F] old rows (plaintext updatedAt) are still read as a fallback contact time', async () => {
        const legacyAt = 1_700_000_000_000;
        rows.set(`${CONTACTS_PREFIX}peer-legacy`, {
            userId: 'peer-legacy',
            data: 'ENC1:' + Buffer.from(JSON.stringify({ userId: 'peer-legacy', blocked: false }), 'utf8').toString('base64'),
            updatedAt: legacyAt,
        });
        const rec = await getContact('peer-legacy');
        expect(rec?.firstSeenAt).toBe(legacyAt);
        expect(rec?.lastSeenAt).toBe(legacyAt);
    });

    it('guest_/burner_/system do NOT enter the store', async () => {
        await upsertContact({ userId: 'guest_abc', conversationId: null });
        await upsertContact({ userId: 'nyx_system_id', conversationId: null });
        await upsertContact({ userId: 'burner_xyz', conversationId: null });
        expect(rows.size).toBe(0);
    });

    it('getAllContacts ordered by newest lastSeenAt first; getActiveContacts filters out blocked', async () => {
        await upsertContact({ userId: 'a1', conversationId: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(100);
        await upsertContact({ userId: 'a2', conversationId: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(100);
        await upsertContact({ userId: 'a3', conversationId: null });
        await setContactBlocked('a3', true);

        const all = await getAllContacts();
        expect(all.map(c => c.userId)).toEqual(['a3', 'a2', 'a1']);
        const active = await getActiveContacts();
        expect(active.map(c => c.userId)).toEqual(['a2', 'a1']);

        await setContactBlocked('a3', false);
        expect((await getActiveContacts()).length).toBe(3);
    });

    it('deleteContact deletes', async () => {
        await upsertContact({ userId: 'peer9', conversationId: null });
        await deleteContact('peer9');
        expect(await getContact('peer9')).toBeNull();
    });
});

describe('seedContactsFromConversations', () => {
    it('1:1 enters, group/burner/self are skipped; polymorphic participant shapes are normalized', async () => {
        await seedContactsFromConversations([
            {
                id: 'conv1', isGroup: false, participants: [
                    { id: 'me-user-id' as never, role: 'MEMBER' },
                    { id: 'x' as never, userId: 'peer-a' as never, encryptedProfile: 'ep-a', role: 'MEMBER' },
                ],
                lastMessage: null,
            } as never,
            {
                id: 'conv2', isGroup: true, participants: [
                    { id: 'peer-b' as never, role: 'MEMBER' },
                ], lastMessage: null,
            } as never,
            {
                id: 'burner_1', isGroup: false, participants: [
                    { id: 'peer-c' as never, role: 'MEMBER' },
                ], lastMessage: null,
            } as never,
        ]);
        const all = await getAllContacts();
        expect(all.map(c => c.userId)).toEqual(['peer-a']);
        expect(all[0]!.encryptedProfile).toBe('ep-a');
        expect(all[0]!.conversationId).toBe('conv1');
    });
});

describe('buildPeerParticipantsFromContacts', () => {
    it('reconstructs participants from contacts with a matching conversationId', async () => {
        await upsertContact({ userId: 'peer-a', conversationId: 'conv1', encryptedProfile: 'ep-a' });
        await upsertContact({ userId: 'peer-other', conversationId: 'conv2' });
        const peers = await buildPeerParticipantsFromContacts('conv1');
        expect(peers.length).toBe(1);
        expect(String(peers[0]!.id)).toBe('peer-a');
        expect(peers[0]!.encryptedProfile).toBe('ep-a');
        expect(peers[0]!.role).toBe('MEMBER');
    });
});

 describe('noteDirectMessageContact', () => {
    it('records an incoming message peer as a contact + triggers a UI notification', async () => {
        const listener = vi.fn();
        const unsub = subscribeToContacts(listener);
        await noteDirectMessageContact({
            conversationId: 'conv-live',
            senderId: 'peer-live',
            encryptedProfile: 'ep-live',
        });
        await vi.advanceTimersByTimeAsync(60);
        expect(listener).toHaveBeenCalledTimes(1);
        unsub();

        const row = await getContact('peer-live');
        expect(row?.conversationId).toBe('conv-live');
        expect(row?.encryptedProfile).toBe('ep-live');
        expect(row?.firstSeenAt).toBeGreaterThan(0);
    });

    it('ignores self and non-persistent identities', async () => {
        await noteDirectMessageContact({ conversationId: 'c', senderId: 'me-user-id' });
        await noteDirectMessageContact({ conversationId: 'c', senderId: 'nyx_system_id' });
        await noteDirectMessageContact({ conversationId: 'c', senderId: 'guest_abc' });
        await noteDirectMessageContact({ conversationId: 'c', senderId: 'burner_xyz' });
        expect(await getAllContacts()).toEqual([]);
    });

    it('does not downgrade existing profile/keys (non-destructive merge)', async () => {
        await upsertContact({ userId: 'peer-keep-live', conversationId: 'c1', encryptedProfile: 'ep-1' });
        await noteDirectMessageContact({ conversationId: 'c2', senderId: 'peer-keep-live' });
        const row = await getContact('peer-keep-live');
        expect(row?.encryptedProfile).toBe('ep-1');
        expect(row?.conversationId).toBe('c2');
    });
});

describe('seedContactsFromConversation', () => {
    it('conversation:new 1:1 is recorded immediately (no reload)', async () => {
        await seedContactsFromConversation({
            id: 'conv-new',
            isGroup: false,
            participants: [
                { id: 'me-user-id' },
                { id: 'peer-new', encryptedProfile: 'ep-new' },
            ],
        } as unknown as Conversation);

        const row = await getContact('peer-new');
        expect(row?.conversationId).toBe('conv-new');
        expect(row?.encryptedProfile).toBe('ep-new');
    });
});

describe('subscribeToContacts', () => {
    it('a mutation triggers the listener (debounced per burst)', async () => {
        const listener = vi.fn();
        const unsub = subscribeToContacts(listener);
        await upsertContact({ userId: 'peer-sub', conversationId: 'conv-sub' });
        await vi.advanceTimersByTimeAsync(60);
        expect(listener).toHaveBeenCalledTimes(1);
        await Promise.all([
            upsertContact({ userId: 'b1', conversationId: 'c1' }),
            upsertContact({ userId: 'b2', conversationId: 'c1' }),
            upsertContact({ userId: 'b3', conversationId: 'c1' }),
        ]);
        await vi.advanceTimersByTimeAsync(60);
        expect(listener).toHaveBeenCalledTimes(2);
        unsub();
        await upsertContact({ userId: 'b4', conversationId: 'c1' });
        await vi.advanceTimersByTimeAsync(60);
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it('a restore that adds contacts triggers the listener', async () => {
        const listener = vi.fn();
        const unsub = subscribeToContacts(listener);
        const bundleJson = JSON.stringify({
            v: 1,
            contacts: [
                { userId: 'peer-remote-x', conversationId: 'conv-x', firstSeenAt: 1, lastSeenAt: 2 },
            ],
            userIds: ['peer-remote-x'],
        });
        authFetchMock.mockImplementation(async () => ({
            encryptedBundle: 'ENC1:' + Buffer.from(bundleJson, 'utf8').toString('base64'),
        }));
        const { restoreContactsFromBundle } = await import('../contactStore');
        await restoreContactsFromBundle();
        await vi.advanceTimersByTimeAsync(60);
        expect(listener).toHaveBeenCalledTimes(1);
        unsub();
    });
});

describe('pushContactBundle / restore', () => {
    it('push sends an encrypted blob + version (deterministic hash)', async () => {
        await upsertContact({ userId: 'peer1', conversationId: 'conv1' });
        await flushPush();

        expect(authFetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = authFetchMock.mock.calls[0] as unknown as [string, { method: string; body: string }];
        expect(url).toBe('/api/users/me/contact-bundle');
        expect(init.method).toBe('PUT');
        const body = JSON.parse(init.body) as { encryptedBundle: string; version: number };
        expect(body.encryptedBundle.startsWith('ENC1:')).toBe(true);
        expect(body.version).toBeGreaterThan(0);

        await pushContactBundle();
        expect(authFetchMock).toHaveBeenCalledTimes(1);
    });

    it('version is always a 31-bit hash (safe for Zod safe-int + Postgres Int column)', async () => {
        const MAX_DB_INT = 0x7fffffff;
        for (let i = 0; i < 5; i++) {
            await upsertContact({ userId: `peer-bound-${i}`, conversationId: `conv-bound-${i}`, alias: `n${i}` });
            await flushPush();
            const [url, init] = authFetchMock.mock.calls.at(-1) as unknown as [string, { method: string; body: string }];
            expect(url).toBe('/api/users/me/contact-bundle');
            const body = JSON.parse(init.body) as { version: number };
            expect(Number.isSafeInteger(body.version)).toBe(true);
            expect(body.version).toBeGreaterThanOrEqual(0);
            expect(body.version).toBeLessThanOrEqual(MAX_DB_INT);
        }
    });

    it('restore adds ONLY contacts not yet present locally; local wins', async () => {
        await upsertContact({ userId: 'peer-local', conversationId: 'conv-local', encryptedProfile: 'local' });
        await flushPush();
        authFetchMock.mockClear();

        const bundleJson = JSON.stringify({
            v: 1,
            contacts: [
                { userId: 'peer-local', conversationId: 'conv-server', encryptedProfile: 'server', firstSeenAt: 1, lastSeenAt: 2 },
                { userId: 'peer-remote', conversationId: 'conv-server2', encryptedProfile: 'remote', firstSeenAt: 1, lastSeenAt: 2 },
            ],
            userIds: ['peer-local', 'peer-remote'],
        });
        authFetchMock.mockImplementation(async () => ({
            encryptedBundle: 'ENC1:' + Buffer.from(bundleJson, 'utf8').toString('base64'),
        }));

        const added = await restoreContactsFromBundle();
        expect(added).toBe(1);
        expect((await getContact('peer-local'))!.encryptedProfile).toBe('local');
        expect((await getContact('peer-remote'))!.encryptedProfile).toBe('remote');
    });

    it('corrupt bundle → restore does not delete local contacts (fail-open)', async () => {
        await upsertContact({ userId: 'peer-keep', conversationId: null });
        authFetchMock.mockImplementation(async () => ({
            encryptedBundle: 'ENC1:' + Buffer.from('{{{korup', 'utf8').toString('base64'),
        }));
        const added = await restoreContactsFromBundle();
        expect(added).toBe(0);
        expect(await getContact('peer-keep')).not.toBeNull();
        expect(authFetchMock).toHaveBeenCalledTimes(1);
    });

    it('bundle cannot be opened (sealed by another identity) → restore fails open without PUT', async () => {
        authFetchMock.mockImplementation(async () => ({
            encryptedBundle: 'SEALED-BY-ANOTHER-IDENTITY',
        }));
        const added = await restoreContactsFromBundle();
        expect(added).toBe(0);
        expect(authFetchMock).toHaveBeenCalledTimes(1);
    });

    it('push fails (server error) does NOT throw — best-effort backup', async () => {
        authFetchMock.mockImplementation(async () => { throw new Error('network down'); });
        await upsertContact({ userId: 'peer1', conversationId: null });
        await flushPush();
        expect(await getContact('peer1')).not.toBeNull();
    });

    it('a routine push with an empty list sends nothing', async () => {
        expect(rows.size).toBe(0);
        await pushContactBundle();
        expect(authFetchMock).not.toHaveBeenCalled();
    });

    it('replaceContactBundleWithLocal writes an EMPTY bundle (link path)', async () => {
        await replaceContactBundleWithLocal();

        expect(authFetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = authFetchMock.mock.calls[0] as unknown as [string, { method: string; body: string }];
        expect(url).toBe('/api/users/me/contact-bundle');
        expect(init.method).toBe('PUT');
        const body = JSON.parse(init.body) as { encryptedBundle: string; version: number };
        expect(body.encryptedBundle.startsWith('ENC1:')).toBe(true);
        const plain = Buffer.from(body.encryptedBundle.slice(5), 'base64').toString('utf8');
        expect(JSON.parse(plain)).toEqual({ v: 1, contacts: [], userIds: [] });
        expect(Number.isSafeInteger(body.version)).toBe(true);
    });

    it('replace is cancelled — not overwritten with a guess — when the vault cannot seal', async () => {
        const record = { userId: 'peer-vault', conversationId: null, firstSeenAt: 1, lastSeenAt: 2 };
        rows.set(`${CONTACTS_PREFIX}peer-vault`, {
            userId: 'peer-vault',
            data: 'ENC1:' + Buffer.from(JSON.stringify(record), 'utf8').toString('base64'),
            updatedAt: 0,
        });
        const { encryptVaultText } = await import('../shadowVaultDb');
        vi.mocked(encryptVaultText).mockRejectedValueOnce(new Error('Vault locked'));

        await replaceContactBundleWithLocal();

        expect(authFetchMock).not.toHaveBeenCalled();
        expect(rows.has(`${CONTACTS_PREFIX}peer-vault`)).toBe(true);
    });

    it('wipe deletes local + server', async () => {
        await upsertContact({ userId: 'peer1', conversationId: null });
        await flushPush();
        authFetchMock.mockClear();
        authFetchMock.mockImplementation(async () => ({ success: true }));
        await wipeContactBackup();
        expect(rows.size).toBe(0);
        const [url, init] = authFetchMock.mock.calls[0] as unknown as [string, { method: string }];
        expect(url).toBe('/api/users/me/contact-bundle');
        expect(init.method).toBe('DELETE');
    });
});
