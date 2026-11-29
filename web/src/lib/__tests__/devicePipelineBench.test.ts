/**
 * [docs/35 §35.11 residual] Runner "jalur nyata": pipeline worker.
 *
 * Crypto worker di-stub — Vite `?worker` tidak bisa dijalankan di jsdom — jadi
 * yang diuji di sini adalah pembukuan harness (persentil, batas concurrency,
 * round-trip cocok). Tidak ada bagian storage: sejak Dexie dilepas, aplikasi
 * menulis SQLite lewat worker dan itu diuji suite storage, bukan di sini.
 */
import { describe, expect, it, vi } from 'vitest';

const inflight = { current: 0, peak: 0 };

vi.mock('@lib/crypto-worker-proxy', () => ({
  workerXChaChaSeal: vi.fn(async (key: string, plaintext: string) => {
    inflight.current += 1;
    inflight.peak = Math.max(inflight.peak, inflight.current);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inflight.current -= 1;
    return `SEAL:${key.length}:${Buffer.from(plaintext, 'utf8').toString('base64')}`;
  }),
  workerXChaChaOpen: vi.fn(async (_key: string, sealed: string) => {
    if (!sealed.startsWith('SEAL:')) throw new Error('stub: envelope tidak dikenal');
    const rest = sealed.slice('SEAL:'.length);
    const separator = rest.indexOf(':');
    if (separator < 0) throw new Error('stub: format salah');
    return Buffer.from(rest.slice(separator + 1), 'base64').toString('utf8');
  }),
}));

import {
  PIPELINE_CONCURRENCY,
  PIPELINE_COVER_BYTES,
  PIPELINE_MESSAGE_BYTES,
  runRealPathBench,
  runWorkerPipelineBench,
} from '../devicePipelineBench';

describe('runWorkerPipelineBench', () => {
  it('mengukur seal+open untuk 256 B dan payload traffic-cover 8 KB', async () => {
    const result = await runWorkerPipelineBench({ messages: 6, concurrency: 3 });

    expect(result.messages).toBe(6);
    expect(result.concurrency).toBe(3);
    expect(result.runs.map((run) => run.payloadBytes)).toEqual([
      PIPELINE_MESSAGE_BYTES,
      PIPELINE_COVER_BYTES,
    ]);

    for (const run of result.runs) {
      // Envelope base64url selalu lebih panjang dari plaintext-nya.
      expect(run.ciphertextBytes).toBeGreaterThan(run.payloadBytes);
      for (const timing of [run.encrypt, run.decrypt]) {
        expect(timing.meanMs).toBeGreaterThanOrEqual(0);
        expect(timing.p50Ms).toBeGreaterThanOrEqual(0);
        expect(timing.p95Ms).toBeGreaterThanOrEqual(timing.p50Ms);
      }
    }

    expect(result.totalMs).toBeGreaterThan(0);
    expect(result.operationsPerSecond).toBeGreaterThan(0);
  });

  it('menjaga jumlah permintaan in-flight sesuai concurrency', async () => {
    inflight.current = 0;
    inflight.peak = 0;

    await runWorkerPipelineBench({ messages: 8, concurrency: PIPELINE_CONCURRENCY });

    expect(inflight.peak).toBeGreaterThan(1);
    expect(inflight.peak).toBeLessThanOrEqual(PIPELINE_CONCURRENCY);
  });

  it('tidak pernah memakai lebih banyak lane daripada jumlah pesan', async () => {
    const result = await runWorkerPipelineBench({ messages: 2, concurrency: 8 });
    expect(result.concurrency).toBe(2);
  });
});

describe('runRealPathBench', () => {
  it('menjalankan pipeline worker untuk ukuran pesan nyata', async () => {
    const pipeline = await runRealPathBench({ messages: 3 });

    expect(pipeline.messages).toBe(3);
    expect(pipeline.runs).toHaveLength(2);
    expect(pipeline.runs.map((run) => run.payloadBytes)).toEqual([
      PIPELINE_MESSAGE_BYTES,
      PIPELINE_COVER_BYTES,
    ]);
  });
});
