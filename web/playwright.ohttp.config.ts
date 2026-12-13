// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { defineConfig, devices } from '@playwright/test';
import crypto from 'node:crypto';
import { OHTTP_KEM_XWING, generateOhttpKeyPair } from '@nyx/shared';

const API_PORT = 4100;
const WEB_PORT = 5273;
const E2E_METRICS_PORT = 19464;
const E2E_INTERNAL_TOKEN = crypto.randomBytes(32).toString('base64url');

function ohttpTestKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const privateJwk = privateKey.export({ format: 'jwk' }) as { d?: string };
  const publicJwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!privateJwk.d || !publicJwk.x || !publicJwk.y) {
    throw new Error('OHTTP E2E: gagal mengekspor kunci P-256');
  }
  const x = Buffer.from(publicJwk.x, 'base64url');
  const y = Buffer.from(publicJwk.y, 'base64url');
  return {
    privateKey: Buffer.from(privateJwk.d, 'base64url').toString('base64url'),
    publicKey: Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url'),
  };
}

const keys = ohttpTestKeys();
const xwingKeys = await generateOhttpKeyPair(OHTTP_KEM_XWING);
const e2eDatabaseEnv: Record<string, string> = process.env.NYX_E2E_DATABASE_URL
  ? { DATABASE_URL: process.env.NYX_E2E_DATABASE_URL }
  : {};

export default defineConfig({
  testDir: './e2e',
  testMatch: /(ohttp|privacyPassSync)\.spec\.ts/,
  workers: 1,
  globalSetup: './e2e/global.setup.ts',
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter nyx-server dev',
      url: `http://localhost:${API_PORT}/health`,
      reuseExistingServer: false,
      timeout: 180 * 1000,
      env: {
        PORT: String(API_PORT),
        SKIP_RATE_LIMIT: '1',
        OHTTP_ENABLED: '1',
        OHTTP_TOKEN_MODE: 'off',
        PP_SYNC_REQUIRED: '1',
        OHTTP_PRIVATE_KEY: keys.privateKey,
        OHTTP_PUBLIC_KEY: keys.publicKey,
        OHTTP_XWING_PRIVATE_KEY: Buffer.from(xwingKeys.privateKey).toString('base64url'),
        OHTTP_XWING_PUBLIC_KEY: Buffer.from(xwingKeys.publicKey).toString('base64url'),
        CORS_ORIGIN: `http://localhost:${WEB_PORT}`,
        OHTTP_INTERNAL_TOKEN: E2E_INTERNAL_TOKEN,
        PIR_ENABLED: '0',
        OHTTP_RELAY_EXTERNAL: '0',
        ABUSE_REGISTRATION_GUARD: 'off',
        METRICS_PORT: String(E2E_METRICS_PORT),
        ...e2eDatabaseEnv,
      },
    },
    {
      command: `pnpm --filter nyx-web exec vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 180 * 1000,
      env: {
        VITE_OHTTP_ENABLED: '1',
        VITE_OHTTP_TOKEN_MODE: 'off',
        VITE_PIR_ENABLED: '0',
        VITE_API_URL: `http://localhost:${WEB_PORT}`,
        NYX_E2E_API_PROXY_TARGET: `http://localhost:${API_PORT}`,
        NYX_OHTTP_RELAY_PROXY_KEEP_PATH: '1',
      },
    },
  ],
});
