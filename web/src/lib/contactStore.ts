// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


import type { ContactRow } from './storage/types';
import {
    asUserId,
    getParticipantUserId,
    parseContactBundle,
    serializeContactBundle,
    type ContactRecord,
    type Conversation,
    type UserId,
} from '@nyx/shared';
import { encryptVaultText, decryptVaultText } from './shadowVaultDb';
import { openLocalNumber, sealLocalNumber } from './localAtRest';
import { openSqliteKvStore } from './storage/sqliteMessages';
import type { KvStore } from './storage/types';

const CONTACT_KEY_PREFIX = 'contacts:';

interface ContactBackend {
    get(userId: UserId): Promise<ContactRow | undefined>;
    put(row: ContactRow): Promise<void>;
    delete(userId: UserId): Promise<void>;
    all(): Promise<ContactRow[]>;
    clear(): Promise<void>;
}

function sqliteContacts(kv: KvStore): ContactBackend {
    const keyOf = (userId: UserId) => `${CONTACT_KEY_PREFIX}${userId}`;
    const contactKeys = async () =>
        (await kv.keys()).filter((key) => key.startsWith(CONTACT_KEY_PREFIX));
    return {
        get: (userId) => kv.get<ContactRow>(keyOf(userId)),
        put: async (row) => { await kv.put({ key: keyOf(row.userId), value: row }); },
        delete: async (userId) => { await kv.delete(keyOf(userId)); },
        all: async () => {
            const rows: ContactRow[] = [];
            for (const key of await contactKeys()) {
                const row = await kv.get<ContactRow>(key);
                if (row) rows.push(row);
            }
            return rows;
        },
        clear: async () => {
            for (const key of await contactKeys()) await kv.delete(key);
        },
    };
}

async function getContactBackend(): Promise<ContactBackend> {
    return sqliteContacts(await openSqliteKvStore());
}

function isPersistableUserId(userId: string): boolean {
    return (
        userId.length > 0 &&
        userId !== 'nyx_system_id' &&
        !userId.startsWith('guest_') &&
        !userId.startsWith('burner_')
    );
}

async function encryptRecord(record: ContactRecord): Promise<string> {
    return encryptVaultText(JSON.stringify(record));
}

async function decryptRow(row: ContactRow): Promise<ContactRecord | null> {
    const plain = await decryptVaultText(row.data);
    if (!plain) return null;
    try {
        const parsed = JSON.parse(plain) as Partial<ContactRecord>;
        if (typeof parsed.userId !== 'string' || parsed.userId.length === 0) return null;
        const rowUpdatedAt = (await openLocalNumber(row.updatedAt)) ?? 0;
        return {
            userId: parsed.userId,
            conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
            encryptedProfile: typeof parsed.encryptedProfile === 'string' ? parsed.encryptedProfile : null,
            pqPublicKey: typeof parsed.pqPublicKey === 'string' ? parsed.pqPublicKey : undefined,
            firstSeenAt: typeof parsed.firstSeenAt === 'number' ? parsed.firstSeenAt : rowUpdatedAt,
            lastSeenAt: typeof parsed.lastSeenAt === 'number' ? parsed.lastSeenAt : rowUpdatedAt,
            alias: typeof parsed.alias === 'string' ? parsed.alias : undefined,
            blocked: parsed.blocked === true,
        };
    } catch {
        return null;
    }
}

function nowMs(): number {
    return Date.now();
}

const contactListeners = new Set<() => void>();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

function notifyContactsChanged(): void {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
        notifyTimer = null;
        for (const l of contactListeners) {
            try { l(); } catch {  }
        }
    }, 50);
}

export function subscribeToContacts(listener: () => void): () => void {
    contactListeners.add(listener);
    return () => { contactListeners.delete(listener); };
}

