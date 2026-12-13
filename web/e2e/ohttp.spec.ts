// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { test, expect } from '@playwright/test';
import { registerUser } from './helpers/registration';

const OHTTP_METRICS_URL = 'http://127.0.0.1:19464/metrics';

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
    const stackSuite = Boolean(process.env.NYX_STACK_BASE_URL);
    test.skip(
      !stackSuite && config.status() === 404,
      'OHTTP tidak aktif di server uji (jalankan test:e2e:ohttp untuk stack dengan OHTTP_ENABLED=1)'
    );
    expect(config.ok(), `key config OHTTP harus tersedia: HTTP ${config.status()}`).toBe(true);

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

    const relayResponses: { status: number; body: string }[] = [];
    const consoleErrors: string[] = [];
    page.context().on('response', (response) => {
      if (!isRelayPath(new URL(response.url()).pathname)) return;
      void response
        .text()
        .then((text) => relayResponses.push({ status: response.status(), body: text.slice(0, 160) }))
        .catch(() => relayResponses.push({ status: response.status(), body: '<body tidak terbaca>' }));
    });
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200));
    });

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
    expect(relayPaths.size, `relay terpakai: ${[...relayPaths].join(', ')}`).toBeGreaterThan(0);
    expect(relayTypes[0]).toContain('message/ohttp-req');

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
