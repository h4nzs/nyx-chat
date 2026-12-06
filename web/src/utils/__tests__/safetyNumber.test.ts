import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

/**
 * [AUDIT 2026-12-06] Angka verifikasi keamanan (safety number).
 *
 * Bug kecil di sini berbahaya secara sosial, bukan teknis: pengguna melihat
 * "kode berbeda" lalu menyimpulkan ada MITM. Uji ini mengunci (a) bentuk
 * gabungan kunci (PQ X-Wing 1.216 B + ML-DSA-65 1.952 B), (b) validasi panjang
 * yang fail-closed, dan (c) sifat komutatif: urutan siapa memverifikasi siapa
 * tidak boleh mengubah kode yang dibandingkan. Pengurutan akhir ada di
 * `src/workers/crypto.worker.ts` (generateSafetyNumber) dan dikunci di sini
 * lewat sumbernya, karena worker tidak bisa diimpor di unit test.
 */

const PQ_LEN = 1216;
const SIG_LEN = 1952;

vi.mock('@lib/sodiumInitializer', () => ({
    getSodium: async () => ({
        crypto_kem_xwing_PUBLICKEYBYTES: 1216,
        crypto_sign_ml_dsa_65_PUBLICKEYBYTES: 1952,
        base64_variants: { URLSAFE_NO_PADDING: 1 },
        from_base64: (value: string) =>
            new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    }),
}));

const { computeSafetyNumberParts } = await import('@utils/safetyNumber');

function toB64(bytes: Uint8Array): string {
    return Buffer.from(bytes)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function key(length: number, fill: number): Uint8Array {
    return new Uint8Array(length).fill(fill);
}

function peer(pqFill: number, sigFill: number) {
    return { pqPublicKey: toB64(key(PQ_LEN, pqFill)), signingKeyV2: toB64(key(SIG_LEN, sigFill)) };
}

describe('computeSafetyNumberParts', () => {
    it('menggabungkan kunci PQ lalu kunci verifikasi, untuk kedua pihak', async () => {
        const myPq = key(PQ_LEN, 1);
        const mySig = key(SIG_LEN, 2);
        const theirPq = key(PQ_LEN, 3);
        const theirSig = key(SIG_LEN, 4);

        const parts = await computeSafetyNumberParts(myPq, mySig, {
            pqPublicKey: toB64(theirPq),
            signingKeyV2: toB64(theirSig),
        });

        expect(Array.from(parts.myPublicKeyCombined)).toEqual([...myPq, ...mySig]);
        expect(Array.from(parts.theirPublicKeyCombined)).toEqual([...theirPq, ...theirSig]);
        expect(parts.myPublicKeyCombined.length).toBe(PQ_LEN + SIG_LEN);
    });

    it('komutatif: A memverifikasi B menghasilkan pasangan kunci yang sama dengan B memverifikasi A (tertukar)', async () => {
        const aPq = key(PQ_LEN, 7);
        const aSig = key(SIG_LEN, 8);
        const bPq = key(PQ_LEN, 9);
        const bSig = key(SIG_LEN, 10);

        const aSeesB = await computeSafetyNumberParts(aPq, aSig, {
            pqPublicKey: toB64(bPq),
            signingKeyV2: toB64(bSig),
        });
        const bSeesA = await computeSafetyNumberParts(bPq, bSig, {
            pqPublicKey: toB64(aPq),
            signingKeyV2: toB64(aSig),
        });

        // Dua kode dibandingkan pengguna harus berasal dari dua kunci yang sama;
        // worker mengurutkan pasangan ini sebelum hash, jadi hasilnya identik.
        expect(Array.from(aSeesB.myPublicKeyCombined)).toEqual(Array.from(bSeesA.theirPublicKeyCombined));
        expect(Array.from(aSeesB.theirPublicKeyCombined)).toEqual(Array.from(bSeesA.myPublicKeyCombined));
    });

    it('fail-closed: panjang kunci salah ditolak, bukan di-hash sebagian', async () => {
        const myPq = key(PQ_LEN, 1);
        const mySig = key(SIG_LEN, 2);

        await expect(
            computeSafetyNumberParts(myPq, mySig, { pqPublicKey: toB64(key(PQ_LEN - 1, 3)), signingKeyV2: toB64(key(SIG_LEN, 4)) })
        ).rejects.toThrow(/pqPublicKey/);

        await expect(
            computeSafetyNumberParts(myPq, mySig, { pqPublicKey: toB64(key(PQ_LEN, 3)), signingKeyV2: toB64(key(SIG_LEN - 1, 4)) })
        ).rejects.toThrow(/signingKeyV2/);

        await expect(
            computeSafetyNumberParts(key(PQ_LEN - 1, 1), mySig, peer(3, 4))
        ).rejects.toThrow(/myPqIdentityKey/);

        await expect(
            computeSafetyNumberParts(myPq, key(SIG_LEN - 1, 2), peer(3, 4))
        ).rejects.toThrow(/mySigningV2Key/);
    });

    it('peer tanpa kunci PQ lengkap ditolak (bukan angka kosong)', async () => {
        await expect(
            computeSafetyNumberParts(key(PQ_LEN, 1), key(SIG_LEN, 2), { pqPublicKey: toB64(key(PQ_LEN, 3)) })
        ).rejects.toThrow(/kunci PQ lengkap/);
    });
});

describe('worker: pengurutan kunci sebelum hash', () => {
    it('generateSafetyNumber mengurutkan kedua kunci (komutatif)', () => {
        // vitest berjalan dengan cwd = web/, jadi path relatif ini stabil
        // (import.meta.url di jsdom bukan skema file).
        const worker = readFileSync('src/workers/crypto.worker.ts', 'utf8');
        const start = worker.indexOf('function generateSafetyNumber');
        expect(start).toBeGreaterThan(0);

        const body = worker.slice(start, worker.indexOf('\n}', start));
        expect(body).toMatch(/sodium\.compare\(myPublicKey, theirPublicKey\) < 0/);
        expect(body).toMatch(/combined\.set\(myPublicKey, 0\)/);
        expect(body).toMatch(/combined\.set\(theirPublicKey, 0\)/);
        expect(body).toMatch(/crypto_generichash\(64, combined/);
    });
});
