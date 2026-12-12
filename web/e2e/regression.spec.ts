import { test, expect, Page, BrowserContext } from '@playwright/test';
import path from 'node:path';
import { registerUser, supportsWebTransport, dismissOnboardingTour } from './helpers/registration';

const GUEST_PLACEHOLDER = 'Type an ephemeral message...';

// Burner photo/file upload needs a presigned URL from object storage.
// CI has no R2 credentials, so probe first and skip with a written reason
// instead of letting the test fail on 503 STORAGE_NOT_CONFIGURED.
async function burnerStorageConfigured(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    // @ts-ignore — absolute Vite dev-server path (runtime-only)
    const mod = (await import('/src/lib/api.ts')) as {
      api: <T>(path: string, options?: RequestInit) => Promise<T>;
    };
    try {
      await mod.api('/api/uploads/burner-presigned', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: 'probe.png',
          fileType: 'application/octet-stream',
          // [uploadLimits] A burner presign MUST carry a size: the server pins
          // `content-length` in the signature, so a probe without `fileSize`
          // answers `FILE_SIZE_REQUIRED` — not `STORAGE_NOT_CONFIGURED`, and a
          // justified skip would turn into a failure.
          fileSize: 1024,
          folder: 'attachments',
          // The endpoint requires a live burner room; a well-formed but
          // unknown id is enough to learn whether storage itself is set up.
          roomId: 'burner_probe0000000000000000',
        }),
      });
      return true;
    } catch (error) {
      const code = (error as { message?: string }).message;
      const details = (error as { details?: { error?: string } }).details;
      const reason = code ?? details?.error;
      if (reason === 'STORAGE_NOT_CONFIGURED') return false;
      // Reachability of the room check means storage is configured.
      if (reason === 'BURNER_ROOM_NOT_FOUND' || reason === 'BURNER_ROOM_REQUIRED') return true;
      throw error;
    }
  });
}

