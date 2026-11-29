// server/src/realtime/relay.ts
//
// [docs/10 §10.10 · docs/43 §43.6.5] Proses **relay WSS** terpisah dari API.
//
// Latar belakang: gateway socket.io dulu menempel pada HTTP server Express
// (`src/index.ts` → `attachWssGateway`). Untuk topologi multi-host, host relay
// tidak boleh ikut membawa seluruh permukaan REST (upload, preview, admin,
// OIDC, KT/PIR) hanya demi fallback WSS. Proses ini menyajikan **hanya**
// `/socket.io` di port sendiri.
//
// Kontrak paritas (yang tidak boleh berubah):
// - Isi event TIDAK diduplikasi di sini. Relay memanggil `attachWssGateway`
//   yang sama, sehingga tabel inbound (`wssInboundTable()`) dan pemetaan
//   downstream (`wssDownstreamRoute()`) identik dengan jalur WT lewat
//   `realtimeHandlers`. `tests/relayGateway.test.ts` mengunci properti itu.
// - Outbound tetap lewat `nyx:downstream`; relay hanya mengirim ke socket yang
//   dipegangnya sendiri (broadcast-and-filter), jadi tidak butuh adapter
//   socket.io Redis dan tidak menggandakan pengiriman.
// - Relay TIDAK memanggil inisialisasi bridge Redis API: langganan
//   `nyx:upstream:*` hanya boleh dimiliki proses API, kalau tidak satu pesan
//   klien WT diproses dua kali (lihat connectRelayPublishClient).
//
// Env:
//   RELAY_PORT           default 4001 (0 = tolak; port eksplisit wajib)
//   RELAY_HOST           default 127.0.0.1 (nginx/TLS di depan)
//   RELAY_METRICS_PORT   default 9466 (0 = exporter relay mati)
//   WSS_GATEWAY=relay    dibaca proses API untuk melepas gateway-nya
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { attachWssGateway, closeWssGateway } from './gateway.js';
import { connectRedis } from '../lib/redis.js';
import { connectRelayPublishClient } from '../network/redisBridge.js';
import { startMetricsServer, stopMetricsServer } from '../utils/metricsEndpoint.js';

export const DEFAULT_RELAY_PORT = 4001;
export const DEFAULT_RELAY_METRICS_PORT = 9466;

/**
 * Alamat dengar relay. Nilai tidak sah **ditolak**, bukan diganti diam-diam:
 * relay yang salah port terlihat seperti "realtime mati" dari klien, dan tidak
 * ada cara membedakannya dari nginx yang salah arah.
 */
export function relayListenOptions(env: NodeJS.ProcessEnv = process.env): {
  port: number;
  host: string;
} {
  const rawPort = env.RELAY_PORT ?? String(DEFAULT_RELAY_PORT);
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`RELAY_PORT tidak sah: ${rawPort}`);
  }
  const host = (env.RELAY_HOST || '127.0.0.1').trim() || '127.0.0.1';
  return { port, host };
}

/**
 * Apakah proses API masih memasang gateway socket.io.
 *
 * `WSS_GATEWAY=relay` = gateway hanya hidup di proses relay. Default (`api`)
 * mempertahankan deployment satu-proses (self-host, dev, E2E) yang tidak
 * menjalankan `nyx-relay`; tanpa default ini, upgrade tanpa pm2 relay akan
 * mematikan realtime untuk semua klien WSS.
 */
export function attachWssInApi(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.WSS_GATEWAY || 'api').trim().toLowerCase() !== 'relay';
}

/**
 * Env untuk exporter relay. Dipisah dari `METRICS_PORT` API agar dua proses di
 * host yang sama tidak berebut port; `RELAY_METRICS_PORT` menang bila diset.
 */
export function relayMetricsEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const relayPort = env.RELAY_METRICS_PORT ?? String(DEFAULT_RELAY_METRICS_PORT);
  return { ...env, METRICS_PORT: relayPort, NODE_APP_INSTANCE: '0' };
}

/**
 * Server HTTP relay: tidak ada route lain, hanya gateway. Semua path non-
 * socket.io dijawab 404 supaya proses ini tidak pernah tampak seperti API.
 */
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

  // Redis dulu (sama seperti API): rate limit, gerbang perangkat, dan publish
  // downstream semuanya Redis-backed. Tanpa ini gateway hanya bisa menolak.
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
      // Gateway mungkin belum terpasang — tidak ada yang perlu dikuras.
    }
    stopMetricsServer();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

// Hanya boot saat dijalankan sebagai entry (bukan saat diimpor test): fungsi
// murni di atas harus bisa dipanggil tanpa membuka port atau menyentuh Redis.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Fatal error during relay startup:', err);
    process.exit(1);
  });
}
