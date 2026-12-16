// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import {
  LINK_SECRET_PATTERN,
  computeLinkTag,
  createLinkSecret,
  encodeLinkTranscript,
  verifyLinkTag,
  type DeviceLinkTranscript,
} from '../deviceLinkTag';

const SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_SECRET = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE';
const TRANSCRIPT: DeviceLinkTranscript = {
  token: 'a'.repeat(64),
  pqPublicKey: 'cHEta2V5',
  signingKeyV2: 'c2lnbmluZy1rZXktdjI',
};

describe('encodeLinkTranscript', () => {
  it('uses the canonical form: domain, version, token, then PQ identity', () => {
    expect(encodeLinkTranscript(TRANSCRIPT)).toBe(
      [
        'nyx-link-tag-v1',
        '1',
        TRANSCRIPT.token,
        TRANSCRIPT.pqPublicKey,
        TRANSCRIPT.signingKeyV2,
      ].join('\n'),
    );
  });
});

describe('createLinkSecret', () => {
  it('32 bytes base64url and always different', async () => {
    const a = await createLinkSecret();
    const b = await createLinkSecret();
    expect(a).toMatch(LINK_SECRET_PATTERN);
    expect(b).toMatch(LINK_SECRET_PATTERN);
    expect(a).not.toBe(b);
  });
});

describe('computeLinkTag / verifyLinkTag', () => {
  it('deterministic and matches the recomputed tag', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    expect(tag).toMatch(LINK_SECRET_PATTERN);
    await expect(computeLinkTag(SECRET, TRANSCRIPT)).resolves.toBe(tag);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, tag)).resolves.toBe(true);
  });

  it('different secrets, tokens, or keys produce different tags', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    expect(await computeLinkTag(OTHER_SECRET, TRANSCRIPT)).not.toBe(tag);
    expect(await computeLinkTag(SECRET, { ...TRANSCRIPT, token: 'b'.repeat(64) })).not.toBe(tag);
    expect(
      await computeLinkTag(SECRET, { ...TRANSCRIPT, pqPublicKey: 'a2V5LWxhaW4' }),
    ).not.toBe(tag);
  });

  it('rejects another secret tag, an empty tag, and a malformed tag', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    await expect(verifyLinkTag(OTHER_SECRET, TRANSCRIPT, tag)).resolves.toBe(false);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, '')).resolves.toBe(false);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, 'not-a-tag')).resolves.toBe(false);
    await expect(
      verifyLinkTag(SECRET, { ...TRANSCRIPT, signingKeyV2: 'bGFpbg' }, tag),
    ).resolves.toBe(false);
  });

  it('a malformed secret is never considered a match', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    for (const bad of ['', 'short', '!'.repeat(43), 'A'.repeat(42)]) {
      await expect(verifyLinkTag(bad, TRANSCRIPT, tag)).resolves.toBe(false);
    }
  });
});
