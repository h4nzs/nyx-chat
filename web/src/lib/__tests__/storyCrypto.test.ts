import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as sodiumExports from 'libsodium-wrappers';

/**
 * [AUDIT 2026-12-06] Enkripsi story (storyCrypto).
 *
 * Story memakai XChaCha20-Poly1305 dengan kunci acak per story; kalau seal/open
 * rusak, cerita tidak bisa dibuka lagi (dan tidak ada jalur pemulihan). Uji ini
 * mengunci round-trip JSON (termasuk unicode/nested), kunci acak 32 byte, dan
 * fail-closed saat kunci salah atau ciphertext diubah.
 *
 * Hanya proxy crypto worker yang di-stub (worker tidak bisa hidup di test);
 * primitif AEAD yang dipakai adalah libsodium asli.
 */

const holder = vi.hoisted(() => ({ sodium: undefined as unknown as typeof import('libsodium-wrappers') }));
const sodium = (sodiumExports as unknown as { default?: typeof sodiumExports }).default ?? sodiumExports;

vi.mock('@utils/crypto', () => ({
    getSodiumLib: async () => holder.sodium,
}));

vi.mock('@lib/crypto-worker-proxy', () => {
    const toB64 = (bytes: Uint8Array) =>
        Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const fromB64 = (value: string) =>
        new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));

    return {
        worker_generate_random_key: async () => holder.sodium.randombytes_buf(32),
        // Envelope kanonik: base64url(nonce(24) || ciphertext), sama dengan worker asli.
        workerXChaChaSeal: async (keyB64: string, plaintext: string) => {
            const s = holder.sodium;
            const nonce = s.randombytes_buf(24);
            const cipher = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, null, null, nonce, fromB64(keyB64));
            const combined = new Uint8Array(nonce.length + cipher.length);
            combined.set(nonce, 0);
            combined.set(cipher, nonce.length);
            return toB64(combined);
        },
        workerXChaChaOpen: async (keyB64: string, sealedB64: string) => {
            const s = holder.sodium;
            const combined = fromB64(sealedB64);
            const plaintext = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
                null,
                combined.slice(24),
                null,
                combined.slice(0, 24),
                fromB64(keyB64)
            );
            return new TextDecoder().decode(plaintext);
        },
    };
});

beforeAll(async () => {
    await sodium.ready;
    holder.sodium = sodium;
});

const { generateStoryKey, encryptStoryPayload, decryptStoryPayload } = await import('@lib/storyCrypto');

describe('storyCrypto', () => {
    it('round-trip payload JSON (nested + unicode) mengembalikan objek yang sama', async () => {
        const key = await generateStoryKey();
        const payload = { text: 'cerita ✨ rahasia', media: { url: 'r2://x', size: 42 }, tags: ['a', 'b'] };

        const sealed = await encryptStoryPayload(payload, key);
        expect(sealed).not.toContain('rahasia');
        expect(await decryptStoryPayload(sealed, key)).toEqual(payload);
    });

    it('kunci yang dihasilkan 32 byte, base64url tanpa padding', async () => {
        const key = await generateStoryKey();
        expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(Buffer.from(key.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).toHaveLength(32);
    });

    it('dua story memakai kunci berbeda', async () => {
        expect(await generateStoryKey()).not.toBe(await generateStoryKey());
    });

    it('kunci salah tidak bisa membuka story (fail-closed)', async () => {
        const sealed = await encryptStoryPayload({ text: 'x' }, await generateStoryKey());
        await expect(decryptStoryPayload(sealed, await generateStoryKey())).rejects.toThrow();
    });

    it('ciphertext yang diubah ditolak AEAD', async () => {
        const key = await generateStoryKey();
        const sealed = await encryptStoryPayload({ text: 'x' }, key);
        const bytes = Buffer.from(sealed.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        const last = bytes.length - 1;
        bytes[last] = (bytes[last] ?? 0) ^ 0x01;
        const tampered = bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

        await expect(decryptStoryPayload(tampered, key)).rejects.toThrow();
    });
});
