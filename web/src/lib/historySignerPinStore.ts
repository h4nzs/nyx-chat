// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [SEC 2026-12-03] Pin kunci penanda tangan arsip riwayat.
 *
 * Nilainya HASH BLAKE2b-256 dari kunci publik ML-DSA perangkat lama — bukan
 * rahasia, bukan kunci, dan tidak bisa dipakai untuk mengenali siapa pun.
 * Disimpan plaintext hanya supaya percobaan ulang impor (setelah app restart)
 * masih bisa membuktikan kunci yang disajikan server, bukan menerima kunci
 * apa pun. Tanpa pin, arsip bertanda tangan DITOLAK (fail-closed).
 */

import { getKvStore } from './storage/appKv';

export const HISTORY_SIGNER_PIN_KEY = 'nyx_link_history_signer_pin';

/** Bentuk pin: base64url 32 byte tanpa padding. */
const PIN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export async function saveHistorySignerPin(pin: string): Promise<void> {
  if (!PIN_FORMAT.test(pin)) throw new Error('INVALID_HISTORY_SIGNER_PIN');
  try {
    await (await getKvStore()).put({ key: HISTORY_SIGNER_PIN_KEY, value: pin });
  } catch (error) {
    console.warn('[Link] Gagal menyimpan pin kunci penanda tangan:', error);
  }
}

export async function readHistorySignerPin(): Promise<string | null> {
  try {
    const stored = await (await getKvStore()).get(HISTORY_SIGNER_PIN_KEY);
    return typeof stored === 'string' && PIN_FORMAT.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

export async function clearHistorySignerPin(): Promise<void> {
  try {
    await (await getKvStore()).delete(HISTORY_SIGNER_PIN_KEY);
  } catch (error) {
    console.warn('[Link] Gagal menghapus pin kunci penanda tangan:', error);
  }
}
