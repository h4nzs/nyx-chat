/**
 * [SEC 2026-12-03] Tanda tangan pembuat arsip riwayat.
 *
 * Yang dikunci di sini:
 *   - bentuk manifest kanonik (domain + versi + deviceId + size + records + digest);
 *   - tanda tangan nyata ML-DSA-65 diterima untuk manifest yang sama;
 *   - manifest yang berbeda (digest, ukuran, jumlah catatan, atau perangkat
 *     penerima) dan kunci yang berbeda selalu ditolak — termasuk signature/kunci
 *     yang panjangnya salah (fail-closed, bukan exception yang lolos).
 */
import { describe, expect, it } from 'vitest';
import { mlDsaKeygen, PQ_V2_DOMAINS, mlDsaSign } from '@nyx/shared';

import {
  encodeHistoryManifest,
  historySignerKeyPin,
  signHistoryManifest,
  verifyHistoryManifest,
  type HistoryArchiveManifest,
} from '../historyArchiveSignature';

const KEYPAIR = mlDsaKeygen(new Uint8Array(32).fill(0x42));
const OTHER_KEYPAIR = mlDsaKeygen(new Uint8Array(32).fill(0x43));
const DIGEST = 'a1'.repeat(32);

const MANIFEST: HistoryArchiveManifest = {
  deviceId: 'device-new-1',
  size: 4 * 1024 * 1024,
  records: 1234,
  digest: DIGEST,
};

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const PUBLIC_KEY_B64 = base64url(KEYPAIR.publicKey);
const OTHER_PUBLIC_KEY_B64 = base64url(OTHER_KEYPAIR.publicKey);

describe('encodeHistoryManifest', () => {
  it('mengikat domain, versi, perangkat penerima, ukuran, jumlah, dan digest', () => {
    expect(new TextDecoder().decode(encodeHistoryManifest(MANIFEST))).toBe(
      ['nyx-history-archive-v1', '1', 'device-new-1', '4194304', '1234', DIGEST].join('\n')
    );
  });
});

describe('signHistoryManifest / verifyHistoryManifest', () => {
  it('menandatangani dan memverifikasi manifest yang sama', async () => {
    const signature = await signHistoryManifest(MANIFEST, KEYPAIR.secretKey);
    expect(signature).toMatch(/^[A-Za-z0-9_-]{4412}$/);
    await expect(verifyHistoryManifest(MANIFEST, signature, PUBLIC_KEY_B64)).resolves.toBe(true);
  });

  it('menolak manifest yang diubah: digest, size, records, atau deviceId', async () => {
    const signature = await signHistoryManifest(MANIFEST, KEYPAIR.secretKey);
    for (const tampered of [
      { ...MANIFEST, digest: 'b2'.repeat(32) },
      { ...MANIFEST, size: MANIFEST.size + 1 },
      { ...MANIFEST, records: MANIFEST.records + 1 },
      { ...MANIFEST, deviceId: 'device-lain' },
    ]) {
      await expect(verifyHistoryManifest(tampered, signature, PUBLIC_KEY_B64)).resolves.toBe(false);
    }
  });

  it('menolak kunci verifikasi yang berbeda (server mengganti penanda tangan)', async () => {
    const signature = await signHistoryManifest(MANIFEST, KEYPAIR.secretKey);
    await expect(
      verifyHistoryManifest(MANIFEST, signature, OTHER_PUBLIC_KEY_B64)
    ).resolves.toBe(false);
  });

  it('menolak domain yang salah (tanda tangan dipakai ulang untuk konteks lain)', async () => {
    // Signature sah untuk konteks lain (bukan HISTORY) tidak boleh lolos.
    const wrongDomain = mlDsaSign(
      encodeHistoryManifest(MANIFEST),
      KEYPAIR.secretKey,
      PQ_V2_DOMAINS.LINK
    );
    await expect(
      verifyHistoryManifest(MANIFEST, base64url(wrongDomain), PUBLIC_KEY_B64)
    ).resolves.toBe(false);
  });

  it('pin kunci dari QR mengikat penanda tangan: kunci lain dengan pin berbeda ditolak', async () => {
    const signature = await signHistoryManifest(MANIFEST, KEYPAIR.secretKey);
    const pin = await historySignerKeyPin(PUBLIC_KEY_B64);
    expect(pin).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(
      verifyHistoryManifest(MANIFEST, signature, PUBLIC_KEY_B64, pin)
    ).resolves.toBe(true);

    // Server menyajikan kunci buatannya sendiri (tanda tangan cocok dengan kunci
    // itu) → pin dari QR tidak cocok, arsip ditolak.
    const forgedSignature = await signHistoryManifest(MANIFEST, OTHER_KEYPAIR.secretKey);
    await expect(
      verifyHistoryManifest(MANIFEST, forgedSignature, OTHER_PUBLIC_KEY_B64, pin)
    ).resolves.toBe(false);
  });

  it('menolak signature/kunci kosong atau panjangnya salah tanpa melempar', async () => {
    const signature = await signHistoryManifest(MANIFEST, KEYPAIR.secretKey);
    for (const bad of ['', 'A'.repeat(4411), 'A'.repeat(4413), 'bukan-base64!']) {
      await expect(verifyHistoryManifest(MANIFEST, bad, PUBLIC_KEY_B64)).resolves.toBe(false);
    }
    await expect(verifyHistoryManifest(MANIFEST, signature, 'A'.repeat(100))).resolves.toBe(false);
    await expect(verifyHistoryManifest(MANIFEST, signature, '')).resolves.toBe(false);
  });
});
