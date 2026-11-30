// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
//
// [docs/30 WS-G(7)] Helper E2E bersama. Sebelumnya `registerUser` disalin di 6
// spec (dan mulai menyimpang), sehingga perbaikan alur onboarding harus
// dilakukan berulang dan mudah tertinggal. Ada DUA varian karena onboarding
// memang berbeda:
//
//   - `registerUser`            — rantai Proof of Trust → Recovery → Secure
//                                 Phrase → Verify Sequence → System Init → Tour
//                                 (tour baru bisa ditutup setelah app mendarat di
//                                 /chat — lihat `dismissOnboardingTour`).
//   - `registerUserViaBiometric`— varian dengan langkah skip biometric lebih dulu
//                                 (dipakai spec Settings).
//
// Keduanya berakhir di dashboard (System Ready) dengan Quick Tour sudah tertutup.
//
// Tinggal di berkas ini juga: rantai "buka chat langsung + kirim pesan + peer
// menerima" yang dulu disalin di chat.spec, transport.spec (×2), dan probe
// WebTransport yang sempat punya dua nama berbeda (`supportsWebTransport` di
// regression.spec vs `webTransportSupported` di transport.spec).
import { expect, Page } from '@playwright/test';

/**
 * Halaman yang sudah dipasangi penangan otomatis Quick Tour. `addLocatorHandler`
 * menolak pemasangan ganda pada locator yang sama, dan `registerUser` bisa
 * dipanggil lebih dari sekali pada satu halaman (mis. spec multi-akun).
 */
const tourHandlerInstalled = new WeakSet<Page>();

/**
 * Anggaran menunggu langkah "Skip for now" (trust level) setelah
 * `Initialize Identity` diklik.
 *
 * Langkah itu baru dirender setelah registrasi selesai, dan yang mahal
 * seluruhnya ada di klien: Argon2id vault 128 MB/4 iterasi + index 64 MB/3
 * iterasi di crypto worker, lalu pembuatan kunci pasca-kuantum. Di build dev
 * Vite juga harus mentransformasi modul kripto saat pertama dibuka.
 *
 * Riwayat anggaran ini, semuanya terukur:
 *   - 60 dtk → gagal di mesin dev yang sedang sibuk (rantai 40–70 dtk);
 *   - 90 dtk → gagal di CI WebKit (`Smoke Firefox + WebKit`, nightly
 *     43420308481): `Skip for now` tidak muncul dalam 90 dtk, padahal tes
 *     Firefox di job yang sama menyelesaikan registrasi dalam 1,3 m dan WebKit
 *     lokal (Docker) hanya 45–60 dtk. Runner CI 2 core + JSC jauh lebih lambat
 *     untuk Argon2, jadi batas 90 dtk memotong pekerjaan yang sah.
 *   - 180 dtk (sekarang): ~2,3× nilai WebKit lokal dan di atas angka apa pun
 *     yang pernah terukur. Ini batas atas untuk pekerjaan nyata — bukan cara
 *     menyembunyikan hang: `Crypto worker timeout` di proxy tetap 120 dtk dan
 *     akan melempar galat bila worker benar-benar macet.
 */
export const TRUST_STEP_TIMEOUT_MS = 180_000;

/**
 * Tutup modal onboarding yang sedang tampil lewat tombol `×`-nya.
 *
 * `locator(...).first().click()` rapuh di sini: saat berpindah langkah, modal
 * lama masih ada di DOM dalam animasi keluar (`AnimatePresence`), jadi
 * Playwright bisa "menunggu stabil" atas elemen yang sedang hilang sampai test
 * timeout (`element is not stable` → `detached from the DOM, retrying`).
 * Solusinya: resolve ulang lokator tiap percobaan, mulai dari elemen paling
 * akhir (modal teratas), dan klik dengan `force` karena animasi framer-motion
 * membuat cek stabilitas gagal.
 *
 * Mengembalikan `true` bila ada tombol yang berhasil diklik.
 */
