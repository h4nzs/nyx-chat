import { test, expect } from '@playwright/test';

/**
 * [docs/43 §43.10.2] Error boundary saat chunk gagal di browser.
 *
 * Unit test `errorBoundary.test.tsx` membuktikan boundary menangkap error
 * render, tetapi kasus yang paling sering terjadi di produksi berbeda: chunk
 * halaman gagal diunduh (deploy baru menghapus berkas lama, jaringan putus).
 * React.lazy melempar dari `import()`, dan tanpa boundary pengguna melihat
 * halaman putih. Tes ini memblokir modul halaman di level jaringan, jadi
 * kegagalan chunk-nya nyata — bukan error yang disuntikkan lewat hook tes.
 */
test('chunk halaman gagal diunduh → layar pemulihan, bukan halaman putih', async ({ page }) => {
  // Route `/register` memakai lazy `import('./pages/Register')`. Di dev server
  // modul itu diminta sebagai `/src/pages/Register.tsx` (boleh ber-query `?t=`).
  await page.route('**/src/pages/Register.tsx*', (route) => route.abort('failed'));

  await page.goto('/register');

  const heading = page.getByRole('heading', { name: /system malfunction|malfungsi sistem/i });
  await expect(heading).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: /reboot (system|sistem)/i })).toBeVisible();
  // Halaman tetap di route yang diminta; boundary menggantikan isi, bukan
  // melempar pengguna ke halaman lain.
  await expect(page).toHaveURL(/\/register$/);
  // Tidak ada assertion ke `pageerror`: React menangkap penolakan `import()`
  // dan meneruskannya ke boundary, jadi tidak ada error yang lolos ke window.
  // Layar pemulihan yang tampil (di atas) adalah buktinya.
});
