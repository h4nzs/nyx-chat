// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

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
    it('round-trip through the ENC1 envelope (not a plaintext number)', async () => {
        const sealed = await sealLocalNumber(42);
        expect(typeof sealed).toBe('string');
        expect(sealed!.startsWith('ENC1:')).toBe(true);
        expect(sealed).not.toContain('42');
        expect(await openLocalNumber(sealed)).toBe(42);
    });

    it('old plaintext rows stay readable (a user device cannot be reset)', async () => {
        expect(await openLocalNumber(7)).toBe(7);
        expect(await openLocalNumber('7')).toBe(7);
    });

    it('invalid value → null (not NaN)', async () => {
        expect(await sealLocalNumber(null)).toBeNull();
        expect(await sealLocalNumber(Number.NaN)).toBeNull();
        expect(await openLocalNumber(null)).toBeNull();
        expect(await openLocalNumber('')).toBeNull();
        expect(await openLocalNumber('ENC1:korup')).toBeNull();
        expect(await openLocalNumber('not-a-number')).toBeNull();
    });
});

describe('wiring vault', () => {
    it('ShadowVault uses the bucket & seal helper (§5.5 regression)', async () => {
        const { readFileSync } = await import('node:fs');
        const { resolve } = await import('node:path');
        const src = readFileSync(resolve(process.cwd(), 'src/lib/shadowVaultDb.ts'), 'utf8');
        expect(src).toMatch(/await sealLocalNumber\(m\.seq\)/);
        expect(src).toMatch(/await openLocalNumber\(r\.seq\)/);
    });
});
