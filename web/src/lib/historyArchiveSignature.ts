// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [SEC 2026-12-03] Tanda tangan pembuat arsip riwayat perangkat tautan.
 *
 * `digest` + `sealedKey` membuktikan arsip tidak diubah dan hanya bisa dibuka
 * perangkat baru — keduanya tidak membuktikan SIAPA yang membuat arsip. Tanpa
 * tanda tangan, server bisa memalsukan pointer arsip (mis. mengarahkan
 * perangkat baru ke blob lain) dan tetap lolos pemeriksaan size/digest.
 *
 * Perangkat lama menandatangani manifest kecil dengan kunci identitas
 * ML-DSA-65 miliknya (`Device.signingKeyV2`):
 *
 *   domain ‖ versi ‖ deviceId penerima ‖ size ‖ records ‖ digest
 *
 * Perangkat baru memverifikasi tanda tangan itu SEBELUM membuka kunci arsip
 * atau menulis satu baris pun. Manifest mengikat byte arsip (`digest`), jumlah
 * catatan, dan perangkat TUJUAN — tanda tangan dari tautan lain tidak bisa
 * dipakai ulang.
 *
 * Pengikatan kunci: `signerKeyPin = BLAKE2b-256(signingKeyV2)` ikut di
 * **fragmen** QR (`#k=`), yang tidak pernah dikirim ke server. Perangkat baru
 * membandingkan hash kunci yang disajikan server dengan pin dari QR, jadi
 * server tidak bisa menyajikan kunci buatannya sendiri. Ini menutup swap tanpa
 * bergantung pada KT: identitas akun sudah dirotasi saat approve, sehingga KT
 * hanya menyimpan kunci perangkat BARU pada saat impor.
 */

import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  PQ_V2_DOMAINS,
  mlDsaSign,
  mlDsaVerify,
} from '@nyx/shared';

import { getSodium } from './sodiumInitializer';

/** Versi bentuk manifest; dinaikkan bila field/urutan berubah. */
export const HISTORY_MANIFEST_VERSION = 1;

const HISTORY_MANIFEST_DOMAIN = 'nyx-history-archive-v1';

export interface HistoryArchiveManifest {
  /** Perangkat penerima (hasil approve). Tanda tangan tidak berlaku untuk device lain. */
  deviceId: string;
  size: number;
  records: number;
  digest: string;
}

/** Tanda tangan hilang/rusak atau manifest tidak cocok — selalu fail-closed. */
export class HistorySignatureError extends Error {
  readonly code = 'HISTORY_SIGNATURE_INVALID';
  constructor(message = 'History archive signature is invalid.') {
    super(message);
    this.name = 'HistorySignatureError';
  }
}

/**
 * Bentuk kanonik (ASCII, pemisah `\n`). `size`/`records` diserialkan sebagai
 * desimal tanpa pemisah ribuan supaya kedua perangkat menghitung byte yang sama.
 */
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

/** `base64url` 32-byte panjang tanpa padding (dipakai wire). */
export function historySignatureB64Length(): number {
  return Math.ceil((ML_DSA_65_SIGNATURE_BYTES * 4) / 3);
}

export function historySignerKeyB64Length(): number {
  return Math.ceil((ML_DSA_65_PUBLIC_KEY_BYTES * 4) / 3);
}

/** Tanda tangan manifest dengan kunci privat ML-DSA perangkat lama. */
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

/**
 * Verifikasi tanda tangan manifest. `false` untuk semua bentuk rusak — pemanggil
 * tidak boleh memperlakukan error sebagai "cocok".
 */
/**
 * Pin kunci penanda tangan untuk fragmen QR: BLAKE2b-256 atas kunci publik
 * ML-DSA (base64url). 43 karakter, cukup kecil untuk QR, dan tidak bisa
 * dibalik menjadi kunci lain.
 */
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

/**
 * Verifikasi tanda tangan manifest. Bila `expectedSignerPin` diberikan, kunci
 * yang disajikan server harus ber-hash sama dengan pin dari QR — server tidak
 * bisa mengganti penanda tangan. `false` untuk semua bentuk rusak.
 */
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
      // Pin = hash kunci publik (bukan rahasia), jadi perbandingan biasa cukup
      // dan tidak melibatkan dua realm Uint8Array seperti `memcmp`.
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
