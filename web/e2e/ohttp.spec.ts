// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
//
// [docs/35 Fase 8 residual] E2E OHTTP di browser sungguhan.
//
// Yang dibuktikan (bukan unit test):
//   1. Klien mengambil key config gateway, mem-pin-nya, lalu mencari user LEWAT
//      amplop biner (`message/ohttp-req`) di `POST /api/ohttp/relay` — atau
//      `relay-a`/`relay-b` saat klien PIR aktif (stack simulasi).
//   2. Tidak ada request `GET /api/users/search` langsung dari halaman —
//      kalau ada, IP/path pencarian bocor dan perlindungannya ilusi
//      (`userSearch.ts` sengaja tidak punya fallback diam-diam). Request OHTTP
//      dibuat Web Worker, jadi listener-nya di `page.context()`, bukan `page`.
//   3. Hasil pencarian tetap benar (relay → gateway → API loopback).
//
// Stack-nya terpisah dari suite utama: `playwright.ohttp.config.ts` menyalakan
// API di 4100 dengan `OHTTP_ENABLED=1` + kunci P-256/X-Wing yang dibuat saat
// config dimuat, dan Vite di 5273 yang mem-proxy ke API itu. Pada suite utama
// (server tanpa OHTTP) spec ini SKIP dengan alasan tertulis — bukan gagal —
// karena default produksi memang mati.
//
// Stack simulasi (`scripts/sim/up.sh`) juga menjalankan spec ini: relay proses
// terpisah, nginx → relay → gateway, kunci P-256 + X-Wing, dan exporter metrics
// API dipublikasikan di 127.0.0.1:19464 (lihat `deploy/sim/docker-compose.e2e.yml`).
import { test, expect } from '@playwright/test';
import { registerUser } from './helpers/registration';

/**
 * Exporter metrik stack OHTTP (`playwright.ohttp.config.ts`). Harus sama dengan
 * `E2E_METRICS_PORT` di sana; sengaja tidak diimpor karena mengimpor config
 * Playwright akan menjalankan `defineConfig` (dan membuat kunci P-256) lagi.
 */
const OHTTP_METRICS_URL = 'http://127.0.0.1:19464/metrics';

/** Ambil `nyx_ohttp_client_tag_total{status="…"}` dari teks `/metrics`. */
function parseClientTagCounters(text: string): Record<string, number> {
  const counters: Record<string, number> = {};
  for (const line of text.split('\n')) {
    if (!line.startsWith('nyx_ohttp_client_tag_total{')) continue;
    const status = /status="([^"]+)"/.exec(line)?.[1];
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (status && Number.isFinite(value)) counters[status] = value;
  }
  return counters;
}

