import { test, expect, webkit, devices } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerUser } from './helpers/registration';

/**
 * [nightly WebKit] OPFS hanya hidup di profil persisten.
 *
 * Playwright Test membuat context dengan profil in-memory. Di WebKit Linux itu
 * membuat `FileSystemFileHandle.createSyncAccessHandle()` melempar
 * `UnknownError: The operation failed for an unknown transient reason`,
 * sehingga `sqlite3mc_vfs_create('opfs')` gagal `rc 12` dan onboarding
 * menggantung di langkah Trust. Probe 2026-11-29 (image Playwright 1.63):
 * engine WebKit yang sama berhasil menulis OPFS begitu diluncurkan lewat
 * `launchPersistentContext` — jadi ini batas profil, bukan bug aplikasi.
 *
 * Spec ini karena itu tidak memakai fixture `page`; ia membuka profil sementara
 * sendiri dan menguji jalur yang sama dengan smoke engine: registrasi penuh,
 * lalu reload untuk membuktikan sesi/DB OPFS bertahan.
 */
test('WebKit persisten: registrasi, OPFS, dan sesi bertahan setelah reload', async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== 'webkit', 'hanya untuk project webkit');
  test.setTimeout(600_000);

  const profile = mkdtempSync(path.join(tmpdir(), 'nyx-webkit-'));
  const { defaultBrowserType: _defaultBrowserType, ...safari } = devices['Desktop Safari'];
  const context = await webkit.launchPersistentContext(profile, {
    ...safari,
    headless: true,
    baseURL: baseURL ?? undefined,
  });

  try {
    const page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') console.log('[webkit console]', m.text().slice(0, 300));
    });
    page.on('pageerror', (e) => console.log('[webkit pageerror]', String(e).slice(0, 300)));
    await registerUser(page, 'WebKit Persist', `wk${Date.now().toString(36)}`);

    // Bukti OPFS benar-benar terpakai: direktori aplikasi ada di storage.
    const opfsEntries = await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const [name] of (root as unknown as AsyncIterable<[string, unknown]>)) {
        names.push(name);
      }
      return names;
    });
    expect(opfsEntries.length).toBeGreaterThan(0);

    // Reload tidak boleh kembali ke form registrasi; sesi dibaca dari DB OPFS.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('textbox', { name: /search/i }).first()).toBeVisible({
      timeout: 120_000,
    });
    await expect(page.getByRole('button', { name: /Initialize Identity/i })).toHaveCount(0);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
