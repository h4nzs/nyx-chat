// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/29 §5.5 / §7.3] Metadata struktur lokal: bucket waktu + seal angka.
 *
 * Yang dikunci:
 *   1. `seq` tersimpan sebagai envelope `ENC1:`, tapi tetap terbaca sebagai
 *      angka (termasuk baris lama berbentuk plaintext).
 *   2. Vault benar-benar memakai helper ini (guardrail wiring).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@lib/keychainDb', () => ({
    AT_REST_PREFIX: 'ENC1:',
    encryptValueAtRest: vi.fn(async (value: string) => 'ENC1:' + Buffer.from(value, 'utf8').toString('base64')),
    decryptValueAtRest: vi.fn(async (stored: string) =>
        stored.startsWith('ENC1:') ? Buffer.from(stored.slice(5), 'base64').toString('utf8') : null
    ),
}));

import { openLocalNumber, sealLocalNumber } from '../localAtRest';

describe('sealLocalNumber / openLocalNumber', () => {
    it('round-trip lewat envelope ENC1 (bukan angka plaintext)', async () => {
        const sealed = await sealLocalNumber(42);
        expect(typeof sealed).toBe('string');
        expect(sealed!.startsWith('ENC1:')).toBe(true);
        expect(sealed).not.toContain('42');
        expect(await openLocalNumber(sealed)).toBe(42);
    });

    it('baris lama plaintext tetap terbaca (perangkat user tidak bisa di-reset)', async () => {
        expect(await openLocalNumber(7)).toBe(7);
        expect(await openLocalNumber('7')).toBe(7);
    });

    it('nilai tak valid → null (bukan NaN)', async () => {
        expect(await sealLocalNumber(null)).toBeNull();
        expect(await sealLocalNumber(Number.NaN)).toBeNull();
        expect(await openLocalNumber(null)).toBeNull();
        expect(await openLocalNumber('')).toBeNull();
        expect(await openLocalNumber('ENC1:korup')).toBeNull();
        expect(await openLocalNumber('bukan-angka')).toBeNull();
    });
});

describe('wiring vault', () => {
    it('ShadowVault memakai helper bucket & seal (regresi §5.5)', async () => {
        const { readFileSync } = await import('node:fs');
        const { resolve } = await import('node:path');
        const src = readFileSync(resolve(process.cwd(), 'src/lib/shadowVaultDb.ts'), 'utf8');
        expect(src).toMatch(/await sealLocalNumber\(m\.seq\)/);
        expect(src).toMatch(/await openLocalNumber\(r\.seq\)/);
    });
});
