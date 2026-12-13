// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import type { MinimalProfile } from '@nyx/shared';
import { api } from './api';
import { isRawIdentifierHash, oprfSearchEnabled, oprfSearchIndex } from './searchOprfClient';
import { PirError, pirEnabled, pirSearch } from './pirClient';

export interface UserSearchHit {
  id: string;
  encryptedProfile?: string | null;
  isVerified?: boolean;
  pqPublicKey?: string | null;
  signingKeyV2?: string | null;
}

export const SEARCH_QUERY_SLOT_CHARS = 64;
const BASE64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function randomPadChars(count: number, rng: () => number): string {
  let pad = '';
  for (let i = 0; i < count; i += 1) {
    const index = Math.floor(Math.min(1, Math.max(0, rng())) * BASE64URL_CHARS.length);
    pad += BASE64URL_CHARS[Math.min(BASE64URL_CHARS.length - 1, index)];
  }
  return pad;
}

export function paddedSearchPath(hashedQuery: string, rng: () => number = Math.random): string {
  const fill = Math.max(0, SEARCH_QUERY_SLOT_CHARS - hashedQuery.length);
  return `/api/users/search?q=${encodeURIComponent(hashedQuery)}&pad=${randomPadChars(fill, rng)}`;
}

export async function searchUsersByHash(hashedQuery: string): Promise<UserSearchHit[]> {
  const effectiveQuery =
    oprfSearchEnabled() && isRawIdentifierHash(hashedQuery)
      ? await oprfSearchIndex(hashedQuery)
      : hashedQuery;
  if (pirEnabled()) {
    if (isRawIdentifierHash(hashedQuery) && !oprfSearchEnabled()) {
      throw new PirError('PIR_REQUIRES_OPRF');
    }
    const record = await pirSearch(effectiveQuery);
    return record ? [record] : [];
  }
  const path = paddedSearchPath(effectiveQuery);
  const { ohttpJson, ohttpServerAvailable } = await import('./ohttpClient');
  if (await ohttpServerAvailable()) {
    return ohttpJson<UserSearchHit[]>(path);
  }
  return api<UserSearchHit[]>(path);
}

export async function searchProfilesByHash(hashedQuery: string): Promise<MinimalProfile[]> {
  return (await searchUsersByHash(hashedQuery)) as unknown as MinimalProfile[];
}
