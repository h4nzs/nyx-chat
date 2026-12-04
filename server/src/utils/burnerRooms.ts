// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { randomBytes } from 'node:crypto'
import { openAtRest, sealAtRest } from './atRestSecrets.js'

/**
 * [AUDIT PASS 16] Kunci Redis + bentuk room Burner.
 *
 * `burner:destroy` dulu hanya memakai `roomId` dari payload: SEMUA guest
 * memegang roomId (ada di link), jadi siapa pun bisa mengakhiri room orang
 * lain. Sekarang room dibuat lewat `POST /api/burner/rooms` (ber-autentikasi),
 * server menyimpan `identityTag` host di `burner:host:<roomId>`, dan destroy
 * hanya diterima bila tag pemanggil cocok. Room tanpa baris host (dibuat klien
 * lama) ditolak — greenfield, tidak ada jalur kompatibilitas.
 */

/** Status terminated disimpan 24 jam; guest offline tetap melihat room mati. */
export const BURNER_TERMINATED_TTL_SECONDS = 86400;

/**
 * Baris host harus hidup selama room mungkin dipakai. Link burner tidak
 * kedaluwarsa sendiri; 7 hari cukup untuk sesi percakapan sekali pakai dan
 * tetap terkendali bila room ditinggalkan.
 */
export const BURNER_HOST_TTL_SECONDS = 7 * 86400;

export function burnerTerminatedKey(roomId: string): string {
  return `burner:terminated:${roomId}`;
}

export function burnerHostKey(roomId: string): string {
  return `burner:host:${roomId}`;
}

/**
 * Bentuk room id: `burner_` + hex 32. Divalidasi supaya endpoint REST tidak
 * bisa dipakai memanggil key Redis sembarang (`burner:room:*`, key internal
 * lain) dan supaya panjang key terbatas — fail-closed, bukan sanitasi longgar.
 */
export function isValidBurnerRoomId(roomId: unknown): roomId is string {
  return typeof roomId === 'string' && /^burner_[A-Za-z0-9]{1,64}$/.test(roomId);
}

/** Room id dibuat SERVER (128-bit), bukan oleh klien, agar host bisa diikat. */
export function newBurnerRoomId(): string {
  return `burner_${randomBytes(16).toString('hex')}`;
}

/**
 * Identitas host yang disimpan server saat room dibuat.
 *
 * [AUDIT PASS 16] Dulu host ditentukan dari payload/klien: `burner:send`
 * meneruskan ciphertext ke `hostUserId` apa pun yang dikirim guest, dan guest
 * bisa membuat link yang mengaku host orang lain. Bundle ini ditulis HANYA oleh
 * `POST /api/burner/rooms` (setelah device dibuktikan milik akun), sehingga
 * routing dan verifikasi link memakai nilai milik server.
 */
export interface BurnerHostBundle {
  userId: string
  deviceId: string
  pqPk: string
}

const BUNDLE_USER_ID_MAX = 64
const BUNDLE_DEVICE_ID_MAX = 64
const BUNDLE_KEY_MAX = 4096

function isBundleString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

/** Bagian bundle yang dikirim klien; `userId` TIDAK pernah dari body. */
export interface BurnerHostInput {
  deviceId: string
  pqPk: string
}

/**
 * Validasi body `POST /api/burner/rooms`. `null` = tolak permintaan.
 *
 * Batas panjang dikunci di sini, bukan dipercaya dari klien: nilai ini masuk ke
 * blob ter-seal di Redis dan kemudian dibandingkan dengan link yang dibuka
 * guest, jadi bentuk yang aneh harus mati di pintu masuk.
 */
export function parseBurnerHostInput(value: unknown): BurnerHostInput | null {
  if (!value || typeof value !== 'object') return null
  const { deviceId, pqPk } = value as Partial<BurnerHostInput>
  if (!isBundleString(deviceId, BUNDLE_DEVICE_ID_MAX)) return null
  if (!isBundleString(pqPk, BUNDLE_KEY_MAX)) return null
  return { deviceId, pqPk }
}

/**
 * Bentuk yang boleh dilihat guest di `GET /:roomId/status`. Semua nilai sudah
 * ada di link; `userId` ikut supaya klien bisa menolak link yang menempelkan
 * identitas host lain ke room milik penyerang.
 */
export function toBurnerHostStatus(bundle: BurnerHostBundle | null): BurnerHostBundle | null {
  if (!bundle) return null
  return { userId: bundle.userId, deviceId: bundle.deviceId, pqPk: bundle.pqPk }
}

export async function encodeBurnerHost(bundle: BurnerHostBundle): Promise<string> {
  return sealAtRest(JSON.stringify(bundle))
}

/** `null` untuk baris hilang/rusak — pemanggil harus fail-closed. */
export async function decodeBurnerHost(sealed: string | null | undefined): Promise<BurnerHostBundle | null> {
  const raw = await openAtRest(sealed).catch(() => null)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<BurnerHostBundle>
    if (
      isBundleString(parsed.userId, BUNDLE_USER_ID_MAX)
      && isBundleString(parsed.deviceId, BUNDLE_DEVICE_ID_MAX)
      &&       isBundleString(parsed.pqPk, BUNDLE_KEY_MAX)
    ) {
      return {
        userId: parsed.userId,
        deviceId: parsed.deviceId,
        pqPk: parsed.pqPk,
      }
    }
  } catch {
    // JSON rusak = bundle tidak ada.
  }
  return null
}
