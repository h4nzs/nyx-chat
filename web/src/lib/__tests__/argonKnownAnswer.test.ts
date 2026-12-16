// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { argon2id, type IArgon2Options } from 'hash-wasm';

const RFC9106_PASSWORD = new Uint8Array(32).fill(0x01);
const RFC9106_SALT = new Uint8Array(16).fill(0x02);
const RFC9106_SECRET = new Uint8Array(8).fill(0x03);
const RFC9106_ASSOCIATED_DATA = new Uint8Array(12).fill(0x04);

const REFERENCE_NO_SECRET = '03aab965c12001c9d7d0d2de33192c0494b684bb148196d73c1df1acaf6d0c2e';
const REFERENCE_WITH_SECRET = '0034de3c8a75efc1148100eaf5ba9b1ce6d50ba5cdf6ae4018c54a4fc03ac10d';

const rfcParams = {
    password: RFC9106_PASSWORD,
    salt: RFC9106_SALT,
    parallelism: 4,
    iterations: 3,
    memorySize: 32,
    hashLength: 32,
    outputType: 'hex' as const,
};

describe('KAT Argon2id (RFC 9106 §5.3 params) — hash-wasm vs the reference implementation', () => {
    it('without secret/associated data: matches node-argon2 (and the RFC intermediate values)', async () => {
        expect(await argon2id(rfcParams)).toBe(REFERENCE_NO_SECRET);
    });

    it('with secret: matches node-argon2 (the `secret` binding is really used)', async () => {
        expect(await argon2id({ ...rfcParams, secret: RFC9106_SECRET })).toBe(REFERENCE_WITH_SECRET);
    });

    it('associated data is NOT supported — it must be ignored, not applied', async () => {
        const withAd = { ...rfcParams, associatedData: RFC9106_ASSOCIATED_DATA } as unknown as IArgon2Options;
        expect(await argon2id(withAd)).toBe(REFERENCE_NO_SECRET);
    });

    it('the parameters are really used (not hidden constants)', async () => {
        const tag = await argon2id(rfcParams);
        for (const override of [
            { iterations: 4 },
            { memorySize: 64 },
            { parallelism: 2 },
            { hashLength: 16 },
            { secret: RFC9106_SECRET },
            { password: new Uint8Array(32).fill(0x00) },
            { salt: new Uint8Array(16).fill(0x00) },
        ]) {
            expect(await argon2id({ ...rfcParams, ...override })).not.toBe(tag);
        }
    });
});

describe('production configuration must not change by accident', () => {
    const worker = readFileSync(resolve(process.cwd(), 'src/workers/crypto.worker.ts'), 'utf8');
    const configOf = (name: string) => {
        const m = worker.match(new RegExp(`const ${name} = \\{([^}]*)\\}`));
        expect(m, `${name} not found`).not.toBeNull();
        return m![1]!;
    };

    it('ARGON_INDEX_CONFIG (username blind index) stays strong & stable', () => {
        const cfg = configOf('ARGON_INDEX_CONFIG');
        expect(cfg).toMatch(/memorySize:\s*65536/);
        expect(cfg).toMatch(/iterations:\s*3/);
        expect(cfg).toMatch(/parallelism:\s*1/);
        expect(cfg).toMatch(/hashLength:\s*32/);
    });

    it('ARGON_VAULT_CONFIG (vault unlock) stays strong & stable', () => {
        const cfg = configOf('ARGON_VAULT_CONFIG');
        expect(cfg).toMatch(/memorySize:\s*131072/);
        expect(cfg).toMatch(/iterations:\s*4/);
        expect(cfg).toMatch(/parallelism:\s*1/);
        expect(cfg).toMatch(/hashLength:\s*32/);
    });

    it('the blind-index salt stays the same literal (if it changes, all lookups fail)', () => {
        expect(worker).toContain('NYX_BLIND_IDX_V1');
    });
});
