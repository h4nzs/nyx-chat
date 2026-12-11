// [nightly WebKit / OPFS] Playwright Test selalu membuat konteks in-memory, dan
// WebKit menolak `createSyncAccessHandle` di profil in-memory
// (`UnknownError: The operation failed for an unknown transient reason`).
// Akibatnya VFS `opfs` tidak pernah terdaftar (`sqlite3mc_vfs_create('opfs')`
// rc 12), aplikasi tidak bisa menyimpan apa pun, dan smoke WebKit mati di
// onboarding. Dengan profil di disk (`launchPersistentContext`) OPFS berfungsi
// — dibuktikan probe 2026-11-28 di image Playwright resmi: page dan worker
// sama-sama `opfs: ok`, sedangkan konteks in-memory gagal di keduanya.
//
// Karena itu, saat `NYX_PERSISTENT_CONTEXT=1` (hanya step WebKit di nightly),
// spec memakai fixture `context` yang membuka profil persisten. Chromium dan
// Firefox tetap memakai fixture bawaan Playwright (env tidak diset).
import { test as base, expect, webkit, type BrowserContext } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const persistent = process.env.NYX_PERSISTENT_CONTEXT === '1';

const persistentTest = base.extend<{ context: BrowserContext }>({
  context: async (_fixtures, use, testInfo) => {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'nyx-webkit-profile-'));
    const context = await webkit.launchPersistentContext(userDataDir, {
      headless: true,
      baseURL: testInfo.project.use.baseURL,
      ignoreHTTPSErrors: testInfo.project.use.ignoreHTTPSErrors,
      viewport: testInfo.project.use.viewport,
    });
    // Trace TIDAK dimulai di sini: Playwright Test sudah memulainya sendiri
    // untuk opsi `trace: 'retain-on-failure'` (job nightly gagal dengan
    // `tracing.start: Tracing has been already started`). Screenshot kegagalan
    // juga tetap diurus runner.
    try {
      await use(context);
    } finally {
      await context.close().catch(() => {});
      rmSync(userDataDir, { recursive: true, force: true });
    }
  },
});

export const test = persistent ? (persistentTest as unknown as typeof base) : base;
export { expect };
