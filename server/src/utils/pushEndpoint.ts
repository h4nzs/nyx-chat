// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT push SSRF] Endpoint push berasal dari klien, jadi server tidak boleh
 * menganggapnya sebagai URL apa pun. Tanpa allowlist, akun mana pun bisa
 * memakai `webpush.sendNotification()` sebagai proxy HTTPS ke host internal
 * atau host miliknya sendiri.
 *
 * Daftar ini sengaja hanya berisi host publik milik penyedia push browser.
 * Jangan menambahkan wildcard umum (mis. `.cloudfront.net`): endpoint yang sah
 * selalu berada di bawah host provider, bukan CDN sembarang.
 */

/** Batas panjang endpoint; FCM/APNs normal jauh di bawah ini. */
export const PUSH_ENDPOINT_MAX_LENGTH = 2048;

/** Batas jumlah langganan push per perangkat, supaya satu akun tidak bisa
 *  membuat ribuan baris dan memicu ribuan request per pesan. */
export const PUSH_MAX_SUBSCRIPTIONS_PER_DEVICE = 3;

/** Host exact atau suffix (dengan titik di depan) milik penyedia push. */
const PUSH_HOST_RULES: ReadonlyArray<{ exact?: string; suffix?: string }> = [
  { exact: 'fcm.googleapis.com' },
  { exact: 'updates.push.services.mozilla.com' },
  { suffix: '.push.services.mozilla.com' },
  { exact: 'web.push.apple.com' },
  { exact: 'push.apple.com' },
  { suffix: '.notify.windows.com' },
];

function hostAllowed(hostname: string): boolean {
  return PUSH_HOST_RULES.some((rule) => {
    if (rule.exact) return hostname === rule.exact;
    return rule.suffix ? hostname.endsWith(rule.suffix) : false;
  });
}

/**
 * Apakah endpoint ini boleh dipanggil server?
 *
 * Syarat: HTTPS, tanpa userinfo, port default 443, dan host termasuk provider
 * push yang dikenal. Hostname dinormalisasi (huruf kecil, tanpa titik akhir)
 * supaya `FCM.GoogleAPIs.com.` tidak lolos sebagai host berbeda.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return false;
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  // Provider push memakai 443. Port lain membuka jalur ke layanan TLS internal
  // pada host publik yang sama dan tidak pernah dibutuhkan klien nyata.
  if (url.port && url.port !== '443') return false;

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) return false;

  return hostAllowed(hostname);
}
