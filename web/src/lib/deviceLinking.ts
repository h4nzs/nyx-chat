// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [LINK 2026-10-18] Klien untuk pairing perangkat lewat QR.
 *
 * Kontrak server (docs/12-api-reference.md, docs/14-auth-identity.md):
 *   POST /api/auth/link/claim     → { pendingId }
 *   GET  /api/auth/link/status/:id → { state: 'pending'|'approved'|'expired' }
 *   POST /api/auth/link/approve   → { ok, deviceId }        (butuh sesi)
 *   POST /api/auth/link/deny      → { ok }                  (butuh sesi)
 *   POST /api/auth/link/complete  → { deviceId, usernameHash }
 *
 * `complete` sengaja tidak mengembalikan token sesi: klien melanjutkan dengan
 * `useAuthStore.login()` yang sudah ada (verifikasi password + dekripsi kunci),
 * sehingga tidak ada jalur pembuatan sesi kedua.
 */

import { api } from './api';
import { getBrowserFingerprint } from '../utils/fingerprint';

/** Parameter URL tempat token QR dibawa (`/link?t=<token>`). */
export const LINK_TOKEN_QUERY_PARAM = 't';

/**
 * [SEC 2026-12-03] Rahasia QR di FRAGMEN (`#s=<secret>`). Fragmen tidak ikut
 * dikirim ke server, jadi server tidak pernah melihat `s` yang dipakai untuk
 * memverifikasi kunci perangkat baru (`deviceLinkTag.ts`).
 */
export const LINK_SECRET_HASH_PARAM = 's';

/**
 * [SEC 2026-12-03] Hash kunci penanda tangan arsip (fragmen `#k=`) — mengikat
 * kunci ML-DSA perangkat lama ke QR, yang tidak pernah dilihat server.
 */
export const LINK_SIGNER_PIN_HASH_PARAM = 'k';

/** Bentuk `s`/`k`: base64url 32 byte tanpa padding (43 karakter). */
const LINK_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export type DeviceLinkState = 'pending' | 'approved' | 'expired';

export interface DeviceLinkClaimInput {
  token: string;
  /** Identitas perangkat X-Wing (1.216 B) — satu-satunya identitas. */
  pqPublicKey: string;
  /** Kunci verifikasi ML-DSA-65 perangkat baru. */
  signingKeyV2: string;
  encryptedPrivateKey: string;
  deviceName?: string;
  /** MAC rahasia QR atas kunci publik di atas (wajib; server tidak bisa membuatnya). */
  linkTag: string;
}

export interface DeviceLinkClaimResult {
  pendingId: string;
}

export interface DeviceLinkCompletion {
  deviceId: string;
  /** Hash identifier akun — dipakai langsung oleh `useAuthStore.login()`. */
  usernameHash: string;
}

/**
 * QR yang dipindai perangkat baru: URL halaman `/link` + token sekali pakai +
 * rahasia `s` di fragmen. Fragmen tidak dikirim ke server; tanpa `s` perangkat
 * baru tidak bisa membuat tag dan tautan tidak bisa diselesaikan.
 */
export function buildDeviceLinkUrl(
  origin: string,
  linkingToken: string,
  linkSecret: string,
  signerKeyPin?: string
): string {
  const base = `${origin.replace(/\/$/, '')}/link?${LINK_TOKEN_QUERY_PARAM}=${encodeURIComponent(linkingToken)}#${LINK_SECRET_HASH_PARAM}=${encodeURIComponent(linkSecret)}`;
  return signerKeyPin
    ? `${base}&${LINK_SIGNER_PIN_HASH_PARAM}=${encodeURIComponent(signerKeyPin)}`
    : base;
}

/**
 * Ambil rahasia QR dari URL hasil scan, fragmen mentah (`#s=…`), atau URL yang
 * ditempel manual. Nilai selain 32 byte base64url → null (tautan tidak lengkap).
 */
/**
 * Ambil pin kunci penanda tangan (`#k=`) dari URL/fragmen. `null` bila tidak
 * ada / rusak — pemanggil memperlakukan itu sebagai "tidak bisa membuktikan
 * pembuat arsip" dan menolak arsip bertanda tangan (fail-closed).
 */
