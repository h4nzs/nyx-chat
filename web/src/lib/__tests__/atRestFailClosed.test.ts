// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest';

const authState: { seed: Uint8Array | undefined } = { seed: undefined };
const cryptoState = { failEncrypt: false };

vi.mock('@store/auth', () => ({
    useAuthStore: {
        getState: () => ({
            getMasterSeedIfUnlocked: () => authState.seed,
        }),
    },
}));

vi.mock('@lib/crypto-worker-proxy', () => ({
    worker_encrypt_session_key: vi.fn(async (bytes: Uint8Array) => {
        if (cryptoState.failEncrypt) throw new Error('worker down');
        return bytes.slice().reverse();
    }),
    worker_decrypt_session_key: vi.fn(async (bytes: Uint8Array) => bytes.slice().reverse()),
}));

vi.mock('@lib/sodiumInitializer', () => ({
    getSodium: async () => ({
        to_base64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''),
        from_base64: (value: string) => new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
        base64_variants: { URLSAFE_NO_PADDING: 1 },
    }),
}));

const {
    AT_REST_PREFIX,
    AtRestSealUnavailableError,
    decryptValueAtRest,
    encryptValueAtRest,
} = await import('@lib/keychainDb');
const { sealLocalFlag, sealLocalNumber, sealLocalText } = await import('@lib/localAtRest');

beforeEach(() => {
    authState.seed = undefined;
    cryptoState.failEncrypt = false;
});

describe('encryptValueAtRest — fail-closed (audit D7)', () => {
    it('locked vault: throws AtRestSealUnavailableError instead of returning plaintext', async () => {
        const value = '1700000000';
        await expect(encryptValueAtRest(value)).rejects.toBeInstanceOf(AtRestSealUnavailableError);
        await expect(encryptValueAtRest(value)).rejects.not.toBe(value);
    });

    it('encryption worker fails: the error propagates, no plaintext fallback', async () => {
        authState.seed = new Uint8Array(32).fill(7);
        cryptoState.failEncrypt = true;
        await expect(encryptValueAtRest('secret')).rejects.toThrow('worker down');
    });

    it('masterSeed available: the result is always an ENC1 envelope and can be opened again', async () => {
        authState.seed = new Uint8Array(32).fill(7);
        const sealed = await encryptValueAtRest('secret');

        expect(sealed.startsWith(AT_REST_PREFIX)).toBe(true);
        expect(sealed).not.toContain('secret');
        expect(await decryptValueAtRest(sealed)).toBe('secret');
    });

    it('an already sealed value is returned as-is (idempotent, no worker)', async () => {
        const already = `${AT_REST_PREFIX}abc`;
        expect(await encryptValueAtRest(already)).toBe(already);
    });

    it('OLD plaintext rows are still readable (read compatibility, not write)', async () => {
        expect(await decryptValueAtRest('1700000000')).toBe('1700000000');
    });
});

describe('helper sealLocal* mewarisi fail-closed', () => {
    it('without masterSeed: sealLocalText/Number/Flag throw, no plaintext is written', async () => {
        await expect(sealLocalText('user-1')).rejects.toBeInstanceOf(AtRestSealUnavailableError);
        await expect(sealLocalNumber(42)).rejects.toBeInstanceOf(AtRestSealUnavailableError);
        await expect(sealLocalFlag(true)).rejects.toBeInstanceOf(AtRestSealUnavailableError);
    });

    it('empty/invalid values stay null (not an error): optional columns may be empty', async () => {
        expect(await sealLocalText('')).toBeNull();
        expect(await sealLocalNumber(Number.NaN)).toBeNull();
        expect(await sealLocalFlag(null)).toBeNull();
    });
});
