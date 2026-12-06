// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT recovery replay] Baca-dan-hapus nonce pemulihan harus satu operasi.
 *
 * Dulu route memakai `get` lalu `del` terpisah. Dua request paralel bisa sama-
 * sama membaca nilai sebelum salah satunya menghapus, lalu keduanya lolos
 * verifikasi dan mereset akun. Redis `GETDEL` menutup jendela itu.
 *
 * Kandidat identifier diproses berurutan karena hanya satu yang memiliki key
 * (bentuk Argon2id mentah atau nilai ter-pepper). Key yang tidak ada tidak
 * mengubah state.
 */
export interface RecoveryNonceStore {
  getDel(key: string): Promise<string | null>;
}

export async function consumeRecoveryNonce(
  store: RecoveryNonceStore,
  identifierCandidates: readonly string[],
  keyPrefix = 'recover_nonce:',
): Promise<string | null> {
  for (const candidate of identifierCandidates) {
    const nonce = await store.getDel(`${keyPrefix}${candidate}`);
    if (nonce) return nonce;
  }
  return null;
}