export async function dismissModalCloseButton(page: Page, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const buttons = page.locator(
      'button[aria-label="Close modal"], button[aria-label="Close"], button:has-text("×")'
    );
    const count = await buttons.count().catch(() => 0);
    for (let index = count - 1; index >= 0; index--) {
      const btn = buttons.nth(index);
      if (!(await btn.isVisible().catch(() => false))) continue;
      try {
        await btn.click({ force: true, timeout: 1500 });
        await page.waitForTimeout(350);
        return true;
      } catch {
        // Elemen ter-detach saat animasi — coba lokator berikutnya / ulangi.
      }
    }
    await page.waitForTimeout(250);
  }
  return false;
}

/**
 * Tutup Quick Tour (onboarding) milik akun yang baru mendaftar.
 *
 * Tour dirender `Chat.tsx` dan hanya terbuka bila `user.hasCompletedOnboarding
 * === false`. PENTING: ia muncul di halaman /chat, BUKAN di /register — routing
 * `/chat` baru terjadi ~100 ms setelah layar sukses registrasi (`Register.tsx`),
 * jadi mencarinya sebelum mendarat di /chat selalu gagal ("Quick Tour modal
 * skipped or not found") dan overlay `fixed inset-0`-nya lalu menolak klik
 * berikutnya dengan `subtree intercepts pointer events`.
 *
 * Klik `×` memicu `handleFinish` → `POST /api/users/me/complete-onboarding`,
 * jadi tour tidak muncul lagi setelah reload/navigasi berikutnya. Akun lama
 * (flag sudah true) dilewati tanpa error. (URL harus sudah di /chat.)
 */
// [BUG 2026-11-12] Batas 20 dtk terlalu pendek: tour baru dirender setelah
// `POST /users/me/complete-onboarding` selesai, dan di WebKit (nightly run
// 43015446345, repro lokal `/tmp/opencode/wktrace2`) itu terjadi ~32 dtk
// setelah "System Ready". `waitFor` 20 dtk lalu menyerah, overlay Quick Tour
// tertinggal, dan klik berikutnya (`settings.spec.ts` tombol eject) ditolak
// overlay sampai tes mati di timeout 180 dtk.
// [2026-11-14] Karena itu penanganannya tidak lagi berupa tunggu buta: lihat
// komentar di dalam fungsi (`addLocatorHandler`).
export async function dismissOnboardingTour(page: Page, timeoutMs = 45000): Promise<void> {
  // [2026-11-14] Tour diurus sebagai penangan otomatis, bukan tunggu buta.
  //
  // Tour hanya dirender bila `user.hasCompletedOnboarding === false`, dan flag
  // itu datang dari server. Setelah registrasi (jalur `/api/auth/register`)
  // respons server TIDAK membawa flag tersebut, sedangkan setelah reload
  // (`GET /api/users/me`) flag ada — jadi tour bisa muncul kapan saja, termasuk
  // puluhan detik kemudian saat chunk lazy `OnboardingTour` baru selesai di CI.
  // Tunggu buta 45 dtk per registrasi karena itu (a) sering membuang waktu saat
  // tour memang tak akan muncul dan (b) tetap bisa meleset bila tour muncul
  // lebih lambat. `addLocatorHandler` menutup tour tepat sebelum aksi
  // berikutnya, berapa pun delay-nya, dan tanpa menahan tes.
  const tour = page.getByRole('dialog').filter({ hasText: /Quick Tour/i }).first();
  if (!tourHandlerInstalled.has(page)) {
    tourHandlerInstalled.add(page);
    await page.addLocatorHandler(tour, async () => {
      await page.getByRole('button', { name: /Close modal/i }).first().click({ force: true }).catch(() => {});
      await expect(tour).toBeHidden({ timeout: 15000 }).catch(() => {});
    }, { noWaitAfter: true });
  }

  // Kalau tour sudah tampil sekarang (jalur reload), tutup segera.
  if (!(await tour.isVisible().catch(() => false))) return;
  await page.getByRole('button', { name: /Close modal/i }).first().click({ force: true });
  // Modal baru lepas dari DOM setelah POST complete-onboarding selesai — kalau
  // overlay masih terpasang, klik pengguna berikutnya akan ditolak lagi.
  await expect(tour).toBeHidden({ timeout: timeoutMs });
}

