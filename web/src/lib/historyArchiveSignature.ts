// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS,
  mlDsaSign,
  mlDsaVerify,
} from '@nyx/shared';

import { getSodium } from './sodiumInitializer';

export const HISTORY_MANIFEST_VERSION = 1;

const HISTORY_MANIFEST_DOMAIN = 'nyx-history-archive-v1';

export interface HistoryArchiveManifest {
  deviceId: string;
  size: number;
  records: number;
  digest: string;
}

export class HistorySignatureError extends Error {
  readonly code = 'HISTORY_SIGNATURE_INVALID';
  constructor(message = 'History archive signature is invalid.') {
    super(message);
    this.name = 'HistorySignatureError';
  }
}

export function encodeHistoryManifest(manifest: HistoryArchiveManifest): Uint8Array {
  const text = [
    HISTORY_MANIFEST_DOMAIN,
    String(HISTORY_MANIFEST_VERSION),
    manifest.deviceId,
    String(manifest.size),
    String(manifest.records),
    manifest.digest,
  ].join('\n');
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

export function historySignatureB64Length(): number {
  return Math.ceil((ML_DSA_65_SIGNATURE_BYTES * 4) / 3);
}

export function historySignerKeyB64Length(): number {
  return Math.ceil((ML_DSA_65_PUBLIC_KEY_BYTES * 4) / 3);
}

export async function signHistoryManifest(
  manifest: HistoryArchiveManifest,
  secretKey: Uint8Array
): Promise<string> {
  const signature = mlDsaSign(
    encodeHistoryManifest(manifest),
    secretKey,
    PQ_V2_DOMAINS.HISTORY
  );
  const sodium = await getSodium();
  return sodium.to_base64(signature, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export async function historySignerKeyPin(publicKeyB64: string): Promise<string> {
  const sodium = await getSodium();
  const publicKey = sodium.from_base64(publicKeyB64, sodium.base64_variants.URLSAFE_NO_PADDING);
  if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    throw new HistorySignatureError('Invalid signer key for history pin.');
  }
  return sodium.to_base64(
    sodium.crypto_generichash(32, publicKey),
    sodium.base64_variants.URLSAFE_NO_PADDING
  );
}

export async function verifyHistoryManifest(
  manifest: HistoryArchiveManifest,
  signatureB64: string,
  publicKeyB64: string,
  expectedSignerPin?: string
): Promise<boolean> {
  try {
    const sodium = await getSodium();
    const signature = sodium.from_base64(signatureB64, sodium.base64_variants.URLSAFE_NO_PADDING);
    const publicKey = sodium.from_base64(publicKeyB64, sodium.base64_variants.URLSAFE_NO_PADDING);
    if (signature.length !== ML_DSA_65_SIGNATURE_BYTES) return false;
    if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) return false;
    if (expectedSignerPin !== undefined) {
      const pin = sodium.to_base64(
        sodium.crypto_generichash(32, publicKey),
        sodium.base64_variants.URLSAFE_NO_PADDING
      );
      if (pin !== expectedSignerPin) return false;
    }
    return mlDsaVerify(
      signature,
      encodeHistoryManifest(manifest),
      publicKey,
      PQ_V2_DOMAINS.HISTORY
    );
  } catch {
    return false;
  }
}
