// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import {
    computeContactTrust,
    getTrustRank,
    compareByTrustDescThenRecency,
    type ContactTrustLevel,
} from '../contactTrust';

describe('computeContactTrust', () => {
    it('verified > known > stranger per the hierarchy', () => {
        expect(computeContactTrust({ inContacts: false, isVerified: true })).toBe('verified');
        expect(computeContactTrust({ inContacts: true, isVerified: true })).toBe('verified');
        expect(computeContactTrust({ inContacts: true })).toBe('known');
        expect(computeContactTrust({ inContacts: false })).toBe('stranger');
    });

    it('blocked is ALWAYS a stranger — even when verified', () => {
        expect(computeContactTrust({ inContacts: true, isVerified: true, blocked: true })).toBe('stranger');
        expect(computeContactTrust({ inContacts: true, blocked: true })).toBe('stranger');
    });

    it('isVerified without inContacts is still verified (fingerprint > history)', () => {
        expect(computeContactTrust({ inContacts: false, isVerified: true })).toBe('verified');
    });
});

describe('getTrustRank', () => {
    it('peringkat naik stranger < known < verified', () => {
        expect(getTrustRank('stranger')).toBeLessThan(getTrustRank('known'));
        expect(getTrustRank('known')).toBeLessThan(getTrustRank('verified'));
    });
});

describe('compareByTrustDescThenRecency', () => {
    const mk = (userId: string, trust: ContactTrustLevel, lastSeenAt: number) => ({ userId, trust, lastSeenAt });

    it('specific trust first; tie-break the breaker within the same level', () => {
        const sorted = [
            mk('u-known-old', 'known', 100),
            mk('u-verified', 'verified', 1),
            mk('u-stranger', 'stranger', 999),
            mk('u-known-new', 'known', 500),
        ].sort(compareByTrustDescThenRecency);
        expect(sorted.map(u => u.userId)).toEqual(['u-verified', 'u-known-new', 'u-known-old', 'u-stranger']);
    });

    it('userId tie-breaker — deterministic for two identical contacts', () => {
        const sorted = [mk('b', 'known', 100), mk('a', 'known', 100)].sort(compareByTrustDescThenRecency);
        expect(sorted.map(u => u.userId)).toEqual(['a', 'b']);
    });

    it('stable sort for empty/single-element arrays (no crash)', () => {
        expect([].sort(compareByTrustDescThenRecency)).toEqual([]);
        const single = [mk('only', 'stranger', 0)].sort(compareByTrustDescThenRecency);
        expect(single.length).toBe(1);
    });
});
