// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { getSodium } from './sodiumInitializer';

export const LINK_TAG_DOMAIN = 'nyx-link-tag-v1';

const LINK_TAG_TRANSCRIPT_VERSION = '1';

export const LINK_SECRET_BYTES = 32;

export const LINK_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface DeviceLinkTranscript {
  token: string;
  pqPublicKey: string;
  signingKeyV2: string;
}

export class LinkTagError extends Error {
  readonly code = 'LINK_TAG_INVALID';
  constructor(message = 'Device link verification tag is invalid.') {
    super(message);
    this.name = 'LinkTagError';
  }
}

function base64UrlNoPadding(sodium: Awaited<ReturnType<typeof getSodium>>, bytes: Uint8Array): string {
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

function decodeSecret(sodium: Awaited<ReturnType<typeof getSodium>>, secretB64: string): Uint8Array {
  if (typeof secretB64 !== 'string' || !LINK_SECRET_PATTERN.test(secretB64)) {
    throw new LinkTagError('Invalid device link secret.');
  }
  const bytes = sodium.from_base64(secretB64, sodium.base64_variants.URLSAFE_NO_PADDING);
  if (bytes.length !== LINK_SECRET_BYTES) throw new LinkTagError('Invalid device link secret.');
  return bytes;
}

export function encodeLinkTranscript(transcript: DeviceLinkTranscript): string {
  return [
    LINK_TAG_DOMAIN,
    LINK_TAG_TRANSCRIPT_VERSION,
    transcript.token,
    transcript.pqPublicKey,
    transcript.signingKeyV2,
  ].join('\n');
}

export async function createLinkSecret(): Promise<string> {
  const sodium = await getSodium();
  return base64UrlNoPadding(sodium, sodium.randombytes_buf(LINK_SECRET_BYTES));
}

export async function computeLinkTag(
  secretB64: string,
  transcript: DeviceLinkTranscript
): Promise<string> {
  const sodium = await getSodium();
  const key = decodeSecret(sodium, secretB64);
  const text = encodeLinkTranscript(transcript);
  const message = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) message[i] = text.charCodeAt(i) & 0xff;
  return base64UrlNoPadding(sodium, sodium.crypto_generichash(32, message, key));
}

export async function verifyLinkTag(
  secretB64: string,
  transcript: DeviceLinkTranscript,
  tagB64: string
): Promise<boolean> {
  if (typeof tagB64 !== 'string' || !LINK_SECRET_PATTERN.test(tagB64)) return false;
  try {
    const sodium = await getSodium();
    const expected = sodium.from_base64(
      await computeLinkTag(secretB64, transcript),
      sodium.base64_variants.URLSAFE_NO_PADDING
    );
    const provided = sodium.from_base64(tagB64, sodium.base64_variants.URLSAFE_NO_PADDING);
    return provided.length === expected.length && sodium.memcmp(expected, provided);
  } catch {
    return false;
  }
}
