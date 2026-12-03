// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { randomBytes } from 'node:crypto'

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
