// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import http from 'node:http';
import { webkit, chromium } from '@playwright/test';

const server = http.createServer((req, res) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.url === '/worker.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(`self.onmessage = async () => {
      const out = { hasGetDirectory: typeof navigator.storage?.getDirectory };
      try {
        const root = await navigator.storage.getDirectory();
        const fh = await root.getFileHandle('probe.bin', { create: true });
        out.createSyncAccessHandle = typeof fh.createSyncAccessHandle;
        const sah = await fh.createSyncAccessHandle();
        sah.write(new Uint8Array([1,2,3]), { at: 0 });
        sah.flush();
        sah.close();
        out.ok = true;
      } catch (e) { out.error = String(e); }
      self.postMessage(out);
    };`);
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><html><body>probe</body></html>');
});
await new Promise((resolve) => server.listen(5399, '127.0.0.1', resolve));

for (const [name, engine] of [
  ['webkit', webkit],
  ['chromium', chromium],
]) {
  const browser = await engine.launch();
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5399/');
  const caps = await page.evaluate(async () => {
    const out = {
      crossOriginIsolated: globalThis.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer,
      storage: typeof navigator.storage,
      getDirectory: typeof navigator.storage?.getDirectory,
      version: navigator.userAgent,
    };
    try {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle('probe-main.bin', { create: true });
      out.createSyncAccessHandle = typeof fh.createSyncAccessHandle;
    } catch (e) {
      out.mainError = String(e);
    }
    return out;
  });
  const worker = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const w = new Worker('/worker.js');
        w.onmessage = (e) => resolve(e.data);
        w.onerror = (e) => resolve({ workerError: e.message });
        w.postMessage('go');
      }),
  );
  console.log(name, JSON.stringify({ caps, worker }, null, 2));
  await browser.close();
}
server.close();
