// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { ramProfiles, persistedProfiles, profileKeys, decryptProfileMock, resolveAvatarMock } = vi.hoisted(() => ({
    ramProfiles: new Map<string, unknown>(),
    persistedProfiles: new Map<string, { id: string; name: string; avatarUrl: string | null; avatarKey?: string | null; avatarType?: string | null; description: string | null; encryptedHash: string; updatedAt: number | string }>(),
    profileKeys: new Map<string, string>(),
    decryptProfileMock: vi.fn(async (_ep: string, _key: string) => JSON.stringify({ name: 'Peer Name', username: 'peer', avatarUrl: null })),
    resolveAvatarMock: vi.fn(async () => 'blob:decrypted-avatar'),
}));

vi.mock('@lib/encryptedAvatar', () => ({ resolveAvatarObjectUrl: resolveAvatarMock }));

vi.mock('@lib/crypto-worker-proxy', () => ({
    decryptProfile: (...args: unknown[]) => decryptProfileMock(...(args as [string, string])),
}));

vi.mock('@lib/keychainDb', () => ({
    AT_REST_PREFIX: 'ENC1:',
    getProfileKey: async (userId: string) => profileKeys.get(userId),
    encryptValueAtRest: async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64'),
    decryptValueAtRest: async (stored: string) =>
        stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null,
}));

vi.mock('@lib/storage/appStorage', () => ({
    getAppRow: async (_table: string, id: string) => persistedProfiles.get(id),
    putAppRow: async (_table: string, _id: string, row: { id: string; name: string; avatarUrl: string | null; avatarKey?: string | null; avatarType?: string | null; description: string | null; encryptedHash: string; updatedAt: number | string }) => {
        persistedProfiles.set(row.id, row);
    },
}));

import { useProfileStore, hydrateProfileForPlainId } from '../profile';