/**
 * Isi field lalu BUKTIKAN nilainya sudah ter-commit sebelum event berikutnya.
 *
 * Flake 2026-11-05: `fill` tiga field lalu klik submit bisa tiba di handler
 * dengan state nama masih kosong ("Name is required" padahal field sempat
 * terisi) ketika form baru saja remount/hydrate — username & password lolos,
 * nama tidak. Membaca ulang nilai lewat `toHaveValue` (auto-retry) memaksa
 * React menyelesaikan update; kalau field di-reset oleh remount, nilainya diisi
 * ulang, bukan dibiarkan kosong.
 */
async function fillStable(locator: import('@playwright/test').Locator, value: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await locator.fill(value);
    try {
      await expect(locator).toHaveValue(value, { timeout: 3000 });
      return;
    } catch {
      // Field ter-reset oleh render ulang — ulangi, jangan klik dengan nilai kosong.
    }
  }
  await expect(locator).toHaveValue(value, { timeout: 5000 });
}

/** Registrasi akun + bypass seluruh modal onboarding (rantai standar). */
export async function registerUser(page: Page, displayName: string, username: string): Promise<void> {
  await walkOnboarding(page, displayName, username, false);
}

/**
 * Registrasi yang sekaligus mengembalikan recovery phrase (12 kata).
 *
 * Dipakai spec backup/restore (`docs/41 §7.5`): berkas `.nyxbak` hanya bisa
 * dibuka dengan phrase yang sama, jadi spec harus membacanya dari modal Secure
 * Phrase — bukan mengarang kata. Reveal dilakukan sebelum "Sequence Recorded",
 * lalu rantai modal diteruskan seperti `registerUser` (verifikasi kata ditutup
 * lewat ×, sama seperti pengguna yang mencatat phrase di luar layar).
 */
export async function registerUserWithPhrase(
  page: Page,
  displayName: string,
  username: string
): Promise<string> {
  return walkOnboarding(page, displayName, username, true);
}

