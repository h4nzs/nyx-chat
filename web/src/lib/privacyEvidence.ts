// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx.app.my.id].

/**
 * [Privacy Self-Check] Bukti round-trip lapisan privasi.
 *
 * Panel "Privacy Self-Check" hanya boleh menyebut sebuah lapisan `active` bila
 * ada bukti nyata di perangkat. Untuk OHTTP dan pencarian privat, bukti itu
 * belum pernah disimpan: `configured` adalah status tertinggi yang bisa
 * dicapai, bahkan setelah relay benar-benar melayani permintaan. Modul ini
 * menutup celah itu dengan satu timestamp per lapisan, ditulis setelah
 * round-trip berhasil.
 *
 * Batas yang disengaja:
 *  - hanya timestamp, bukan isi permintaan, bukan identitas;
 *  - nilai disegel at-rest (`encryptValueAtRest`, format `ENC1:`), tidak ada
 *    fallback plaintext;
 *  - kegagalan menulis TIDAK pernah menggagalkan pencarian — bukti ini hanya
 *    dipakai panel, jadi semua error ditelan;
 *  - penulisan di-throttle: satu round-trip per lapisan per 5 menit. Tanpa itu
 *    setiap ketikan di kotak pencarian akan menulis SQLite + seal.
 */

import { decryptValueAtRest, encryptValueAtRest } from './keychainDb';

export type PrivacyRoundTripLayer = 'ohttp' | 'oprf' | 'pir';

export type PrivacyRoundTrips = Partial<Record<PrivacyRoundTripLayer, number>>;

const KEY_PREFIX = 'privacy:rt:';

const LAYERS: readonly PrivacyRoundTripLayer[] = ['ohttp', 'oprf', 'pir'];

/** Jarak minimum antar penulisan bukti untuk satu lapisan. */
export const EVIDENCE_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** Cache sesi: panel tidak perlu membuka SQLite bila sudah ada nilai segar. */
let memory: PrivacyRoundTrips = {};

/** Fungsi murni supaya aturan throttle bisa diuji tanpa I/O. */
export function evidenceDue(previous: number | undefined, now: number): boolean {
  return previous === undefined || now - previous >= EVIDENCE_WRITE_INTERVAL_MS;
}

async function openKv() {
  const { getKvStore } = await import('./storage/appKv');
  return getKvStore();
}

/** Catat satu round-trip berhasil. Tidak pernah melempar. */
export async function recordPrivacyRoundTrip(
  layer: PrivacyRoundTripLayer,
  now: number = Date.now()
): Promise<void> {
  if (!evidenceDue(memory[layer], now)) return;
  memory = { ...memory, [layer]: now };

  try {
    const sealed = await encryptValueAtRest(new Date(now).toISOString());
    const kv = await openKv();
    await kv.put({ key: `${KEY_PREFIX}${layer}`, value: sealed });
  } catch {
    // Vault terkunci / SQLite tidak tersedia: bukti tetap di memori sesi ini.
  }
}

/** Baca semua bukti (gabungan memori + yang tersegel di disk). */
export async function loadPrivacyRoundTrips(): Promise<PrivacyRoundTrips> {
  const out: PrivacyRoundTrips = { ...memory };

  let kv: Awaited<ReturnType<typeof openKv>>;
  try {
    kv = await openKv();
  } catch {
    return out;
  }

  for (const layer of LAYERS) {
    try {
      const sealed = await kv.get<string>(`${KEY_PREFIX}${layer}`);
      if (typeof sealed !== 'string') continue;
      const plain = await decryptValueAtRest(sealed);
      if (plain === null) continue;
      const parsed = Date.parse(plain);
      if (!Number.isFinite(parsed)) continue;
      const current = out[layer];
      if (current === undefined || parsed > current) out[layer] = parsed;
    } catch {
      // Baris tidak bisa dibuka (kunci lama / rusak): abaikan, jangan tebak.
    }
  }

  return out;
}

/**
 * Hapus bukti milik sesi/akun ini. Dipanggil saat logout supaya akun berikutnya
 * di perangkat yang sama tidak mewarisi klaim `active` dari akun sebelumnya.
 * Kegagalan SQLite tidak boleh menggagalkan logout.
 */
export async function clearPrivacyEvidence(): Promise<void> {
  memory = {};
  try {
    const kv = await openKv();
    await kv.deleteByPrefix(KEY_PREFIX);
  } catch {
    // Vault terkunci / SQLite tidak tersedia: cache memori sudah bersih.
  }
}

/** Test-only: kosongkan cache memori. */
export function _resetPrivacyEvidenceForTests(): void {
  memory = {};
}
