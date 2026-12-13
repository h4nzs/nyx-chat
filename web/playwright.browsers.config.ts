import { defineConfig, devices } from '@playwright/test';

// [nightly COEP WebKit] Smoke engine non-Chromium memakai build produksi, bukan
// dev server. Di dev, Worker ESM Vite mengimpor `env.mjs`/`@nyx/shared` dan
// WebKit 26.6 menolak import itu di bawah COEP (WebKit bug 261734: CORP pada
// import di dalam Worker). Build produksi membundel worker menjadi satu file,
// jadi tidak ada import runtime yang harus lolos COEP — dan yang diuji adalah
// artefak yang benar-benar dikirim, bukan perilaku khusus dev server.
const WEB_PORT = 5173;

const serverEnv: Record<string, string> = {
  PIR_ENABLED: '0',
  // Rate limiters skip only on this explicit flag (see `middleware/rateLimiter.ts`).
  SKIP_RATE_LIMIT: '1',
  ...(process.env.NYX_E2E_DATABASE_URL
    ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
    : {}),
};

export default defineConfig({
  testDir: './e2e',
  // `transportFallback` sengaja ada di sini: WebKit/Firefox tidak punya
  // `WebTransport`, jadi engine inilah yang benar-benar menjalankan jalur
  // fallback WT → WSS (docs/43 §43.12.2). `transport.spec` (WT nyata) tetap
  // milik `e2e-chrome` yang menyalakan sidecar.
  testMatch: /(auth|settings|transportFallback)\.spec\.ts/,
  workers: 1,
  // [2026-12-02] Crash renderer, bukan assertion: `E2E extras` run
  // 46849747726 gagal di `auth.spec.ts:180` dengan `page.goto: Page crashed`
  // dan log Firefox menunjukkan `process … exited on signal 11` (SIGSEGV di
  // proses konten), sementara 4 tes lain di job yang sama lulus. Playwright
  // menyarankan retry untuk kelas kegagalan ini; retry TIDAK sama dengan skip —
  // gate `verify-required-tests` tetap menilai hasil akhirnya.
  retries: 1,
  globalSetup: './e2e/global.setup.ts',
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: 'http://localhost:4000/health',
      reuseExistingServer: !process.env.CI,
      timeout: 120 * 1000,
      env: serverEnv,
    },
    {
      command:
        `pnpm --filter nyx-web exec vite build && ` +
        `pnpm --filter nyx-web exec vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 300 * 1000,
      env: {
        // Vite menurunkan `import.meta.env.PROD` dari `NODE_ENV`, jadi job
        // nightly yang men-set `NODE_ENV=test` membuat `vite build` menghasilkan
        // bundle NON-produksi (PROD=false) — smoke "build produksi" jadi tidak
        // menguji artefak produksi sama sekali. Paksa production di sini; env
        // job tetap `test` untuk API (`pnpm --filter nyx-server dev`).
        NODE_ENV: 'production',
        // Build produksi menolak boot tanpa secret (lihat `main.tsx`). Nilai
        // tetap khusus E2E, sama seperti `SIM_APP_SECRET` di stack simulasi.
        VITE_APP_SECRET: 'nyx-e2e-app-secret-not-for-prod',
        VITE_API_URL: '/api',
        VITE_PIR_ENABLED: '0',
        VITE_OHTTP_ENABLED: '0',
        // Endpoint WT yang sengaja mati. Smoke ini membuktikan **fallback**, jadi
        // klien harus mencoba WT dan gagal — bukan melewatinya karena URL kosong
        // (`transportClient.connect()` punya dua jalur berbeda untuk itu, dan
        // hanya jalur gagal yang menjalankan `drainWtQueueToWss()`).
        // `transportFallback.spec.ts` yang mengasersi hasilnya.
        VITE_TRANSPORT_URL: 'https://127.0.0.1:33333',
      },
    },
  ],
});