export function parseDeviceLinkSignerPin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const hashText = value.startsWith('#') ? value.slice(1) : value;
  if (!value.includes('?') && !value.includes('://') && !value.startsWith('/')) {
    const pin = new URLSearchParams(hashText).get(LINK_SIGNER_PIN_HASH_PARAM)?.trim();
    return pin && LINK_SECRET_FORMAT.test(pin) ? pin : null;
  }

  try {
    const url = new URL(value, 'https://nyx.invalid');
    const pin = new URLSearchParams(url.hash.replace(/^#/, '')).get(LINK_SIGNER_PIN_HASH_PARAM)?.trim();
    return pin && LINK_SECRET_FORMAT.test(pin) ? pin : null;
  } catch {
    return null;
  }
}

export function parseDeviceLinkSecret(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  // Input langsung berupa fragmen (mis. clipboard hanya membawa `#s=…`).
  const hashText = value.startsWith('#') ? value.slice(1) : value;
  if (!value.includes('?') && !value.includes('://') && !value.startsWith('/')) {
    const secret = new URLSearchParams(hashText).get(LINK_SECRET_HASH_PARAM)?.trim();
    return secret && LINK_SECRET_FORMAT.test(secret) ? secret : null;
  }

  try {
    const url = new URL(value, 'https://nyx.invalid');
    const secret = new URLSearchParams(url.hash.replace(/^#/, '')).get(LINK_SECRET_HASH_PARAM)?.trim();
    return secret && LINK_SECRET_FORMAT.test(secret) ? secret : null;
  } catch {
    return null;
  }
}

/**
 * Ambil token dari hasil scan (URL penuh / path relatif) atau input manual
 * (token mentah). Nilai yang JELAS berupa tautan tetapi tanpa `t=` menghasilkan
 * null — lebih baik "tautan tidak sah" daripada mengirim URL sebagai token lalu
 * ditolak dengan pesan yang membingungkan.
 */
export function parseDeviceLinkToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  const looksLikeLink = hasScheme || value.startsWith('/') || value.includes('?');
  if (looksLikeLink) {
    try {
      const url = new URL(value, 'https://nyx.invalid');
      const fromQuery = url.searchParams.get(LINK_TOKEN_QUERY_PARAM);
      const parsed = fromQuery?.trim();
      return parsed ? parsed : null;
    } catch {
      return null;
    }
  }

  return value;
}

/**
 * Daftarkan kunci perangkat baru. Fingerprint/installation dikirim sebagai
 * header PERANGKAT INI supaya server mengikat device row ke hardware yang benar
 * (bukan ke perangkat lama yang menyetujui).
 */
export async function claimDeviceLink(input: DeviceLinkClaimInput): Promise<DeviceLinkClaimResult> {
  const fingerprint = await getBrowserFingerprint();
  return api<DeviceLinkClaimResult>('/api/auth/link/claim', {
    method: 'POST',
    headers: { 'X-Nyx-Fingerprint': fingerprint },
    body: JSON.stringify(input),
  });
}

/**
 * [docs/40 §40.4] Kesiapan arsip riwayat. Perangkat baru WAJIB menunggu
 * `history !== 'preparing'` sebelum `complete`: login-nya mencabut sesi
 * perangkat lama, dan unggahan yang masih berjalan akan terpotong.
 */
export type DeviceLinkHistoryStatus = 'none' | 'preparing' | 'ready';

export interface DeviceLinkStatus {
  state: DeviceLinkState;
  history: DeviceLinkHistoryStatus;
}

export async function getDeviceLinkStatus(pendingId: string): Promise<DeviceLinkStatus> {
  const res = await api<{ state?: DeviceLinkState; history?: DeviceLinkHistoryStatus }>(
    `/api/auth/link/status/${encodeURIComponent(pendingId)}`
  );
  const state = res?.state;
  const history = res?.history;
  return {
    state: state === 'approved' || state === 'expired' ? state : 'pending',
    history: history === 'preparing' || history === 'ready' ? history : 'none',
  };
}

export async function approveDeviceLink(
  pendingId: string,
  options: { expectHistory?: boolean } = {}
): Promise<{ deviceId: string }> {
  return api<{ deviceId: string }>('/api/auth/link/approve', {
    method: 'POST',
    body: JSON.stringify({
      pendingId,
      ...(options.expectHistory ? { expectHistory: true } : {}),
    }),
  });
}

export async function denyDeviceLink(pendingId: string): Promise<void> {
  await api('/api/auth/link/deny', {
    method: 'POST',
    body: JSON.stringify({ pendingId }),
  });
}

/**
 * Menyelesaikan tautan. Password dikirim ulang dan diverifikasi server SEBELUM
 * state tautan dibakar — salah ketik password tidak menghabiskan QR.
 */
export async function completeDeviceLink(
  pendingId: string,
  password: string
): Promise<DeviceLinkCompletion> {
  return api<DeviceLinkCompletion>('/api/auth/link/complete', {
    method: 'POST',
    body: JSON.stringify({ pendingId, password }),
  });
}
