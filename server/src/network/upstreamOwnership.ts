// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [AUDIT 2026-12-06 — upstream fan-out] Satu frame WebTransport diproses SATU
 * proses API.
 *
 * Sidecar Rust mem-publish setiap frame ke channel `nyx:upstream:<opcode>`, dan
 * SEMUA proses API berlangganan channel itu (pm2 `-i max`). Tanpa klaim, satu
 * pesan chat dikerjakan N kali: N cek perangkat/ban, N `findUnique`
 * conversation, N `canReadConversation`; yang kalah menunggu dedupe 10×150 ms
 * lalu mengirim ACK "Duplicate send in progress, retry" — sehingga pengirim
 * bisa menerima ACK sukses DAN ACK gagal untuk pesan yang sama. Opcode tanpa
 * dedupe (typing, WEBRTC_SIGNAL/ICE) benar-benar direlai N kali.
 *
 * Kontrak:
 *   1. Worker pertama yang menyentuh frame sebuah perangkat menjadi
 *      **pemilik** perangkat itu (`upstream_owner:<tag perangkat>`), dan
 *      memegang klaim selama ia hidup (diperpanjang tiap frame).
 *   2. Worker lain melewati frame tersebut — ACK/relay tetap lewat
 *      `nyx:downstream`, jadi jalur pengiriman ke socket tidak berubah.
 *   3. Klaim tidak boleh menahan frame setelah pemiliknya mati: setiap proses
 *      menulis heartbeat `upstream_worker:<workerId>` (TTL 6 dtk, refresh
 *      2 dtk). Pemilik yang heartbeat-nya hilang langsung bisa diambil alih —
 *      tanpa ini, crash/reload pm2 berarti pesan hilang sampai TTL klaim habis.
 *   4. `stopUpstreamLiveness()` dijalankan saat SIGTERM/SIGINT supaya worker
 *      baru mengambil alih seketika, bukan menunggu heartbeat kedaluwarsa.
 *
 * Fail-open: bila Redis melempar error saat klaim, frame TETAP diproses. Redis
 * yang bermasalah jangan mengubah "mungkin ganda" menjadi "pasti hilang".
 *
 * Catatan skala: skrip klaim membaca key liveness milik PEMILIK (nama key
 * diturunkan dari nilai yang dibaca), jadi modul ini mengasumsikan Redis satu
 * node — sama dengan deployment NYX (docker-compose & VPS). Redis Cluster akan
 * menolak key dinamis semacam ini.
 */

import { randomUUID } from 'node:crypto'
import type { RedisClientType } from 'redis'
import { identityKey } from '../utils/redisIdentity.js'

/** Umur klaim; hanya relevan saat pemilik mati (heartbeat yang memutus lebih dulu). */
export const UPSTREAM_OWNER_TTL_MS = 30_000
/** Umur heartbeat worker — sepanjang ini frame perangkat bisa tertahan setelah crash. */
export const WORKER_ALIVE_TTL_MS = 6_000
const WORKER_ALIVE_REFRESH_MS = 2_000
const WORKER_ALIVE_PREFIX = 'upstream_worker:'

/** Identitas proses API. pm2 memakai satu proses per worker, jadi pid cukup unik. */
export const WORKER_ID = `${process.pid}:${randomUUID().slice(0, 8)}`

/** Subset klien Redis yang dipakai — cukup untuk unit test dengan fake. */
export type OwnershipRedis = Pick<RedisClientType, 'eval' | 'set' | 'del'>

/**
 * Klaim atomik: ambil perangkat bila belum ada pemilik, perpanjang bila kita
 * pemiliknya, tolak bila pemilik lain masih hidup. EVAL diserialisasi Redis,
 * jadi dua worker tidak bisa sama-sama menang.
 */
const CLAIM_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then
  if redis.call('EXISTS', ARGV[3] .. owner) == 1 then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
-- Pemenang klaim menulis heartbeat-nya sendiri secara atomik: dua worker yang
-- boot bersamaan tidak boleh saling menganggap mati hanya karena heartbeat
-- interval belum sempat jalan.
redis.call('SET', ARGV[3] .. ARGV[1], '1', 'PX', ARGV[4])
return 1
`

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

/** Key klaim per perangkat — identifier mentah tidak masuk Redis (docs/28 D14). */
export function upstreamOwnerKey(deviceId: string): string {
  return identityKey('upstream_owner', deviceId)
}

/**
 * `true` bila worker ini boleh memproses frame perangkat tersebut. Gagal Redis
 * → `true` (fail-open, lihat catatan modul).
 */
export async function claimUpstreamFrame(
  redis: OwnershipRedis,
  deviceId: string,
  workerId: string = WORKER_ID,
  ttlMs: number = UPSTREAM_OWNER_TTL_MS
): Promise<boolean> {
  try {
    const result = await redis.eval(CLAIM_SCRIPT, {
      keys: [upstreamOwnerKey(deviceId)],
      arguments: [workerId, String(ttlMs), WORKER_ALIVE_PREFIX, String(WORKER_ALIVE_TTL_MS)],
    })
    return Number(result) === 1
  } catch {
    return true
  }
}

/** Lepas klaim perangkat milik worker ini (saat DISCONNECT). Best-effort. */
export async function releaseUpstreamOwner(
  redis: OwnershipRedis,
  deviceId: string,
  workerId: string = WORKER_ID
): Promise<void> {
  try {
    await redis.eval(RELEASE_SCRIPT, {
      keys: [upstreamOwnerKey(deviceId)],
      arguments: [workerId],
    })
  } catch {
    // best-effort: klaim akan kedaluwarsa sendiri
  }
}

let heartbeat: NodeJS.Timeout | null = null

/** Mulai heartbeat worker (idempoten). Timer tidak menahan proses keluar. */
export function startUpstreamLiveness(redis: OwnershipRedis, workerId: string = WORKER_ID): void {
  if (heartbeat) return
  const beat = (): void => {
    void redis.set(`${WORKER_ALIVE_PREFIX}${workerId}`, '1', { PX: WORKER_ALIVE_TTL_MS }).catch(() => {
      // Redis sementara tidak bisa ditulis: klaim fail-open, frame tetap jalan.
    })
  }
  beat()
  heartbeat = setInterval(beat, WORKER_ALIVE_REFRESH_MS)
  heartbeat.unref()
}

/**
 * Hentikan heartbeat dan hapus key liveness. Dipanggil saat graceful shutdown:
 * worker lain bisa langsung mengambil alih perangkat, bukan menunggu TTL.
 */
export async function stopUpstreamLiveness(
  redis: OwnershipRedis,
  workerId: string = WORKER_ID
): Promise<void> {
  if (heartbeat) {
    clearInterval(heartbeat)
    heartbeat = null
  }
  try {
    await redis.del(`${WORKER_ALIVE_PREFIX}${workerId}`)
  } catch {
    // best-effort: heartbeat akan kedaluwarsa sendiri
  }
}
