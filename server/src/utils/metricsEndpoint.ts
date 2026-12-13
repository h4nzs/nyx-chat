// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Loopback listener, not an Express route: nginx proxies every path to the API.
import { createServer, type Server } from 'node:http';
import { renderMetricsText } from './metrics.js';

let metricsServer: Server | null = null;

export function metricsHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.METRICS_HOST || '127.0.0.1';
}

export function metricsPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.METRICS_PORT;
  if (raw === undefined) return 9464;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 9464;
}

export function metricsInstance(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NODE_APP_INSTANCE;
  if (raw === undefined || raw === '') return 0;
  const instance = Number.parseInt(raw, 10);
  if (!Number.isInteger(instance) || instance < 0 || instance > 255) {
    console.warn(`[Metrics] NODE_APP_INSTANCE tidak sah (${raw}); memakai port worker 0.`);
    return 0;
  }
  return instance;
}

// Stride 10 keeps API workers clear of sidecar (9465) and KT (9468-9469).
const METRICS_WORKER_STRIDE = 10;

export function metricsPortFor(env: NodeJS.ProcessEnv = process.env): number {
  const base = metricsPort(env);
  if (base === 0) return 0;
  const port = base + metricsInstance(env) * METRICS_WORKER_STRIDE;
  if (port > 65535) {
    console.warn(`[Metrics] Port ${port} di luar batas; memakai ${base}.`);
    return base;
  }
  return port;
}

export function startMetricsServer(options: { env?: NodeJS.ProcessEnv } = {}): Server | null {
  const env = options.env ?? process.env;
  const port = metricsPortFor(env);
  if (port === 0) {
    console.log('[Metrics] Exporter dimatikan (METRICS_PORT=0).');
    return null;
  }

  const host = metricsHost(env);
  metricsServer = createServer((req, res) => {
    if (req.method !== 'GET' || (req.url || '').split('?')[0] !== '/metrics') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
      return;
    }
    const body = renderMetricsText();
    res.writeHead(200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  metricsServer.on('error', (err) => {
    console.error('[Metrics] Exporter gagal jalan:', err);
  });

  metricsServer.listen(port, host, () => {
    console.log(`📊 Metrics exporter (loopback) at http://${host}:${port}/metrics`);
  });

  metricsServer.unref();

  return metricsServer;
}

export function stopMetricsServer(): void {
  metricsServer?.close();
  metricsServer = null;
}