export async function upsertContact(input: {
    userId: string;
    conversationId?: string | null;
    encryptedProfile?: string | null;
    pqPublicKey?: string;
    alias?: string;
    blocked?: boolean;
}): Promise<void> {
    if (!isPersistableUserId(input.userId)) return;
    const userId = asUserId(input.userId);
    const now = nowMs();

    const backend = await getContactBackend();
    const existing = await backend.get(userId);
    const prev = existing ? await decryptRow(existing) : null;

    const record: ContactRecord = {
        userId,
        conversationId: input.conversationId ?? prev?.conversationId ?? null,
        encryptedProfile: input.encryptedProfile ?? prev?.encryptedProfile ?? null,
        pqPublicKey: input.pqPublicKey ?? prev?.pqPublicKey,
        alias: input.alias ?? prev?.alias,
        blocked: input.blocked ?? prev?.blocked ?? false,
        firstSeenAt: prev?.firstSeenAt ?? now,
        lastSeenAt: now,
    };

    try {
        await backend.put({
            userId,
            data: await encryptRecord(record),
            updatedAt: (await sealLocalNumber(now)) ?? 0,
        });
    } catch (e) {
        console.warn('[ContactStore] Kontak tidak disimpan (at-rest seal tidak tersedia):', e);
        return;
    }

    void scheduleContactBundlePush();
    notifyContactsChanged();
}

export async function setContactBlocked(userId: string, blocked: boolean): Promise<void> {
    if (!isPersistableUserId(userId)) return;
    await upsertContact({ userId, conversationId: null, blocked });
}

export async function deleteContact(userId: string): Promise<void> {
    const backend = await getContactBackend();
    await backend.delete(asUserId(userId));
    void scheduleContactBundlePush();
    notifyContactsChanged();
}

export async function saveContactRecord(record: ContactRecord): Promise<void> {
    if (!isPersistableUserId(record.userId)) return;
    const now = nowMs();
    try {
        const backend = await getContactBackend();
        await backend.put({
            userId: asUserId(record.userId),
            data: await encryptRecord(record),
            updatedAt: (await sealLocalNumber(record.lastSeenAt || now)) ?? 0,
        });
    } catch (e) {
        console.warn('[ContactStore] Kontak hasil impor tidak disimpan (at-rest seal tidak tersedia):', e);
        return;
    }
    void scheduleContactBundlePush();
    notifyContactsChanged();
}

