// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
//
// [docs/35 Fase 8 residual] Stack E2E khusus OHTTP.
//
// Spec OHTTP tidak bisa memakai dev server biasa karena gateway hanya dipasang
// saat `OHTTP_ENABLED=1` + sepasang kunci P-256. Konfigurasi ini menyalakan
// stack sendiri di port terpisah (API 4100, web 5273) dengan kunci uji yang
// dibuat saat config dimuat — jadi tidak ada kunci privat yang di-commit dan
// dev server 4000 milik developer tidak perlu disentuh/restart.
//
// `NYX_E2E_API_PROXY_TARGET` (dibaca `vite.config.ts`) mengarahkan proxy Vite
// ke API 4100, termasuk `/api/ohttp/*`; relay → gateway → loopback API berjalan
// persis seperti deployment dengan OHTTP aktif.
//
// Jalankan: `pnpm --filter nyx-web run test:e2e:ohttp`.
import { defineConfig, devices } from '@playwright/test';
import crypto from 'node:crypto';
import { OHTTP_KEM_XWING, generateOhttpKeyPair } from '@nyx/shared';

const API_PORT = 4100;
const WEB_PORT = 5273;
/**
 * Exporter metrik stack uji. Bukan 9464: API dev pemilik port itu bisa hidup di
 * mesin developer, dan EADDRINUSE hanya akan mengotori log. Spec OHTTP memakai
 * port ini untuk membuktikan jalur tag klien relay benar-benar aktif.
 */
const E2E_METRICS_PORT = 19464;
/** Token internal relay→gateway→API (≥32 karakter; lihat `server/src/ohttp/config.ts`). */
const E2E_INTERNAL_TOKEN = crypto.randomBytes(32).toString('base64url');

/** Kunci HPKE P-256 untuk gateway uji (raw 32-byte scalar + titik 65 byte). */
function ohttpTestKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const privateJwk = privateKey.export({ format: 'jwk' }) as { d?: string };
  const publicJwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!privateJwk.d || !publicJwk.x || !publicJwk.y) {
    throw new Error('OHTTP E2E: gagal mengekspor kunci P-256');
  }
  const x = Buffer.from(publicJwk.x, 'base64url');
  const y = Buffer.from(publicJwk.y, 'base64url');
  return {
    privateKey: Buffer.from(privateJwk.d, 'base64url').toString('base64url'),
    publicKey: Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url'),
  };
}

const keys = ohttpTestKeys();
// [docs/43 §43.12.4] Suite hybrid ikut dinyalakan. Kunci dibuat saat config
// dimuat (bukan di-commit); klien baru akan memilih X-Wing lewat Accept, dan
// spec membuktikan pin hybrid benar-benar terpasang.
const xwingKeys = await generateOhttpKeyPair(OHTTP_KEM_XWING);
// DB uji terpisah bila disediakan (lihat playwright.config.ts).
const e2eDatabaseEnv: Record<string, string> = process.env.NYX_E2E_DATABASE_URL
  ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
  : {};

