// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// userId comes first: the installation id header is client-controlled and rotatable.

import { pepperedIdentifier } from './atRestSecrets.js';

export interface PowIdentityInput {
  userId?: string;
  instId?: string | string[];
  fingerprint?: string | string[];
  ip?: string | null;
}

export interface PowIdentity {
  primaryId: string;
  prefix: 'pow:user' | 'pow:inst' | 'pow:fp' | 'pow:ip';
}

// Unkeyed hashes of low-entropy values are enumerable; use a peppered HMAC.
export function powRateKey(identity: Pick<PowIdentity, 'prefix' | 'primaryId'>): string {
  return pepperedIdentifier(`${identity.prefix}:${identity.primaryId}`);
}

const firstValue = (v?: string | string[] | null): string | undefined => {
  if (Array.isArray(v)) return v.find((x): x is string => typeof x === 'string' && x.length > 0);
  return typeof v === 'string' && v.length > 0 ? v : undefined;
};

export const resolvePowIdentity = ({ userId, instId, fingerprint, ip }: PowIdentityInput): PowIdentity | null => {
  const uid = firstValue(userId);
  if (uid) return { primaryId: uid, prefix: 'pow:user' };

  const iid = firstValue(instId);
  if (iid) return { primaryId: iid, prefix: 'pow:inst' };

  const fp = firstValue(fingerprint);
  if (fp) return { primaryId: fp, prefix: 'pow:fp' };

  const ipAddr = firstValue(ip);
  if (ipAddr) return { primaryId: ipAddr, prefix: 'pow:ip' };

  return null;
};