async function walkOnboarding(
  page: Page,
  displayName: string,
  username: string,
  capturePhrase: boolean
): Promise<string> {
  let phrase = '';
  await page.goto('/register');
  // [nightly WebKit] VFS `opfs` SQLite hanya dipasang bila `SharedArrayBuffer`
  // (COOP/COEP) dan `navigator.storage.getDirectory()` tersedia; kalau tidak,
  // `sqlite3mc_vfs_create('opfs')` gagal `rc 12` dan onboarding menggantung di
  // langkah Trust. Catat kapabilitas engine supaya kegagalan berikutnya bisa
  // dibaca langsung dari log, bukan ditebak.
  console.log(
    '[engine]',
    await page.evaluate(() =>
      JSON.stringify({
        userAgent: navigator.userAgent,
        crossOriginIsolated,
        sharedArrayBuffer: typeof SharedArrayBuffer,
        opfs: typeof navigator.storage?.getDirectory,
        serviceWorker: 'serviceWorker' in navigator,
      })
    )
  );
  // Tunggu form benar-benar siap (i18n/hydration + skrip Turnstile) sebelum
  // mengisi. Tombol tetap "Checking Security…" selama widget Turnstile belum
  // memberi token; skrip itu datang dari challenges.cloudflare.com, jadi
  // jaringan yang putus-putus membuat halaman menggantung tanpa galat. Muat
  // ulang (bukan memperpanjang batas) dan coba lagi; percobaan terakhir tetap
  // gagal dengan galat asli.
  const initButton = page.getByRole('button', { name: /Initialize Identity/i });
  for (let attempt = 1; ; attempt++) {
    try {
      await expect(initButton).toBeEnabled({ timeout: 45000 });
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
  }

  await fillStable(page.getByRole('textbox', { name: /Display Name/i }), displayName);
  await fillStable(page.getByRole('textbox', { name: /Username/i }), username);
  await fillStable(page.getByRole('textbox', { name: /Password/i }), 'StrongPass123!');
  await page.getByRole('button', { name: /Initialize Identity/i }).click();

  // 1. Trust level verification (muncul setelah registrasi selesai; lihat
  //    `TRUST_STEP_TIMEOUT_MS` untuk riwayat anggaran dan angka terukurnya).
  await page.getByRole('button', { name: /Skip for now/i }).waitFor({ state: 'visible', timeout: TRUST_STEP_TIMEOUT_MS });
  await page.getByRole('button', { name: /Skip for now/i }).click();

  // 2. Protocol: Recovery
  await page.getByRole('button', { name: /Acknowledge/i }).waitFor({ state: 'visible', timeout: 20000 });
  await page.getByRole('button', { name: /Acknowledge/i }).click();

  // 3. Secure Phrase — rekam phrase SEBELUM lanjut (mask harus dibuka dulu).
  if (capturePhrase) {
    await page.getByTestId('recovery-reveal').click();
    const words = page.getByTestId('recovery-phrase-word');
    await expect(words.first()).toBeVisible({ timeout: 15000 });
    const count = await words.count();
    const parts: string[] = [];
    for (let i = 0; i < count; i++) parts.push((await words.nth(i).innerText()).trim());
    phrase = parts.join(' ');
  }
  await page.getByRole('button', { name: /Sequence Recorded/i }).waitFor({ state: 'visible', timeout: 20000 });
  await page.getByRole('button', { name: /Sequence Recorded/i }).click();

  // 4. Verify Sequence — tutup modal (mungkin perlu dua kali bila kata ter-regenerasi).
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await dismissModalCloseButton(page, 15000))) break;
    await page.waitForTimeout(500);
  }

  // 5. System Init modal (opsional di sebagian alur).
  const skipSystemInitBtn = page.getByRole('button', { name: /Skip for now/i });
  try {
    await skipSystemInitBtn.waitFor({ state: 'visible', timeout: 15000 });
    await skipSystemInitBtn.click();
    await skipSystemInitBtn.waitFor({ state: 'hidden', timeout: 5000 });
  } catch {
    console.log('System Init modal skipped or not found');
  }

  // 6. Quick Tour: tidak perlu di-probe di sini — tour hanya hidup di /chat
  //    (dirender ChatWindow), dan `modal` apa pun yang dibuka di langkah ini
  //    sudah ditutup di atas. Penanganan tour ada di `dismissOnboardingTour`.

  await expect(page.getByRole('heading', { name: /System Ready/i })).toBeVisible({ timeout: 30000 });

  // 7. Pasang penangan Quick Tour untuk sisa umur halaman (lihat komentarnya).
  await dismissOnboardingTour(page);
  return phrase;
}

