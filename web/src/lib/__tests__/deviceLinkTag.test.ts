/**
 * [SEC 2026-12-03] Tag rahasia QR untuk tautan perangkat.
 *
 * Yang dikunci di sini:
 *   - bentuk transkrip kanonik (domain + versi + token + semua kunci publik),
 *     karena dua perangkat di build berbeda harus menghasilkan byte yang sama;
 *   - tag deterministik, 32 byte base64url, dan berubah bila rahasia, token,
 *     atau salah satu kunci berubah;
 *   - verifikasi waktu-konstan yang MENOLAK tag kosong/rusak/asing (fail-closed),
 *     termasuk kasus server menukar kunci perangkat baru.
 */
import { describe, expect, it } from 'vitest';

import {
  LINK_SECRET_PATTERN,
  computeLinkTag,
  createLinkSecret,
  encodeLinkTranscript,
  verifyLinkTag,
  type DeviceLinkTranscript,
} from '../deviceLinkTag';

// base64url 32 byte yang valid (bukan sekadar 43 karakter acak: libsodium
// menolak sisa bit padding yang tidak nol).
const SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_SECRET = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE';
const TRANSCRIPT: DeviceLinkTranscript = {
  token: 'a'.repeat(64),
  publicKey: 'cHVibGljLWtleQ',
  pqPublicKey: 'cHEta2V5',
  signingKey: 'c2lnbmluZy1rZXk',
  signingKeyV2: 'c2lnbmluZy1rZXktdjI',
};

describe('encodeLinkTranscript', () => {
  it('memakai bentuk kanonik: domain, versi, token, lalu kunci berurutan', () => {
    expect(encodeLinkTranscript(TRANSCRIPT)).toBe(
      [
        'nyx-link-tag-v1',
        '1',
        TRANSCRIPT.token,
        TRANSCRIPT.publicKey,
        TRANSCRIPT.pqPublicKey,
        TRANSCRIPT.signingKey,
        TRANSCRIPT.signingKeyV2,
      ].join('\n'),
    );
  });

  it('kunci opsional yang hilang menjadi field kosong (tidak menggeser field lain)', () => {
    const withoutOptional = { ...TRANSCRIPT, pqPublicKey: undefined, signingKeyV2: undefined };
    expect(encodeLinkTranscript(withoutOptional)).toBe(
      [ 'nyx-link-tag-v1', '1', TRANSCRIPT.token, TRANSCRIPT.publicKey, '', TRANSCRIPT.signingKey, '' ].join('\n'),
    );
  });
});

describe('createLinkSecret', () => {
  it('32 byte base64url dan selalu berbeda', async () => {
    const a = await createLinkSecret();
    const b = await createLinkSecret();
    expect(a).toMatch(LINK_SECRET_PATTERN);
    expect(b).toMatch(LINK_SECRET_PATTERN);
    expect(a).not.toBe(b);
  });
});

describe('computeLinkTag / verifyLinkTag', () => {
  it('deterministik dan cocok dengan tag yang dihitung ulang', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    expect(tag).toMatch(LINK_SECRET_PATTERN);
    await expect(computeLinkTag(SECRET, TRANSCRIPT)).resolves.toBe(tag);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, tag)).resolves.toBe(true);
  });

  it('rahasia, token, atau kunci yang berbeda menghasilkan tag berbeda', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    expect(await computeLinkTag(OTHER_SECRET, TRANSCRIPT)).not.toBe(tag);
    expect(await computeLinkTag(SECRET, { ...TRANSCRIPT, token: 'b'.repeat(64) })).not.toBe(tag);
    // Kunci perangkat baru ditukar server → tag tidak lagi cocok.
    expect(
      await computeLinkTag(SECRET, { ...TRANSCRIPT, pqPublicKey: 'a2V5LWxhaW4' }),
    ).not.toBe(tag);
  });

  it('menolak tag rahasia lain, tag kosong, dan tag cacat', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    await expect(verifyLinkTag(OTHER_SECRET, TRANSCRIPT, tag)).resolves.toBe(false);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, '')).resolves.toBe(false);
    await expect(verifyLinkTag(SECRET, TRANSCRIPT, 'not-a-tag')).resolves.toBe(false);
    // Transkrip berbeda (server mengirim kunci lain) → tag yang sama ditolak.
    await expect(
      verifyLinkTag(SECRET, { ...TRANSCRIPT, publicKey: 'bGFpbg' }, tag),
    ).resolves.toBe(false);
  });

  it('rahasia cacat tidak pernah dianggap cocok', async () => {
    const tag = await computeLinkTag(SECRET, TRANSCRIPT);
    for (const bad of ['', 'short', '!'.repeat(43), 'A'.repeat(42)]) {
      await expect(verifyLinkTag(bad, TRANSCRIPT, tag)).resolves.toBe(false);
    }
  });
});
