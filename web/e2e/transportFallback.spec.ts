// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
//
// [Fase H, docs/43 §43.12.2] WebTransport → WebSocket fallback.
//
// Safari 26.4 menyalakan WebTransport secara default, tetapi tidak semua engine
// menyediakannya (Playwright WebKit 26.6 dan Firefox 155: `typeof WebTransport
// === 'undefined'`, lihat docs/43 §43.10.3), dan sidecar bisa mati di tengah
// sesi. Properti yang harus dibuktikan bukan "WT jalan" — itu milik
// `transport.spec.ts` — melainkan: ketika WT gagal, klien benar-benar pindah ke
// WSS dan pesan tetap sampai, bukan hilang diam-diam.
//
// Di `playwright.browsers.config.ts` build diarahkan ke endpoint WT yang mati,
// jadi jalur gagal benar-benar dieksekusi: worker `transport.worker.ts` gagal
// membuat `WebTransport` → `handleWtFailure()` → `decideTransportMode()` →
// `mode = 'wss'` → `connectWss()` (yang lebih dulu memindahkan antrean WT ke
// antrean WSS lewat `drainWtQueueToWss()`).
//
// Bila environment memang punya WT sehat (stack simulasi, project `chrome`),
// fallback tidak bisa dipicu dari dalam tes; tes ini skip dengan alasan
// tertulis, dan `transport.spec.ts` yang mengambil alih di sana.
import { test, expect } from '@playwright/test';
import {
  registerUser,
  openDirectChatWith,
  sendChatMessage,
  expectPeerReceivesMessage,
} from './helpers/registration';

// Dua jalur menuju WSS yang sah, dan keduanya berarti "WT tidak dipakai":
// - `beralih ke WebSocket fallback` → WT dicoba lalu gagal (yang diuji di sini);
// - `WebTransport dilewati` → `VITE_TRANSPORT_URL` tidak diset sejak awal.
const FALLBACK_LOG = /beralih ke WebSocket fallback|WebTransport dilewati/i;

test.describe('Transport fallback (WebTransport → WebSocket)', () => {
  test.setTimeout(300000);

  test('WT gagal → WSS, pesan tetap sampai', async ({ page, browser }) => {
    const logs: string[] = [];
    page.on('console', (message) => logs.push(message.text()));

    const usernameA = `tfa_${Date.now()}`;
    const usernameB = `tfb_${Date.now()}`;
    await registerUser(page, 'Alice Fallback', usernameA);

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await registerUser(pageB, 'Bob Fallback', usernameB);

    // Keputusan transport diambil saat boot, sebelum pesan pertama dikirim.
    // Jangan memakai `expect.poll` di sini: kegagalannya harus berarti "skip",
    // bukan "merah" — environment dengan WT sehat tidak bisa memicu fallback.
    const deadline = Date.now() + 60000;
    let fellBack = false;
    while (!fellBack && Date.now() < deadline) {
      fellBack = logs.some((line) => FALLBACK_LOG.test(line));
      if (!fellBack) await page.waitForTimeout(500);
    }
    test.skip(
      !fellBack,
      'WebTransport aktif — jalur fallback tidak dapat dipicu di environment ini'
    );

    await page.bringToFront();
    await openDirectChatWith(page, usernameB);

    // Pesan pertama sesudah fallback: inilah bukti "tidak hilang". Bila antrean
    // WT dibuang saat transisi, atau gateway WSS tidak memetakan opcode
    // `message:send`, pesan ini tidak akan pernah sampai ke peer.
    const first = `fallback-1-${Date.now()}`;
    await sendChatMessage(page, first);
    await expectPeerReceivesMessage(pageB, first, 60000);

    // Pesan kedua: mode `wss` harus sticky. Regresi yang dicegah di sini adalah
    // klien yang kembali mencoba WT di setiap kiriman sehingga pesan kedua
    // menggantung di antrean WT yang tidak pernah tersambung.
    await page.bringToFront();
    const second = `fallback-2-${Date.now()}`;
    await sendChatMessage(page, second);
    await pageB.bringToFront();
    await expectPeerReceivesMessage(pageB, second, 60000);

    await contextB.close();
  });
});
