// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * QR device-linking: bentuk URL/token yang diterima.
 *
 * Yang dikunci:
 *   1. QR yang dibuat perangkat lama dan yang dibaca perangkat baru memakai
 *      parameter yang SAMA (`t`) — kalau salah, tautan hanya "tidak sah".
 *   2. Perangkat baru menerima URL penuh (hasil scan) MAUPUN token mentah
 *      (input manual), tanpa membuang karakter penting.
 *   3. Input kosong/sampah tidak pernah menghasilkan token palsu.
 */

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
  it('menaruh token di query dan rahasia di FRAGMEN (tidak dikirim ke server)', () => {
    expect(buildDeviceLinkUrl('https://nyx.example/', TOKEN, SECRET)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}`,
    );
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}`,
    );
  });

  it('menambahkan hash kunci penanda tangan ke fragmen bila tersedia', () => {
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET, SIGNER_PIN)).toBe(
      `https://nyx.example/link?${LINK_TOKEN_QUERY_PARAM}=${TOKEN}#${LINK_SECRET_HASH_PARAM}=${SECRET}&${LINK_SIGNER_PIN_HASH_PARAM}=${SIGNER_PIN}`,
    );
    // Tanpa kunci V2 (tidak bisa menandatangani arsip) URL tetap sah.
    expect(buildDeviceLinkUrl('https://nyx.example', TOKEN, SECRET)).not.toContain('&k=');
  });

  it('meng-encode token (aman walau bentuknya menyimpang)', () => {
    const url = buildDeviceLinkUrl('https://nyx.example', 'a b&c', SECRET);
    expect(url).toContain('%20');
    expect(url).toContain('%26');
  });
});

describe('parseDeviceLinkSignerPin', () => {
  it('membaca pin dari URL/fragmen, dan null bila tidak ada/rusak', () => {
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
  it('membaca rahasia dari URL penuh, fragmen mentah, dan path relatif', () => {
    expect(parseDeviceLinkSecret(`https://nyx.example/link?t=${TOKEN}#s=${SECRET}&k=${SIGNER_PIN}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`/link?t=${TOKEN}#s=${SECRET}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`#s=${SECRET}`)).toBe(SECRET);
    expect(parseDeviceLinkSecret(`s=${SECRET}`)).toBe(SECRET);
  });

  it('null untuk tautan tanpa fragmen atau rahasia cacat (fail-closed)', () => {
    expect(parseDeviceLinkSecret(`https://nyx.example/link?t=${TOKEN}`)).toBeNull();
    expect(parseDeviceLinkSecret(`#s=short`)).toBeNull();
    expect(parseDeviceLinkSecret(`#s=${'!'.repeat(43)}`)).toBeNull();
    expect(parseDeviceLinkSecret('')).toBeNull();
    expect(parseDeviceLinkSecret(null)).toBeNull();
    // Token (64 hex) bukan rahasia; input mentah tanpa kunci `s=` ditolak.
    expect(parseDeviceLinkSecret(TOKEN)).toBeNull();
  });
});

describe('parseDeviceLinkToken', () => {
  it('menerima URL penuh hasil scan', () => {
    expect(parseDeviceLinkToken(`https://nyx.example/link?t=${TOKEN}`)).toBe(TOKEN);
    expect(parseDeviceLinkToken(`/link?t=${TOKEN}`)).toBe(TOKEN);
    expect(
      parseDeviceLinkToken(`https://nyx.example/link?utm=x&t=${TOKEN}&other=1`),
    ).toBe(TOKEN);
  });

  it('menerima token mentah (input manual)', () => {
    expect(parseDeviceLinkToken(TOKEN)).toBe(TOKEN);
    expect(parseDeviceLinkToken(`  ${TOKEN}  `)).toBe(TOKEN);
  });

  it('kosong / null tidak menghasilkan token', () => {
    expect(parseDeviceLinkToken(null)).toBeNull();
    expect(parseDeviceLinkToken(undefined)).toBeNull();
    expect(parseDeviceLinkToken('')).toBeNull();
    expect(parseDeviceLinkToken('   ')).toBeNull();
  });

  it('tautan tanpa parameter t → null (bukan diperlakukan sebagai token)', () => {
    expect(parseDeviceLinkToken('https://nyx.example/login')).toBeNull();
    expect(parseDeviceLinkToken('/link?x=1')).toBeNull();
    expect(parseDeviceLinkToken('link?t=')).toBeNull();
  });
});