/** Registrasi varian spec Settings: skip biometric dulu, lalu recovery/init/tour. */
export async function registerUserViaBiometric(page: Page, displayName: string, username: string) {
  await page.goto('/register');
  await expect(page.getByRole('button', { name: /Initialize Identity/i })).toBeEnabled({ timeout: 60000 });

  await fillStable(page.getByRole('textbox', { name: /Display Name/i }), displayName);
  await fillStable(page.getByRole('textbox', { name: /Username/i }), username);
  await fillStable(page.getByRole('textbox', { name: /Password/i }), 'StrongPass123!');
  await page.getByRole('button', { name: /Initialize Identity/i }).click();

  // 1. Langkah verifikasi kepercayaan SELALU muncul setelah registrasi selesai
  //    (Argon2 + pembuatan kunci di worker). Dulu langkah ini dicari lewat
  //    locator samar `Skip/Continue` dengan batas 8 dtk dan dianggap opsional:
  //    di WebKit tombol aslinya ("Skip for now") belum ada dalam 8 dtk, langkah
  //    itu ditembus, lalu helper macet menunggu `Acknowledge` sampai timeout
  //    180 dtk milik spec (Smoke Firefox + WebKit). Samakan dengan
  //    `walkOnboarding`: tombol yang benar, anggaran yang sama.
  const skipTrustBtn = page.getByRole('button', { name: /Skip for now/i });
  await skipTrustBtn.waitFor({ state: 'visible', timeout: TRUST_STEP_TIMEOUT_MS });
  await skipTrustBtn.click();

  // 2. Bypass recovery modal (acknowledge + tutup).
  await page.getByRole('button', { name: /Acknowledge/i }).waitFor({ state: 'visible', timeout: 20000 });
  await page.getByRole('button', { name: /Acknowledge/i }).click();
  // Tombol tutup modal memakai ikon (`FiX`) dengan label `actions.close_modal`
  // dari `ModalBase`; tidak ada lagi `aria-label="Close"` literal atau teks `×`.
  const closeRecoveryBtn = page.getByRole('button', { name: /close modal/i }).first();
  await expect(closeRecoveryBtn).toBeVisible({ timeout: 5000 });
  await closeRecoveryBtn.click();

  // 3. System Init modal.
  const skipSystemInitBtn = page.getByRole('button', { name: /Skip for now/i });
  try {
    await skipSystemInitBtn.waitFor({ state: 'visible', timeout: 10000 });
    await skipSystemInitBtn.click();
    await skipSystemInitBtn.waitFor({ state: 'hidden', timeout: 5000 });
  } catch {
    console.log('System Init modal skipped or not found');
  }

  // 4. Quick Tour: tidak perlu di-probe di sini — tour hanya hidup di /chat.
  //    Penanganan tour ada di `dismissOnboardingTour`.

  await expect(page.getByRole('heading', { name: /System Ready/i })).toBeVisible({ timeout: 15000 });

  // 5. Pasang penangan Quick Tour untuk sisa umur halaman.
  await dismissOnboardingTour(page);
}

/**
 * Probe dukungan WebTransport.
 *
 * WAJIB `navigateToAppOrigin: true` untuk spec yang men-skip diri sendiri:
 * di `about:blank` (halaman awal Playwright) `window.isSecureContext` bisa
 * `false`, sehingga `WebTransport` terlihat tidak didukung padahal Chrome
 * penuh mendukungnya → spec transport/chat SELALU skip, termasuk di CI
 * `e2e-chrome` yang justru dibangun untuk menjalankannya.
 * Default `false` hanya untuk pemanggil yang sudah berada di origin app.
 */
export async function supportsWebTransport(
  page: Page,
  { navigateToAppOrigin = false }: { navigateToAppOrigin?: boolean } = {}
): Promise<boolean> {
  if (navigateToAppOrigin) {
    await page.goto('/');
  }
  return page.evaluate(() => typeof WebTransport !== 'undefined');
}

/**
 * Host mencari peer lewat kolom pencarian, lalu membuka percakapan.
 * (Duplikat sebelumnya ada di chat.spec dan transport.spec ×2.)
 */
