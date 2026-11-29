import { readFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

import baseConfig from './playwright.config';

/**
 * [docs/43 §43.10.3] Suite inti untuk PR: hanya spec yang tidak punya alasan
 * skip sah dan tidak butuh infra opsional (R2/TURN/OHTTP/PIR/WebTransport).
 *
 * Daftarnya satu sumber di `e2e/core-specs.json`; gate
 * `verify-required-tests.mjs --core` membaca berkas yang sama, jadi spec baru
 * yang masuk suite inti wajib punya seluruh tesnya di `mustPass`.
 *
 * Suite lengkap tetap `pnpm --filter nyx-web run test:e2e:full`. Di CI suite ini
 * dijalankan `--shard=1/2` dan `--shard=2/2` pada job terpisah (DB per shard),
 * lalu report blob-nya digabung sebelum gate dijalankan.
 */
const core = JSON.parse(readFileSync(new URL('./e2e/core-specs.json', import.meta.url), 'utf8')) as {
  specs: string[];
};

export default defineConfig({
  ...baseConfig,
  testMatch: core.specs.map((spec) => `e2e/${spec}`),
  // Spec di luar daftar inti (punya config/stack sendiri) tidak boleh bocor
  // masuk lewat testIgnore bawaan.
  testIgnore: [],
  reporter: [
    ['list'],
    // Blob adalah format yang bisa digabung `playwright merge-reports`; tiap
    // shard menulis blob-nya sendiri lalu job gate menggabungkannya.
    ['blob', { outputDir: process.env.NYX_E2E_BLOB_DIR ?? 'blob-report' }],
    ['json', { outputFile: process.env.NYX_E2E_JSON_REPORT ?? 'playwright-report/core-results.json' }],
  ],
});