const EP = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('profileStore dual-write alias plain-id', () => {
    beforeEach(() => {
        ramProfiles.clear();
        persistedProfiles.clear();
        profileKeys.clear();
        decryptProfileMock.mockClear();
        resolveAvatarMock.mockClear();
        useProfileStore.setState({ profiles: {} });
    });

    it('encrypted avatar: ciphertext URL + key stored, the UI receives an object URL', async () => {
        profileKeys.set('peerAva', 'pk');
        decryptProfileMock.mockResolvedValueOnce(JSON.stringify({
            name: 'Ava',
            avatarUrl: 'https://cdn.example/avatars/cipher',
            avatarKey: 'file-key',
            avatarType: 'image/webp',
        }));

        const res = await useProfileStore.getState().decryptAndCache('peerAva', EP);

        expect(res.avatarUrl).toBe('blob:decrypted-avatar');
        expect(res.avatarCipherUrl).toBe('https://cdn.example/avatars/cipher');
        expect(resolveAvatarMock).toHaveBeenCalledWith(
            'https://cdn.example/avatars/cipher',
            'file-key',
            'image/webp',
        );
        const row = persistedProfiles.get('peerAva');
        expect(row?.avatarUrl).toBe('https://cdn.example/avatars/cipher');
        expect(row?.avatarKey).toBe('file-key');
        expect(row?.avatarType).toBe('image/webp');
    });

    it('successful decryption writes the composite key AND the plain-id alias', async () => {
        profileKeys.set('peer1', 'k1');
        const parsed = await useProfileStore.getState().decryptAndCache('peer1', EP);
        expect(parsed.name).toBe('Peer Name');
        const profiles = useProfileStore.getState().profiles;
        expect(profiles[`peer1_${EP.substring(0, 32)}`]).toBeDefined();
        expect(profiles['peer1']).toBeDefined();
        expect(profiles['peer1']!.name).toBe('Peer Name');
    });

    it('getCacheOnly does NOT use the plain-id alias for a different ep (stale profile)', async () => {
        const OLD_EP = 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
        useProfileStore.setState({
            profiles: {
                [`peer2_${OLD_EP.substring(0, 32)}`]: { name: 'Old Avatar', avatarUrl: 'https://cdn/old.png', description: null },
                peer2: { name: 'Old Avatar', avatarUrl: 'https://cdn/old.png', description: null },
            },
        });

        const res = await useProfileStore.getState().getCacheOnly('peer2', EP);
        expect(res).toBeNull();

        profileKeys.set('peer2', 'k2');
        const fresh = await useProfileStore.getState().decryptAndCache('peer2', EP);
        expect(fresh.name).toBe('Peer Name');
        expect(useProfileStore.getState().profiles['peer2']!.name).toBe('Peer Name');
        expect(decryptProfileMock).toHaveBeenCalledTimes(1);
    });

    it('getCacheOnly uses the SQLite cache when encryptedHash MATCHES even if a stale alias exists', async () => {
        useProfileStore.setState({ profiles: { peer7: { name: 'Alias Basi', avatarUrl: null, description: null } } });
        persistedProfiles.set('peer7', { id: 'peer7', name: 'SQLite Fresh', avatarUrl: null, description: null, encryptedHash: EP, updatedAt: 1 });
        const res = await useProfileStore.getState().getCacheOnly('peer7', EP);
        expect(res?.name).toBe('SQLite Fresh');
    });

    it('decryptAndCache WITHOUT ep returns the alias RAM cache without decryption', async () => {
        useProfileStore.setState({ profiles: { peer3: { name: 'Cached', avatarUrl: null, description: null } } });
        const res = await useProfileStore.getState().decryptAndCache('peer3', null);
        expect(res?.name).toBe('Cached');
        expect(decryptProfileMock).not.toHaveBeenCalled();
    });

    it('decryptAndCache WITH ep does NOT short-circuit on the alias — stale profile is updated', async () => {
        useProfileStore.setState({ profiles: { peer3: { name: 'Old Name', avatarUrl: null, description: null } } });
        profileKeys.set('peer3', 'k3');
        const res = await useProfileStore.getState().decryptAndCache('peer3', EP);
        expect(res?.name).toBe('Peer Name');
        expect(decryptProfileMock).toHaveBeenCalledTimes(1);
        const profiles = useProfileStore.getState().profiles;
        expect(profiles['peer3']!.name).toBe('Peer Name');
        expect(profiles[`peer3_${EP.substring(0, 32)}`]).toBeDefined();
    });

    it('no profileKey → fallback "Encrypted User" (no alias — do not cache a fake name)', async () => {
        const res = await useProfileStore.getState().decryptAndCache('peer4', EP);
        expect(res?.name).toBe('Encrypted User');
        expect(useProfileStore.getState().profiles['peer4']).toBeUndefined();
    });

    it('cache SQLite hit (encryptedHash cocok) mengisi RAM komposit + alias', async () => {
        persistedProfiles.set('peer5', { id: 'peer5', name: 'SQLite Name', avatarUrl: null, description: null, encryptedHash: EP, updatedAt: 1 });
        const res = await useProfileStore.getState().decryptAndCache('peer5', EP);
        expect(res?.name).toBe('SQLite Name');
        const profiles = useProfileStore.getState().profiles;
        expect(profiles['peer5']).toBeDefined();
        expect(profiles[`peer5_${EP.substring(0, 32)}`]).toBeDefined();
        expect(decryptProfileMock).not.toHaveBeenCalled();
    });

    it('SQLite cache hit with a DIFFERENT encryptedHash is ignored (not the same profile)', async () => {
        persistedProfiles.set('peer6', { id: 'peer6', name: 'Stale', avatarUrl: null, description: null, encryptedHash: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', updatedAt: 1 });
        const res = await useProfileStore.getState().getCacheOnly('peer6', EP);
        expect(res).toBeNull();
    });

    it('hydrateProfileForPlainId: RAM → SQLite cache → decrypt (with ep) → null', async () => {
        expect(await hydrateProfileForPlainId('h1')).toBeNull();

        persistedProfiles.set('h2', { id: 'h2', name: 'From SQLite cache', avatarUrl: null, description: null, encryptedHash: EP, updatedAt: 1 });
        expect(await hydrateProfileForPlainId('h2')).toMatchObject({ name: 'From SQLite cache' });
        expect(useProfileStore.getState().profiles['h2']).toBeDefined();

        profileKeys.set('h3', 'k3');
        expect(await hydrateProfileForPlainId('h3', EP)).toMatchObject({ name: 'Peer Name' });
        expect(useProfileStore.getState().profiles['h3']).toBeDefined();
    });
});