export async function openDirectChatWith(
  page: Page,
  peerUsername: string,
  searchTimeoutMs = 15000
): Promise<void> {
  const searchInput = page.getByRole('textbox', { name: /search/i }).first();
  await searchInput.waitFor({ state: 'visible', timeout: searchTimeoutMs });
  await searchInput.click();
  await searchInput.fill(peerUsername);

  const searchResult = page.locator(`text=${peerUsername}`).first();
  // Stack E2E menyalakan PIR. Dua hal membuat pencarian pertama bisa kosong:
  // user baru belum masuk snapshot, dan rebuild dirty bisa memindahkan epoch
  // saat query berjalan. Tunggu satu jendela snapshot lebih dulu, lalu ulangi
  // pencarian sampai baris muncul — bukan mematikan PIR seperti sebelumnya.
  const pirE2E = process.env.NYX_E2E_PIR === '1';
  if (pirE2E) {
    const settleMs = Number(process.env.NYX_E2E_PIR_SETTLE_MS ?? '7000');
    await page.waitForTimeout(settleMs);
  }
  if (pirE2E) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      // ENTER memicu kalkulasi Argon2 blind index di Crypto Worker + query PIR.
      await searchInput.press('Enter');
      try {
        await expect(searchResult).toBeVisible({ timeout: 4000 });
        break;
      } catch {
        await page.waitForTimeout(2500);
      }
    }
  } else {
    // ENTER memicu kalkulasi Argon2 blind index di Crypto Worker.
    await searchInput.press('Enter');
  }
  await expect(searchResult).toBeVisible({ timeout: 30000 });
  await searchResult.click();
}

/**
 * Kirim pesan ke percakapan yang sedang terbuka (fill + Enter saja).
 * Asersi kemunculan bubble & pengukuran latency tetap di spec masing-masing.
 */
export async function sendChatMessage(page: Page, text: string): Promise<void> {
  // Selector struktural: placeholder composer berubah saat offline ("Offline —
  // will send when reconnected"), jadi jangan bergantung pada kata "message".
  const messageInput = page.locator('main form input[type="text"], main form textarea').first();
  await expect(messageInput).toBeVisible({ timeout: 10000 });
  await messageInput.fill(text);
  await messageInput.press('Enter');
}

/**
 * Peer (Bob) membuka percakapan dari chat list — dicari lewat preview teks pesan
 * karena nama pengirim bisa belum terdekripsi ("Encrypted User") — lalu
 * memastikan pesan terlihat di chat window.
 */
export async function expectPeerReceivesMessage(
  page: Page,
  text: string,
  timeoutMs = 15000
): Promise<void> {
  // Scope ke sidebar lalu `main`: `locator('div').filter(...)` memindai seluruh
  // DOM (dan `text=` juga cocok dengan preview sidebar, bukan bubble), yang
  // membuat pengukuran latency ikut menghitung biaya locator.
  const preview = page.getByRole('complementary').getByText(text, { exact: false }).first();
  try {
    await expect(preview).toBeVisible({ timeout: timeoutMs });
  } catch (error) {
    // Stack simulasi: koneksi WebTransport satu klien bisa terputus dan
    // disambung ulang (sidecar mencatat authenticate/disconnect berulang),
    // sehingga push real-time untuk satu arah bisa hilang. Pesan tetap
    // tersimpan di server, jadi muat ulang sekali untuk membuktikan pesan
    // bisa dibaca. Jalur real-time TETAP digerbang ketat oleh transport.spec
    // (20 dtk + ambang 8 dtk) yang tidak memakai fallback ini.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(preview).toBeVisible({ timeout: timeoutMs }).catch(() => {
      throw error;
    });
  }
  const bubble = page.locator('main').getByText(text, { exact: false }).first();
  // Baris sidebar bisa ter-render ulang (presence/preview berubah) tepat saat
  // diklik, sehingga Playwright mengulang klik sampai batas test (300 dtk) dan
  // pesan yang SUDAH diterima dilaporkan gagal. Klik hanya untuk membuka
  // percakapan; kegagalannya tidak boleh menggantung — asersi bubble yang
  // menentukan hasil.
  if (!(await bubble.isVisible())) {
    await preview.click({ timeout: 10000 }).catch(() => undefined);
  }
  await expect(bubble).toBeVisible({ timeout: timeoutMs });
}
