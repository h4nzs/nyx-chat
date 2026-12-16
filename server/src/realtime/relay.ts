// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { attachWssGateway, closeWssGateway } from './gateway.js';
import { connectRedis } from '../lib/redis.js';
import { connectRelayPublishClient } from '../network/redisBridge.js';
import { startMetricsServer, stopMetricsServer } from '../utils/metricsEndpoint.js';

export const DEFAULT_RELAY_PORT = 4001;
export const DEFAULT_RELAY_METRICS_PORT = 9466;

export function relayListenOptions(env: NodeJS.ProcessEnv = process.env): {
  port: number;
  host: string;
} {
  const rawPort = env.RELAY_PORT ?? String(DEFAULT_RELAY_PORT);
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid RELAY_PORT: ${rawPort}`);
  }
  const host = (env.RELAY_HOST || '127.0.0.1').trim() || '127.0.0.1';
  return { port, host };
}

export function attachWssInApi(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.WSS_GATEWAY || 'api').trim().toLowerCase() !== 'relay';
}

export function relayMetricsEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const relayPort = env.RELAY_METRICS_PORT ?? String(DEFAULT_RELAY_METRICS_PORT);
  return { ...env, METRICS_PORT: relayPort, NODE_APP_INSTANCE: '0' };
}

export function createRelayServer(): Server {
  const server = createServer((_req, res) => {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('not found\n');
  });
  attachWssGateway(server);
  return server;
}

async function main(): Promise<void> {
  const { port, host } = relayListenOptions();

  await connectRedis();
  await connectRelayPublishClient();

  const server = createRelayServer();
  startMetricsServer({ env: relayMetricsEnv() });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(`🔌 WSS relay listening at http://${host}:${port}/socket.io`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — draining WSS relay…`);
    try {
      await closeWssGateway();
    } catch {
    }
    stopMetricsServer();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Fatal error during relay startup:', err);
    process.exit(1);
  });
}
