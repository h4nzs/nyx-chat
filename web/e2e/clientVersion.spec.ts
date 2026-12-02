import { test, expect } from '@playwright/test';

/**
 * [docs/43 §43.10.2] Gerbang versi klien (426) di browser.
 *
 * Unit test sudah membuktikan `reportClientVersionRejection` memetakan body 426
 * dan `ClientVersionRequiredPage` merender layar penuh. Yang belum pernah diuji
 * end-to-end adalah sambungannya: `api.ts` menerima 426 dari server nyata,
 * menyimpan statusnya, dan `App.tsx` menampilkan layar itu DI ATAS halaman yang
 * sudah ter-mount. Tanpa tes ini, jalur "server menolak build lama" bisa putus
 * di salah satu sambungan tanpa ada yang tahu sampai pengguna kehilangan pesan.
 *
 * Server tidak perlu benar-benar menolak: cukup balas request login dengan 426
 * kontrak yang sama (`CLIENT_TOO_OLD` / `CLIENT_VERSION_REQUIRED`), karena yang
 * diuji adalah sisi klien — server-side gate sudah punya tes sendiri.
 */
test.describe('Gerbang versi klien (426)', () => {
  // Load pertama di dev server harus meng-compile halaman Login; 30 dtk bawaan
  // tidak cukup di mesin lambat dan gagalnya terlihat sebagai "Loading...".
  test.setTimeout(120_000);

  test('CLIENT_TOO_OLD menampilkan layar penuh tanpa jalan keluar', async ({ page }) => {
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        status: 426,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'CLIENT_TOO_OLD', minimumVersion: '9.9.9' }),
      });
    });

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('version_gate_user', { timeout: 60_000 });
    await page.getByLabel('Password', { exact: true }).fill('not-a-real-password');
    await page.getByRole('button', { name: 'Login' }).click();

    // `<dialog>` native dengan showModal() memiliki role `dialog`, bukan
    // `alertdialog` — komponennya sengaja tidak menulis role manual (a11y native).
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole('heading')).toContainText(/update nyx to continue/i);
    // Versi minimum dari body server harus terlihat, bukan versi build klien.
    await expect(dialog.getByText('9.9.9', { exact: true })).toBeVisible();
    // `too-old` gagal di SEMUA request: tidak boleh ada tombol "lanjut tanpa
    // mengirim" yang menyiratkan aplikasi masih bisa dipakai.
    await expect(dialog.getByRole('button', { name: /continue without sending/i })).toHaveCount(0);
  });

  test('CLIENT_VERSION_REQUIRED bisa ditutup untuk lanjut membaca', async ({ page }) => {
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        status: 426,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'CLIENT_VERSION_REQUIRED', minimumVersion: '9.9.9' }),
      });
    });

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('version_gate_user', { timeout: 60_000 });
    await page.getByLabel('Password', { exact: true }).fill('not-a-real-password');
    await page.getByRole('button', { name: 'Login' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole('heading')).toContainText(/can't verify this build/i);

    await dialog.getByRole('button', { name: /continue without sending/i }).click();
    await expect(dialog).toBeHidden();
    // Layar ditutup, bukan aplikasi yang di-reload: form login masih di tempat.
    await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
  });
});
