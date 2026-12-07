// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT self-host passkeys] RP ID WebAuthn harus cocok dengan origin browser.
 * Domain resmi tidak boleh di-hardcode: self-host di domain lain akan ditolak
 * browser sebelum kriptografi apa pun dijalankan.
 *
 * Urutan konfigurasi:
 *   1. `WEBAUTHN_ORIGIN` (satu atau beberapa origin, dipisah koma) bila diisi.
 *   2. `CORS_ORIGIN` (origin aplikasi yang sudah dipercaya).
 *   3. Default produksi resmi.
 *
 * `WEBAUTHN_RP_ID` opsional; bila kosong, diambil dari domain induk bersama
 * origin publik. RP ID harus berupa domain (bukan URL) dan setiap origin harus
 * host yang sama atau subdomainnya — aturan yang sama dengan browser.
 */

export interface WebAuthnConfig {
  rpID: string;
  origins: string[];
}

const DEFAULT_ORIGIN = 'https://app.nyx-app.my.id';

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function parseOrigin(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`WEBAUTHN_ORIGIN bukan URL yang valid: ${raw}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new Error(`WEBAUTHN_ORIGIN harus https (kecuali localhost): ${raw}`);
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`WEBAUTHN_ORIGIN harus origin tanpa path/query: ${raw}`);
  }
  return url;
}

function normalizedOrigin(url: URL): string {
  return url.origin;
}

/**
 * RP ID untuk beberapa origin: domain induk yang sama. Deployment resmi
 * memakai `app.nyx-app.my.id` + `nyx-app.my.id`, jadi mengambil host origin
 * pertama saja akan menolak origin kedua. Host satu label/IP (mis. `localhost`)
 * hanya sah bila semua origin memakai host yang sama.
 */
function commonRpID(hosts: string[]): string {
  const unique = Array.from(new Set(hosts.map((host) => host.toLowerCase())));
  if (unique.length === 1) return unique[0]!;

  const labelSets = unique.map((host) => host.split('.').reverse());
  const first = labelSets[0]!;
  const common: string[] = [];
  for (let index = 0; index < first.length; index += 1) {
    const label = first[index]!;
    if (labelSets.every((labels) => labels[index] === label)) common.push(label);
    else break;
  }

  if (common.length < 2) {
    throw new Error(
      'Beberapa origin WebAuthn tidak berbagi domain induk; set WEBAUTHN_RP_ID eksplisit.',
    );
  }
  // label dibalik; balik lagi menjadi domain normal.
  return common.reverse().join('.');
}

export function resolveWebAuthnConfig(env: NodeJS.ProcessEnv = process.env): WebAuthnConfig {
  const configured = splitList(env.WEBAUTHN_ORIGIN);
  const cors = splitList(env.CORS_ORIGIN);
  const rawOrigins = configured.length > 0
    ? configured
    : cors.length > 0
      ? cors
      : [DEFAULT_ORIGIN];

  const parsed = rawOrigins.map(parseOrigin);
  const configuredRp = (env.WEBAUTHN_RP_ID ?? '').trim().toLowerCase();

  // CORS sering memuat localhost di samping domain publik. Di production pilih
  // domain publik yang koheren; di development pilih loopback agar passkey di
  // http://localhost tidak ditolak RP ID domain publik. `WEBAUTHN_ORIGIN`
  // eksplisit tetap ketat: semua origin harus tercakup.
  const hosts = parsed.map((url) => url.hostname.toLowerCase());
  const loopbackHosts = hosts.filter(isLoopback);
  const publicHosts = hosts.filter((host) => !isLoopback(host) && host.includes('.'));
  const hostFallback = env.NODE_ENV === 'production'
    ? publicHosts
    : loopbackHosts.length > 0
      ? loopbackHosts
      : publicHosts;
  const rpID = configuredRp || commonRpID(
    configured.length > 0
      ? parsed.map((url) => url.hostname)
      : hostFallback.length > 0
        ? hostFallback
        : parsed.map((url) => url.hostname),
  );
  if (!rpID || rpID.includes('/') || rpID.includes(':')) {
    throw new Error('WEBAUTHN_RP_ID harus berupa domain tanpa protokol/port');
  }

  const origins = Array.from(new Set(
    parsed
      .filter((url) => {
        const host = url.hostname.toLowerCase();
        return host === rpID || host.endsWith(`.${rpID}`);
      })
      .map(normalizedOrigin),
  ));
  if (origins.length === 0) {
    throw new Error(
      `WEBAUTHN_RP_ID (${rpID}) tidak mencakup satu pun origin yang dikonfigurasi; ` +
        'RP ID harus domain origin itu atau domain induknya.',
    );
  }

  return { rpID, origins };
}
