// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { registerUser } from './helpers/registration';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX_HEX = /^[0-9a-f]{64}$/;

test.describe('PIR dua server (docs/42 WP8)', () => {
  test('mencari pengguna lewat XOR-PIR tanpa jalur pencarian biasa', async ({ page, context }) => {
    test.setTimeout(360_000);

    const stamp = Date.now();
    const peerName = `pirpeer_${stamp}`;

    const peerContext = await context.browser()!.newContext();
    const peerPage = await peerContext.newPage();
    await registerUser(peerPage, 'PIR Peer', peerName);
    await peerContext.close();

    const searcherName = `piruser_${stamp}`;
    await registerUser(page, 'PIR Searcher', searcherName);

    execFileSync('pnpm', ['--filter', 'nyx-server', 'exec', 'tsx', 'scripts/pir-snapshot.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...(process.env.NYX_E2E_DATABASE_URL
          ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
          : {}),
      },
      stdio: 'pipe',
      timeout: 120_000,
    });

    const paths: string[] = [];
    page.on('request', (request) => paths.push(new URL(request.url()).pathname));

    const index = await page.evaluate(async (username) => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { hashUsername } = await import('/src/lib/crypto-worker-proxy.ts');
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { oprfSearchIndex } = await import('/src/lib/searchOprfClient.ts');
      return oprfSearchIndex(await hashUsername(username));
    }, peerName);
    expect(index).toMatch(INDEX_HEX);

    const hit = await page.evaluate(async (hex) => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { pirSearch } = await import('/src/lib/pirClient.ts');
      return pirSearch(hex);
    }, index);

    expect(hit).not.toBeNull();
    expect(hit!.id).toMatch(/^[0-9a-f-]{36}$/);

    const unknown = await page.evaluate(async () => {
      // @ts-ignore — path absolut Vite dev server (runtime-only)
      const { pirSearch } = await import('/src/lib/pirClient.ts');
      const hex = Array.from({ length: 64 }, (_, i) => ((i * 7 + 3) % 16).toString(16)).join('');
      return pirSearch(hex);
    });
    expect(unknown).toBeNull();

    expect(paths.filter((p) => p === '/api/users/search')).toHaveLength(0);
    expect(paths.filter((p) => p === '/api/ohttp/relay').length).toBeGreaterThanOrEqual(12);
  });
});
