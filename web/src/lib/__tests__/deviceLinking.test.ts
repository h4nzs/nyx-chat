// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import {
  LINK_SECRET_HASH_PARAM,
  LINK_SIGNER_PIN_HASH_PARAM,
  LINK_TOKEN_QUERY_PARAM,
  buildDeviceLinkUrl,
  parseDeviceLinkSecret,
  parseDeviceLinkSignerPin,
  parseDeviceLinkToken,
} from '../deviceLinking';

const TOKEN = 'a1b2c3d4'.repeat(8);
const SECRET = 'A'.repeat(43);
const SIGNER_PIN = 'B'.repeat(43);

describe('buildDeviceLinkUrl', () => {
  it('puts the token in the query and the secret in the FRAGMENT (not sent to the server)', () => {
    expect(buildDeviceLinkUrl('https://nyx.example/', TOKEN, SECRET)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}`,
    );
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}`,
    );
  });

  it('adds the signer key hash to the fragment when available', () => {
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET, SIGNER_PIN)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}&${LINK_SIGNER_PIN_HASH_PARAM}=${SIGNER_PIN}`,
    );
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET)).not.toContain('&k=');
  });

  it('encodes the token (safe even if its shape is off)', () => {
    const url = buildDeviceLinkUrl('https://nyx.example', 'a b&c', SECRET);
    expect(url).toContain('%20');
    expect(url).toContain('%26');
  });
});

describe('parseDeviceLinkSignerPin', () => {
  it('reads the pin from URL/fragment, and null if missing/broken', () => {
    expect(
      parseDeviceLinkSignerPin(`https://nyx.example/link?t=${TOKEN}#s=${SECRET}&k=${SIGNER_PIN}`),
    ).toBe(SIGNER_PIN);
    expect(parseDeviceLinkSignerPin(`#k=${SIGNER_PIN}`)).toBe(SIGNER_PIN);
    expect(parseDeviceLinkSignerPin(`#s=${SECRET}`)).toBeNull();
    expect(parseDeviceLinkSignerPin('#k=short')).toBeNull();
    expect(parseDeviceLinkSignerPin(null)).toBeNull();
  });
});

describe('parseDeviceLinkSecret', () => {
  it('reads the secret from a full URL, raw fragment, and relative path', () => {
    expect(parseDeviceLinkSecret(`https://nyx.example/link?t=${TOKEN}#s=${SECRET}&k=${SIGNER_PIN}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`/link?t=${TOKEN}#s=${SECRET}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`#s=${SECRET}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`s=${SECRET}`)).toBe(SECRET);
  });

  it('null for a link without a fragment or a malformed secret (fail-closed)', () => {
    expect(parseDeviceLinkSecret(`https://nyx.example/link?t=${TOKEN}`)).toBeNull();
    expect(parseDeviceLinkSecret(`#s=short`)).toBeNull();
    expect(parseDeviceLinkSecret(`#s=${'!'.repeat(43)}`)).toBeNull();
    expect(parseDeviceLinkSecret('')).toBeNull();
    expect(parseDeviceLinkSecret(null)).toBeNull();
    expect(parseDeviceLinkSecret(TOKEN)).toBeNull();
  });
});

describe('parseDeviceLinkToken', () => {
  it('accepts a full scanned URL', () => {
    expect(parseDeviceLinkToken(`https://nyx.example/link?t=${TOKEN}`)).toBe(TOKEN);
    expect(parseDeviceLinkToken(`/link?t=${TOKEN}`)).toBe(TOKEN);
    expect(
      parseDeviceLinkToken(`https://nyx.example/link?utm=x&t=${TOKEN}&other=1`),
    ).toBe(TOKEN);
  });

  it('accepts a raw token (manual input)', () => {
    expect(parseDeviceLinkToken(TOKEN)).toBe(TOKEN);
    expect(parseDeviceLinkToken(`  ${TOKEN}  `)).toBe(TOKEN);
  });

  it('empty / null produces no token', () => {
    expect(parseDeviceLinkToken(null)).toBeNull();
    expect(parseDeviceLinkToken(undefined)).toBeNull();
    expect(parseDeviceLinkToken('')).toBeNull();
    expect(parseDeviceLinkToken('   ')).toBeNull();
  });

  it('link without a t parameter → null (not treated as a token)', () => {
    expect(parseDeviceLinkToken('https://nyx.example/login')).toBeNull();
    expect(parseDeviceLinkToken('/link?x=1')).toBeNull();
    expect(parseDeviceLinkToken('link?t=')).toBeNull();
  });
});