// Helper: bikin link burner dari sidebar host, buka di konteks guest, kirim teks awal
async function openBurnerAsGuest(
  page: Page,
  context: BrowserContext
): Promise<{ guestPage: Page; roomId: string }> {
  // 1. Klik tombol burner di sidebar
  const burnerBtn = page.locator('button[title="Create burner conversation link"]').first();
  await expect(burnerBtn).toBeVisible({ timeout: 15000 });
  await burnerBtn.click();

  // 2. Ambil link dari modal
  const linkEl = page.locator('div', { hasText: /\/drop\/#/ }).first();
  await expect(linkEl).toBeVisible({ timeout: 10000 });
  const modalText = await linkEl.innerText();
  const hrefMatch = modalText.match(/https?:\/\/[^\s]+\/drop\/#(\S+)/);
  expect(hrefMatch).not.toBeNull();
  const link = hrefMatch![0]!;
  const roomId = hrefMatch![1]!.split(':')[0]!;
  expect(roomId.startsWith('burner_')).toBe(true);

  // 3. Klik COPY SECURE LINK → menambahkan conversation burner ke store host
  //    (ChatWindow host di /chat/<roomId> yang memuat MessageInput + Destroy).
  const copyBtn = page.getByRole('button', { name: /Copy Secure Link/i }).first();
  await expect(copyBtn).toBeVisible({ timeout: 10000 });
  await copyBtn.click();

  // 4. Tutup modal burner — kalau tidak, overlay `z-[100]`-nya menelan klik
  //    baris sidebar berikutnya. Backdrop-nya menutup on-click; diklik lewat
  //    `mouse.click` di pojok supaya tidak tersangkut cek "stable" framer-motion.
  if (await copyBtn.isVisible().catch(() => false)) {
    await page.mouse.click(5, 5);
  }
  await expect(page.getByRole('button', { name: /Copy Secure Link/i })).toHaveCount(0, { timeout: 10000 });

  // 5. Buka link di konteks guest terisolasi
  const guestPage = await context.newPage();
  await guestPage.goto(link);
  await sendBurnerMessage(guestPage, 'ping');

  return { guestPage, roomId };
}

/** Kirim satu pesan di halaman burner (/drop guest atau ChatWindow host). */
async function sendBurnerMessage(page: Page, text: string): Promise<void> {
  const input = page.getByPlaceholder(GUEST_PLACEHOLDER).or(
    page.locator('textarea[placeholder*="essage"], input[placeholder*="essage"]')
  ).first();
  await expect(input).toBeVisible({ timeout: 30000 });
  await expect(input).toBeEnabled({ timeout: 30000 });
  // Sama seperti `pqV2.spec`: `fill()` tidak memicu `onChange` di composer
  // burner yang dikontrol React (nilai dikosongkan lagi sebelum event `input`),
  // sedangkan keystroke asli berhasil. Ketik per karakter, bukan fill.
  await input.pressSequentially(text, { delay: 10 });
  await input.press('Enter');
}

/**
 * Host membuka percakapan burner-nya lewat baris sidebar (navigasi in-app).
 *
 * PENTING: state Double Ratchet host untuk burner hidup HANYA di RAM
 * (`useBurnerStore.activeSessions`). `page.goto('/chat/<roomId>')` me-reload
 * halaman dan menghapus state itu → komposer host terkunci di "Waiting for
 * guest to establish secure connection..." dan lampiran tak bisa dikirim.
 * Membuka lewat baris sidebar = perilaku user yang sebenarnya dan state tetap utuh
 * (pesan awal guest sudah menginisialisasi DR host via `burner:receive`).
 */
async function openBurnerChatOnHost(page: Page, roomId: string): Promise<void> {
  // Baris sidebar kini `<button>` native di `ChatList.tsx` (`ConversationItem`).
  const burnerRow = page.getByRole('button').filter({ hasText: 'ping' }).first();
  await expect(burnerRow).toBeVisible({ timeout: 30000 });
  await burnerRow.click();

  await expect(page).toHaveURL(new RegExp(roomId));
  await expect(
    page.getByRole('button', { name: /Destroy Burner Session/i }).first()
  ).toBeVisible({ timeout: 30000 });
}

async function sendFileFromHost(page: Page, filePath: string) {
  // Komposer host terkunci selama DR burner belum ada (isWaitingForGuest) →
  // tunggu sampai placeholder "Waiting for guest..." hilang dulu.
  await expect(page.getByPlaceholder(/Waiting for guest/i)).toHaveCount(0, { timeout: 30000 });

  // MessageInput staging flow: pilih file → preview → klik tombol kirim
  // Input file sengaja disembunyikan (className="hidden") → tidak perlu visible.
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 15000 });
  await fileInput.setInputFiles(filePath);

  // Staging muncul sebelum kirim: thumbnail untuk gambar, dan hanya lampiran
  // non-gambar yang menampilkan nama file → terima keduanya.
  const stagedName = filePath.split('/').pop()!;
  const staged = page
    .locator('img[alt="preview"]')
    .or(page.locator('text=' + stagedName))
    .first();
  await expect(staged).toBeVisible({ timeout: 15000 });

  const sendBtn = page.locator('form button[type="submit"]').first();
  await expect(sendBtn).toBeEnabled({ timeout: 10000 });
  await sendBtn.click();
}

// Cek WebTransport HARUS setelah navigasi ke origin app (di about:blank,
// `window.isSecureContext === false` → WebTransport undefined meski didukung) —
// opsi `navigateToAppOrigin` di helper.
test.describe('Regression: burner flows', () => {
  test.setTimeout(240000);

  test('host sends a photo → guest bubble shows a preview (regression: no preview on host→guest files)', async ({ page, browser }) => {
    const supported = await supportsWebTransport(page, { navigateToAppOrigin: true });
    // Burner memakai handshake DR yang hanya ada di jalur WebTransport;
    // `startHandshake` sengaja no-op di fallback WSS. Job E2E Chromium tidak
    // menjalankan sidecar dan memaksa WSS (VITE_FORCE_WSS=1), jadi API
    // WebTransport yang terlihat di browser bukan bukti uplink tersedia.
    test.skip(
      !supported || process.env.VITE_FORCE_WSS === '1',
      'WebTransport/uplink sidecar tidak tersedia (burner butuh WT, bukan fallback WSS)'
    );

    const storage = await burnerStorageConfigured(page);
    test.skip(!storage, 'Object storage (R2) tidak dikonfigurasi — upload burner tidak bisa diuji');

    const hostName = `bh_${Date.now()}`;
    await registerUser(page, 'Burn Host', hostName);

    const context = await browser.newContext();
    const { guestPage, roomId } = await openBurnerAsGuest(page, context);

    // Host buka chat burner (in-app, tanpa reload) & kirim foto
    await openBurnerChatOnHost(page, roomId);

    const imgPath = path.resolve(process.cwd(), 'public', 'pwa-192x192.png');
    await sendFileFromHost(page, imgPath);

    // REGRESI: bubble guest harus menampilkan preview (gambar hasil dekripsi),
    // bukan kosong / waiting-for-key tanpa media.
    await expect(guestPage.locator('main img').first()).toBeVisible({ timeout: 45000 });
    await expect(guestPage.locator('text=Waiting for key').first()).toHaveCount(0);
  });

  test('burner conversation destroyed on host stays deleted after reload (regression: reappears)', async ({ page, browser }) => {
    const supported = await supportsWebTransport(page, { navigateToAppOrigin: true });
    // Burner memakai handshake DR yang hanya ada di jalur WebTransport;
    // `startHandshake` sengaja no-op di fallback WSS. Job E2E Chromium tidak
    // menjalankan sidecar dan memaksa WSS (VITE_FORCE_WSS=1), jadi API
    // WebTransport yang terlihat di browser bukan bukti uplink tersedia.
    test.skip(
      !supported || process.env.VITE_FORCE_WSS === '1',
      'WebTransport/uplink sidecar tidak tersedia (burner butuh WT, bukan fallback WSS)'
    );

    const hostName = `bd_${Date.now()}`;
    await registerUser(page, 'Burn Del', hostName);

    const context = await browser.newContext();
    const { roomId } = await openBurnerAsGuest(page, context);

    await openBurnerChatOnHost(page, roomId);

    // Destroy sesi dari ChatWindow host
    const destroyBtn = page.getByRole('button', { name: /Destroy Burner Session/i }).first();
    await expect(destroyBtn).toBeVisible({ timeout: 15000 });
    await destroyBtn.click();

    // Efek destroy asinkron (baris conversation dihapus dari SQLite lokal).
    // Reload terlalu cepat membatalkan penghapusan itu dan room tampak "kembali"
    // — jadi tunggu barisnya benar-benar hilang dulu (sekaligus asersi bahwa
    // destroy memang membersihkan UI tanpa reload).
    await expect(
      page.getByRole('button').filter({ hasText: /No messages yet|ping/ })
    ).toHaveCount(0, { timeout: 20000 });

    // Barrier di lapis PERSISTENSI — bukan UI.
    //
    // `deleteConversation` menghapus baris dari state UI secara **sinkron**, lalu
    // menunggu hapus di SQLite; handler klik di `ChatWindow` tidak menunggu
    // rantai itu. Jadi baris UI yang sudah hilang BUKAN bukti bahwa penghapusan
    // sudah tertulis, dan reload tepat setelahnya membatalkannya → room "muncul
    // kembali", membuat spec ini lulus/gagal bergantung timing (terbukti: lulus 2
    // dari 4 run suite penuh 2026-10-15, dan snapshot kegagalannya memperlihatkan
    // baris `Unknown / No messages yet` yang justru baris burner-nya). Yang diuji
    // spec ini adalah **bertahannya** penghapusan setelah reload, jadi tunggu
    // sampai vault benar-benar bersih dulu; kalau penghapusan memang tidak pernah
    // tertulis, barrier ini sendiri yang gagal.
    await expect
      .poll(
        async () =>
          page.evaluate(async (room) => {
            // Path absolut Vite dev server (runtime-only). Sejak B3 tidak ada
            // Metadata percakapan ada di KvStore SQLite (`conversation:`)
            // dan pesan di tabel SQLite, jadi barrier membaca modul produksi.
            // @ts-ignore — path absolut Vite dev server (runtime-only)
            const { getAppRow } = await import('/src/lib/storage/appStorage.ts');
            // @ts-ignore — path absolut Vite dev server (runtime-only)
            const { readSqliteConversationRows } = await import('/src/lib/storage/sqliteMessages.ts');
            const conversation = await getAppRow('conversations', room);
            const messages = (await readSqliteConversationRows(room)).length;
            return `${conversation ? 1 : 0}/${messages}`;
          }, roomId),
        { timeout: 30000, message: 'vault masih memuat percakapan/pesan burner yang sudah dihancurkan' }
      )
      .toBe('0/0');

    // Setelah destroy: reload penuh → room yang sudah dihancurkan tidak boleh
    // muncul kembali di daftar chat (regresi: conversation di-restore dari DB).
    await page.reload();
    // Quick Tour hanya ter-mount setelah bootstrap reload (isBootstrapping) →
    // kalau belum ditandai selesai ia menutupi sidebar dengan overlay fixed.
    await dismissOnboardingTour(page, 15000);
    await expect(page.getByRole('link', { name: /Settings/i })).toBeVisible({ timeout: 30000 });

    await expect(page.locator(`a[href*="${roomId}"]`)).toHaveCount(0);
    await expect(page.locator('div', { hasText: roomId }).first()).toHaveCount(0);
    // Host hanya punya satu percakapan (burner tadi) → daftar chat harus kosong.
    await expect(page.getByText('No conversations yet')).toBeVisible({ timeout: 30000 });
  });
});