test.describe('OHTTP — pencarian lewat relay → gateway', () => {
  test.setTimeout(420_000);

  test('pencarian memakai amplop OHTTP, bukan request langsung', async ({ page, browser }) => {
    const config = await page.request.get('/api/ohttp/config');
    // Stack simulasi (`scripts/sim/e2e.sh`, ditandai `NYX_STACK_BASE_URL`) selalu
    // menyalakan OHTTP, jadi di sana 404 = konfigurasi stack rusak, bukan alasan
    // melewati bukti. Suite dev/chromium memang menjalankan API tanpa OHTTP.
    const stackSuite = Boolean(process.env.NYX_STACK_BASE_URL);
    test.skip(
      !stackSuite && config.status() === 404,
      'OHTTP tidak aktif di server uji (jalankan test:e2e:ohttp untuk stack dengan OHTTP_ENABLED=1)'
    );
    expect(config.ok(), `key config OHTTP harus tersedia: HTTP ${config.status()}`).toBe(true);

    // Exporter metrik API harus terjangkau: asersi tag klien relay di bawah
    // membaca `nyx_ohttp_client_tag_total` dari sana. Stack dengan OHTTP hidup
    // tetapi tanpa exporter = harness yang belum siap, bukan alasan melewati
    // seluruh bukti OHTTP (dulu di sinilah spec ini selalu skip di stack
    // simulasi, sehingga relay/tag/hybrid tidak pernah diuji).
    const metricsProbe = await page.request
      .get(OHTTP_METRICS_URL, { timeout: 2000 })
      .catch(() => null);
    expect(
      metricsProbe?.ok(),
      `exporter metrik ${OHTTP_METRICS_URL} tidak terjangkau — publikasikan metrics API ` +
        '(stack simulasi: deploy/sim/docker-compose.e2e.yml; stack khusus: test:e2e:ohttp)'
    ).toBe(true);

    const relayTypes: string[] = [];
    const relayPaths = new Set<string>();
    const directSearches: string[] = [];
    const configAccepts: string[] = [];
    // Request OHTTP dikirim dari Web Worker; `page.on('request')` tidak
    // menangkapnya (hanya konteks yang menangkap request worker).
    const isRelayPath = (pathname: string) =>
      pathname === '/api/ohttp/relay' ||
      pathname === '/api/ohttp/relay-a' ||
      pathname === '/api/ohttp/relay-b';
    page.context().on('request', (request) => {
      const url = new URL(request.url());
      if (isRelayPath(url.pathname)) {
        relayTypes.push(request.headers()['content-type'] ?? '');
        relayPaths.add(url.pathname);
      }
      if (url.pathname === '/api/ohttp/config') {
        configAccepts.push(request.headers().accept ?? '');
      }
      if (url.pathname === '/api/users/search') {
        directSearches.push(`${request.method()} ${url.pathname}${url.search}`);
      }
    });

    // Diagnostik: dari sisi UI, relay yang menolak (403/429/502) tampak persis
    // sama dengan "pencarian kosong". Status + potongan body disimpan supaya
    // kegagalan menyebut penyebabnya, bukan hanya "teks tidak muncul".
    const relayResponses: { status: number; body: string }[] = [];
    const consoleErrors: string[] = [];
    page.context().on('response', (response) => {
      if (!isRelayPath(new URL(response.url()).pathname)) return;
      // Body sukses adalah amplop terenkripsi; yang berguna di sini hanya error
      // JSON yang dikirim relay sendiri (bukan isi amplop).
      void response
        .text()
        .then((text) => relayResponses.push({ status: response.status(), body: text.slice(0, 160) }))
        .catch(() => relayResponses.push({ status: response.status(), body: '<body tidak terbaca>' }));
    });
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200));
    });

    // Peer harus ada lebih dulu supaya pencarian punya hasil.
    const peerUsername = `ohttppeer${Date.now()}`;
    const peerContext = await browser.newContext();
    const peerPage = await peerContext.newPage();
    await registerUser(peerPage, 'OHTTP Peer', peerUsername);
    await peerContext.close();

    const username = `ohttpmain${Date.now()}`;
    await registerUser(page, 'OHTTP Main', username);

    const searchInput = page.getByRole('textbox', { name: /search/i }).first();
    await expect(searchInput).toBeVisible({ timeout: 20000 });
    await searchInput.click();
    await searchInput.fill(peerUsername);
    await searchInput.press('Enter');

    // Pesan gagal dirakit SETELAH menunggu: `expect(locator, "pesan")`
    // mengevaluasi string-nya saat dipanggil, jadi daftar relay yang kosong di
    // awal akan tetap kosong di dalam pesan.
    try {
      await expect(page.locator(`text=${peerUsername}`).first()).toBeVisible({ timeout: 40000 });
    } catch (error) {
      throw new Error(
        `pencarian tidak menampilkan ${peerUsername} setelah 40 s. ` +
          `relay=${JSON.stringify(relayResponses)} console=${JSON.stringify(consoleErrors)}\n${String(error)}`
      );
    }

    await expect.poll(() => relayTypes.length, { timeout: 20000 }).toBeGreaterThan(0);
    const relayFailures = relayResponses.filter((entry) => entry.status !== 200);
    expect(
      relayFailures,
      `relay tidak menjawab 200: ${JSON.stringify(relayFailures.length > 0 ? relayFailures : relayResponses)}`
    ).toHaveLength(0);
    // Stack simulasi menyalakan klien PIR, jadi pencarian memakai dua relay
    // share (`relay-a`/`relay-b`); suite dev tanpa PIR memakai relay umum.
    expect(relayPaths.size, `relay terpakai: ${[...relayPaths].join(', ')}`).toBeGreaterThan(0);
    expect(relayTypes[0]).toContain('message/ohttp-req');

    // Jalur tag klien relay (audit N9-01) harus benar-benar aktif di stack uji:
    // relay menandatangani tag, gateway memercayainya. `no-token`/`untagged` di
    // sini berarti konfigurasi stack yang salah, bukan sekadar test gagal.
    const metricsText = await (await page.request.get(OHTTP_METRICS_URL)).text();
    const tagCounters = parseClientTagCounters(metricsText);
    expect(
      tagCounters.tagged ?? 0,
      `nyx_ohttp_client_tag_total tidak bertambah (status=${JSON.stringify(tagCounters)})`
    ).toBeGreaterThan(0);
    expect(
      directSearches,
      `pencarian keluar dari jalur OHTTP: ${directSearches.join(', ')}`
    ).toHaveLength(0);

    // [docs/43 §43.12.4] Stack ini mengisi slot X-Wing, jadi klien WAJIB memilih
    // hybrid — bukan hanya "tidak error" lalu diam-diam memakai P-256.
    expect(
      configAccepts.some((accept) => accept.includes('application/ohttp-keys+xwing')),
      `klien tidak meminta suite hybrid: ${JSON.stringify(configAccepts)}`
    ).toBe(true);
    const hybridPin = await page.evaluate(() => localStorage.getItem('nyx_ohttp_hybrid_pin_v1'));
    expect(hybridPin, 'key config X-Wing harus dipin setelah pemakaian pertama').toBeTruthy();
    const classicPin = await page.evaluate(() => localStorage.getItem('nyx_ohttp_config_pin_v2'));
    expect(classicPin, 'klien hybrid tidak boleh jatuh ke pin P-256').toBeNull();
  });
});
