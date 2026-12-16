// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


export type ContactTrustLevel = 'verified' | 'known' | 'stranger';

const TRUST_RANK: Record<ContactTrustLevel, number> = {
    stranger: 0,
    known: 1,
    verified: 2,
};

export function computeContactTrust(input: {
    inContacts: boolean;
    isVerified?: boolean;
    blocked?: boolean;
}): ContactTrustLevel {
    if (input.blocked) return 'stranger';
    if (input.isVerified) return 'verified';
    return input.inContacts ? 'known' : 'stranger';
}

export function getTrustRank(level: ContactTrustLevel): number {
    return TRUST_RANK[level];
}

export function compareByTrustDescThenRecency<T extends { trust: ContactTrustLevel; lastSeenAt: number; userId: string }>(
    a: T,
    b: T
): number {
    const byRank = TRUST_RANK[b.trust] - TRUST_RANK[a.trust];
    if (byRank !== 0) return byRank;
    if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
}
