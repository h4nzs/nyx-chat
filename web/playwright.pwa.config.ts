import { defineConfig, devices } from '@playwright/test';

// [docs/43 §43.10.2] PWA hanya ada di build produksi (`import.meta.env.PROD`),
// jadi spec ini memakai `vite build` + `vite preview`, bukan dev server.
const WEB_PORT = 5276;

export default defineConfig({
  testDir: './e2e',
  testMatch: /pwa\.spec\.ts/,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      // `vite build` langsung, bukan `pnpm build`: postbuild memanggil layanan
      // IndexNow dan tidak ada hubungannya dengan perilaku service worker.
      command: `pnpm --filter nyx-web exec vite build && pnpm --filter nyx-web exec vite preview --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 300 * 1000,
      env: {
        // Build ini benar-benar produksi (`import.meta.env.PROD`), dan
        // `main.tsx` menolak boot tanpa `VITE_APP_SECRET` di mode itu. Nilai
        // tetap khusus E2E — sama seperti `SIM_APP_SECRET` di stack simulasi;
        // secret produksi hanya ada di secrets CI saat deploy.
        NODE_ENV: 'production',
        VITE_APP_SECRET: 'nyx-e2e-app-secret-not-for-prod',
        VITE_API_URL: '/api',
        VITE_PIR_ENABLED: '0',
        VITE_OHTTP_ENABLED: '0',
      },
    },
  ],
});
