// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [SEC 2026-12-03] Autentikasi kunci perangkat baru pada tautan perangkat.
 *
 * Masalah yang ditutup: perangkat lama menyegel kunci arsip riwayat (`K`) ke
 * X-Wing public key perangkat baru yang **diterimanya lewat server**
 * (`auth:linking_request`). QR hanya membawa token yang dibuat perangkat lama,
 * jadi server yang jahat/terkompromi bisa menukar kunci itu dengan miliknya:
 * perangkat lama menyegel `K` ke kunci palsu, server membuka `K`, membaca
 * seluruh arsip — tanpa jejak di kedua perangkat.
 *
 * Perbandingan kode 6 digit sebelumnya tidak cukup: server bisa membuat pasangan
 * kunci X-Wing acak sampai kode 20-bit-nya kebetulan sama (±10^6 percobaan,
 * murah) lalu mengirim kunci itu. Tidak ada komitmen sebelum kode ditampilkan.
 *
 * Solusi: rahasia `s` 256-bit dibuat perangkat LAMA dan ditaruh di **fragmen**
 * URL QR (`/link?t=…#s=…`), yang tidak pernah dikirim ke server
 * (fragmen tidak ikut HTTP request). Perangkat baru mengirim
 * `tag = MAC(s, transkrip kunci publiknya)` pada `claim`; perangkat lama
 * memverifikasi tag itu dengan `s` yang hanya ia tahu SEBELUM approve/menyegel.
 * Server tidak bisa memalsukan tag untuk kunci lain tanpa `s`, dan tidak bisa
 * memilih kunci yang kodenya kebetulan cocok.
 *
 * Transkrip mengikat token + semua kunci publik perangkat baru + versi domain,
 * sehingga tag tidak bisa dipakai ulang untuk token atau perangkat lain.
 */

import { getSodium } from './sodiumInitializer';

/** Domain separation: tag ini tidak boleh bertabrakan dengan MAC lain. */
export const LINK_TAG_DOMAIN = 'nyx-link-tag-v1';

/** Versi bentuk transkrip; dinaikkan bila urutan/isi berubah. */
const LINK_TAG_TRANSCRIPT_VERSION = '1';

/** Rahasia QR: 32 byte (256 bit) base64url tanpa padding. */
export const LINK_SECRET_BYTES = 32;

/** Bentuk `s` dan `tag` di wire/URL: base64url 32 byte tanpa padding. */
export const LINK_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Kunci publik perangkat baru yang diikat oleh tag. */
export interface DeviceLinkTranscript {
  /** Token QR yang dipakai claim (hex 64) — mengikat tag ke satu tautan. */
  token: string;
  publicKey: string;
  pqPublicKey?: string;
  signingKey: string;
  signingKeyV2?: string;
}

/** Tag tidak bisa dihitung/diverifikasi (input rusak) — selalu fail-closed. */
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

/**
 * Transkrip kanonik. Pemisah `\n` + field kosong untuk kunci yang tidak ada
 * memastikan dua perangkat menghitung byte yang sama, dan `signingKeyV2` yang
 * hilang tidak bisa "bergeser" menjadi field lain.
 */
export function encodeLinkTranscript(transcript: DeviceLinkTranscript): string {
  return [
    LINK_TAG_DOMAIN,
    LINK_TAG_TRANSCRIPT_VERSION,
    transcript.token,
    transcript.publicKey,
    transcript.pqPublicKey ?? '',
    transcript.signingKey,
    transcript.signingKeyV2 ?? '',
  ].join('\n');
}

/** Rahasia QR baru (32 byte acak) — dibuat perangkat lama, tidak pernah ke server. */
export async function createLinkSecret(): Promise<string> {
  const sodium = await getSodium();
  return base64UrlNoPadding(sodium, sodium.randombytes_buf(LINK_SECRET_BYTES));
}

/**
 * `tag = keyed-BLAKE2b(s, transkrip)`. Deterministik di kedua perangkat; kunci
 * acak per tautan membuat tag tidak bisa ditebak atau dipakai ulang.
 */
export async function computeLinkTag(
  secretB64: string,
  transcript: DeviceLinkTranscript
): Promise<string> {
  const sodium = await getSodium();
  const key = decodeSecret(sodium, secretB64);
  // Transkrip murni ASCII, dan `new Uint8Array` di sini adalah tipe yang
  // diterima libsodium di semua realm (TextEncoder jsdom/Node pernah ditolak).
  const text = encodeLinkTranscript(transcript);
  const message = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) message[i] = text.charCodeAt(i) & 0xff;
  return base64UrlNoPadding(sodium, sodium.crypto_generichash(32, message, key));
}

/**
 * Verifikasi tag dengan perbandingan waktu-konstan. `false` untuk semua input
 * rusak/kosong — pemanggil tidak boleh memperlakukan error sebagai "cocok".
 */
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
