// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { profileKeys, rosterState, sendMessageMock } = vi.hoisted(() => ({
    profileKeys: new Map<string, string>(),
    rosterState: { members: [] as Array<Record<string, unknown>> },
    sendMessageMock: vi.fn(async () => {}),
}));

vi.mock('@store/conversation', () => ({
    useConversationStore: {
        getState: () => ({
            conversations: [
                { id: 'conv1', isGroup: true, decryptedMetadata: { v: 3, members: rosterState.members } },
            ],
        }),
    },
}));

vi.mock('@store/auth', () => ({
    useAuthStore: {
        getState: () => ({ user: { id: 'me-user' } }),
    },
}));

vi.mock('@lib/keychainDb', () => ({
    getProfileKey: async (userId: string) => profileKeys.get(userId),
    saveProfileKey: async (userId: string, key: string) => {
        profileKeys.set(userId, key);
    },
}));

vi.mock('@store/message', () => ({
    useMessageStore: {
        getState: () => ({
            sendMessage: sendMessageMock,
        }),
    },
}));

import { parseGroupMembers } from '@nyx/shared';
import {
    mergeMyProfileKeyIntoRoster,
    applyGroupProfileKeys,
    shouldFireProfileSync,
    maybeFireProfileSync,
    resetProfileSyncState,
} from '../groupProfileKeys';

const ROSTER: Array<{ userId: string; role: string; joinedAtGeneration: number; profileKey?: string }> = [
    { userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1 },
    { userId: 'peer-a', role: 'MEMBER', joinedAtGeneration: 1 },
    { userId: 'peer-b', role: 'ADMIN', joinedAtGeneration: 1 },
];

describe('parseGroupMembers — field profileKey (shared)', () => {
    it('mempertahankan profileKey string valid', () => {
        const roster = [
            { userId: 'u1', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 'k1' },
        ];
        expect(parseGroupMembers(roster)).toEqual(roster);
    });

    it('drops non-string / empty profileKey (strict whitelist)', () => {
        const out = parseGroupMembers([
            { userId: 'u1', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 123 },
            { userId: 'u2', role: 'MEMBER', joinedAtGeneration: 1, profileKey: '' },
            { userId: 'u3', role: 'MEMBER', joinedAtGeneration: 1 },
        ]);
        expect(out[0]!.profileKey).toBeUndefined();
        expect(out[1]!.profileKey).toBeUndefined();
        expect(out[2]!.profileKey).toBeUndefined();
    });
});

describe('mergeMyProfileKeyIntoRoster (metadata writer)', () => {
    beforeEach(() => {
        profileKeys.clear();
        resetProfileSyncState();
    });

    it('injects MY OWN key into my roster entry (not someone else\'s)', async () => {
        profileKeys.set('me-user', 'k-me');
        const members = ROSTER.map(m => ({ ...m }));
        await mergeMyProfileKeyIntoRoster(members);
        expect(members.find(m => m.userId === 'me-user')!.profileKey).toBe('k-me');
        expect(members.find(m => m.userId === 'peer-a')!.profileKey).toBeUndefined();
        expect(members.find(m => m.userId === 'peer-b')!.profileKey).toBeUndefined();
    });

    it('no key in the keychain → roster stays plain (no error)', async () => {
        const members = ROSTER.map(m => ({ ...m }));
        await mergeMyProfileKeyIntoRoster(members);
        expect(members.every(m => m.profileKey === undefined)).toBe(true);
    });
});

describe('applyGroupProfileKeys (pembaca metadata)', () => {
    beforeEach(() => {
        profileKeys.clear();
        resetProfileSyncState();
        sendMessageMock.mockClear();
    });

    it('stores peer keys (first-wins) — existing peer keys are NOT overwritten', async () => {
        profileKeys.set('peer-a', 'old');
        rosterState.members = [
            { userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 'k-me' },
            { userId: 'peer-a', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 'new' },
        ];
        const summary = await applyGroupProfileKeys('conv1', rosterState.members);
        expect(profileKeys.get('peer-a')).toBe('old');
        expect(summary.withKeys).toBe(1);
        expect(summary.mine).toBe(true);
        expect(sendMessageMock).not.toHaveBeenCalled();
    });

    it('passive member case: my entry has no key → triggers PROFILE_SYNC once', async () => {
        rosterState.members = [
            { userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1 },
            { userId: 'peer-a', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 'k-a' },
        ];
        profileKeys.set('me-user', 'k-me');
        await applyGroupProfileKeys('conv1', rosterState.members);
        await new Promise(r => setTimeout(r, 0));
        expect(sendMessageMock).toHaveBeenCalledTimes(1);
        const [convId, payload] = sendMessageMock.mock.calls[0] as unknown as [string, { content: string; isSilent: boolean }];
        expect(convId).toBe('conv1');
        expect(payload.isSilent).toBe(true);
        expect(JSON.parse(payload.content)).toEqual({ type: 'PROFILE_SYNC', profileKey: 'k-me' });
    });

    it('dedupe: a second PROFILE_SYNC for the same conversation does not resend', async () => {
        rosterState.members = [{ userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1 }];
        profileKeys.set('me-user', 'k-me');
        await maybeFireProfileSync('conv1');
        const again = await maybeFireProfileSync('conv1');
        expect(again).toBe(false);
        expect(sendMessageMock).toHaveBeenCalledTimes(1);
    });

    it('shouldFireProfileSync: false when my entry already carries a key', async () => {
        rosterState.members = [
            { userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1, profileKey: 'k-me' },
        ];
        expect(await shouldFireProfileSync('conv1')).toBe(false);
    });

    it('a PROFILE_SYNC sender without a key in the keychain → does not send', async () => {
        rosterState.members = [{ userId: 'me-user', role: 'MEMBER', joinedAtGeneration: 1 }];
        expect(await maybeFireProfileSync('conv2')).toBe(false);
        expect(sendMessageMock).not.toHaveBeenCalled();
    });
});