export default defineConfig({
  testDir: './e2e',
  // [docs/43 §43.4.1] Gate sync anonim ikut di stack ini karena keduanya
  // membutuhkan relay/gateway OHTTP; `PP_SYNC_REQUIRED=1` tidak memengaruhi
  // pencarian OHTTP, hanya `/api/groups/sync`.
  testMatch: /(ohttp|privacyPassSync)\.spec\.ts/,
  workers: 1,
  globalSetup: './e2e/global.setup.ts',
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: false,
      timeout: 180 * 1000,
      env: {
        PORT: String(API_PORT),
        // The spec bursts KT proofs from one client; the limiter is not the subject.
        SKIP_RATE_LIMIT: '1',
        OHTTP_ENABLED: '1',
        OHTTP_TOKEN_MODE: 'off',
        // Spec privacyPassSync membuktikan gate ini menolak sync tanpa bukti.
        PP_SYNC_REQUIRED: '1',
        OHTTP_PRIVATE_KEY: keys.privateKey,
        OHTTP_PUBLIC_KEY: keys.publicKey,
        OHTTP_XWING_PRIVATE_KEY: Buffer.from(xwingKeys.privateKey).toString('base64url'),
        OHTTP_XWING_PUBLIC_KEY: Buffer.from(xwingKeys.publicKey).toString('base64url'),
        // Browser melihat origin Vite (5273); tanpa ini middleware CORS
        // menolak header Origin yang diteruskan proxy (request tetap jalan
        // karena same-origin, tapi log-nya penuh peringatan palsu).
        CORS_ORIGIN: `http://localhost:${WEB_PORT}`,
        // Relay & gateway berbagi satu proses di stack ini. Token eksplisit
        // (≥32 karakter) membuat jalur tag klien deterministik: relay
        // menandatangani `x-nyx-ohttp-client-tag`, gateway memercayainya, dan
        // `nyx_ohttp_client_tag_total{status="tagged"}` bertambah. Tanpa token,
        // seluruh trafik OHTTP jatuh ke satu bucket limiter 127.0.0.1.
        OHTTP_INTERNAL_TOKEN: E2E_INTERNAL_TOKEN,
        // Stack ini tidak memasang PIR. Tanpa `PIR_ENABLED=0` eksplisit,
        // `server/.env` selfhost (yang menyalakannya) membuat klien memanggil
        // `/api/pir/params` → 404 dan pencarian selalu kosong — gejalanya
        // "OHTTP rusak", padahal hanya jalur PIR yang tidak ada di sini.
        PIR_ENABLED: '0',
        // Selfhost `.env` memasang relay OHTTP eksternal (nginx → :4100), jadi
        // route in-proses menjawab 404 `OHTTP_RELAY_EXTERNAL`. Stack uji ini
        // tidak punya relay kedua; paksa relay in-proses milik API sendiri.
        OHTTP_RELAY_EXTERNAL: '0',
        // Suite membuat >20 akun/jam dari satu IP; selfhost `.env` memasang
        // guard `on` (batas 20/jam). Stack uji ini terisolasi (port + kunci
        // acak), jadi guard dimatikan di sini alih-alih menyunting `.env`.
        ABUSE_REGISTRATION_GUARD: 'off',
        // Exporter dipakai spec untuk membuktikan jalur tag aktif. Port bukan
        // 9464: API dev pemilik port itu bisa hidup di mesin developer, dan
        // EADDRINUSE hanya mengotori log.
        METRICS_PORT: String(E2E_METRICS_PORT),
        ...e2eDatabaseEnv,
      },
    },
    {
      command: `pnpm --filter nyx-web exec vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 180 * 1000,
      env: {
        VITE_OHTTP_ENABLED: '1',
        VITE_OHTTP_TOKEN_MODE: 'off',
        // PIR tidak dipasang di stack ini; `VITE_PIR_ENABLED=1` dari `web/.env`
        // lokal akan membuat pencarian gagal sebelum OHTTP sempat dipakai.
        VITE_PIR_ENABLED: '0',
        // `api.ts` memakai VITE_API_URL bila ada (web/.env dev menunjuk 4000),
        // jadi arahkan ke origin Vite sendiri agar semua trafik lewat proxy ke
        // API 4100 — tanpa ini request langsung ke 4000 dan diblokir CORS.
        VITE_API_URL: `http://localhost:${WEB_PORT}`,
        NYX_E2E_API_PROXY_TARGET: `http://localhost:${API_PORT}`,
        // [E2E OHTTP] Mode token `off` menaruh relay DI DALAM proses API (hanya
        // di sana token sesi bisa dicetak), jadi route-nya `/api/ohttp/relay` —
        // bukan `/relay` seperti relay proses terpisah yang dilayani nginx.
        // Tanpa flag ini proxy Vite membuang prefix dan API menjawab
        // `404 Cannot POST /relay`; gejalanya tampak seperti "hasil pencarian
        // kosong", bukan seperti salah konfigurasi. Relay in-proses memakai
        // `OHTTP_RELAY_TARGET` default (`http://127.0.0.1:${PORT}/api/ohttp/gateway`),
        // yaitu dirinya sendiri — tidak ada proses relay kedua di stack ini.
        NYX_OHTTP_RELAY_PROXY_KEEP_PATH: '1',
      },
    },
  ],
});