export async function getAllContacts(): Promise<ContactRecord[]> {
    const rows = await (await getContactBackend()).all();
    const records = await Promise.all(rows.map(decryptRow));
    return records
        .filter((r): r is ContactRecord => r !== null)
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

export async function getActiveContacts(): Promise<ContactRecord[]> {
    const all = await getAllContacts();
    return all.filter(c => !c.blocked);
}

export async function getContact(userId: string): Promise<ContactRecord | null> {
    const row = await (await getContactBackend()).get(asUserId(userId));
    if (!row) return null;
    return decryptRow(row);
}

export async function seedContactsFromConversation(conv: Conversation): Promise<void> {
    await seedContactsFromConversations([conv]);
}

export async function noteDirectMessageContact(input: {
    conversationId: string;
    senderId: string;
    encryptedProfile?: string | null;
}): Promise<void> {
    const { useAuthStore } = await import('@store/auth');
    const meId = useAuthStore.getState().user?.id;
    if (!meId || input.senderId === meId) return;
    if (!isPersistableUserId(input.senderId)) return;
    await upsertContact({
        userId: input.senderId,
        conversationId: input.conversationId,
        encryptedProfile: input.encryptedProfile ?? null,
    });
}

export async function seedContactsFromConversations(conversations: Conversation[]): Promise<void> {
    const { useAuthStore } = await import('@store/auth');
    const meId = useAuthStore.getState().user?.id;
    if (!meId) return;

    const updates: Array<Parameters<typeof upsertContact>[0]> = [];
    for (const conv of conversations) {
        if (conv.isGroup || conv.id.startsWith('burner_')) continue;
        for (const p of conv.participants) {
            const uid = getParticipantUserId(p);
            if (!uid || uid === meId || !isPersistableUserId(uid)) continue;
            updates.push({
                userId: uid,
                conversationId: conv.id,
                encryptedProfile: p.encryptedProfile ?? null,
                pqPublicKey: p.pqPublicKey,
            });
        }
    }
    for (const u of updates) {
        await upsertContact(u);
    }
}

export async function buildPeerParticipantsFromContacts(conversationId: string): Promise<Array<{ id: ReturnType<typeof asUserId>; name: string; encryptedProfile: string | null; role: 'MEMBER' }>> {
    const contacts = await getAllContacts();
    const peers = contacts.filter(c => c.conversationId === conversationId);
    if (peers.length === 0) return [];
    const { useAuthStore } = await import('@store/auth');
    const meId = useAuthStore.getState().user?.id;
    return peers
        .filter(c => c.userId !== meId)
        .map(c => ({
            id: asUserId(c.userId),
            name: '',
            encryptedProfile: c.encryptedProfile ?? null,
            role: 'MEMBER' as const,
        }));
}

let bundlePushTimer: ReturnType<typeof setTimeout> | null = null;
let lastPushedVersion = 0;
let pushInFlight: Promise<void> | null = null;

export function scheduleContactBundlePush(): void {
    if (bundlePushTimer) clearTimeout(bundlePushTimer);
    bundlePushTimer = setTimeout(() => {
        bundlePushTimer = null;
        void pushContactBundle();
    }, 10_000);
}

export interface ContactBundlePushOptions {
    force?: boolean;
}

export async function pushContactBundle(options: ContactBundlePushOptions = {}): Promise<void> {
    if (pushInFlight) return pushInFlight;
    pushInFlight = (async () => {
        try {
            const contacts = await getAllContacts();
            if (contacts.length === 0 && !options.force) return;
            const bundleJson = serializeContactBundle(contacts);
            let version = await computeBundleVersion(bundleJson);
            if (!Number.isSafeInteger(version) || version < 0) version = hashFallback(bundleJson);
            if (version === lastPushedVersion) return;

            const { authFetch } = await import('@lib/api');
            await authFetch('/api/users/me/contact-bundle', {
                method: 'PUT',
                body: JSON.stringify({
                    encryptedBundle: await encryptVaultText(bundleJson),
                    version
                }),
            });
            lastPushedVersion = version;
        } catch (e) {
            console.warn('[ContactStore] Bundle push gagal (akan diulang saat perubahan berikutnya):', e);
        } finally {
            pushInFlight = null;
        }
    })();
    return pushInFlight;
}

export async function replaceContactBundleWithLocal(): Promise<void> {
    await pushContactBundle({ force: true });
}

async function computeBundleVersion(bundleJson: string): Promise<number> {
    const sodium = await (await import('@lib/sodiumInitializer')).getSodium();
    if (!sodium) return hashFallback(bundleJson);
    const bytes = sodium.crypto_generichash(8, sodium.from_string(bundleJson));
    const view = new DataView(bytes.buffer);
    return Number(view.getBigUint64(0) & 0x7fffffffn);
}

function hashFallback(s: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h & 0x7fffffff;
}

export async function restoreContactsFromBundle(): Promise<number> {
    try {
        const { authFetch } = await import('@lib/api');
        const res = await authFetch<{ encryptedBundle: string | null } | null>('/api/users/me/contact-bundle');
        if (!res?.encryptedBundle) return 0;

        const bundleJson = await decryptVaultText(res.encryptedBundle);
        if (!bundleJson) {
            console.warn(
                '[ContactStore] Bundle server tidak bisa dibuka identitas ini (kemungkinan disegel identitas sebelum link)' +
                ' — kontak lokal dipertahankan; blob diganti saat push berikutnya'
            );
            return 0;
        }
        const bundle = parseContactBundle(bundleJson);
        if (!bundle) {
            console.warn('[ContactStore] Bundle korup/tak dikenal — kontak lokal dipertahankan');
            return 0;
        }

        const backend = await getContactBackend();
        const known = new Set((await backend.all()).map(r => String(r.userId)));
        const now = nowMs();
        let added = 0;
        for (const c of bundle.contacts) {
            if (known.has(c.userId)) continue;
            await backend.put({
                userId: asUserId(c.userId),
                data: await encryptRecord(c),
                updatedAt: (await sealLocalNumber(now)) ?? now,
            });
            added++;
        }
        if (added > 0) notifyContactsChanged();
        return added;
    } catch (e) {
        console.warn('[ContactStore] Bundle restore gagal:', e);
        return 0;
    }
}

export async function wipeContactBackup(): Promise<void> {
    try {
        const { authFetch } = await import('@lib/api');
        await authFetch('/api/users/me/contact-bundle', { method: 'DELETE' });
    } catch (_e) {  }
    await (await getContactBackend()).clear();
    lastPushedVersion = 0;
    notifyContactsChanged();
}

export function getLastPushedVersion(): number {
    return lastPushedVersion;
}

export { serializeContactBundle, parseContactBundle };
export type { ContactRecord };
