import { TransportOpCode, MainToTransportWorker, TransportWorkerToMain } from '@nyx/shared';
import {
  appendTransportChunk,
  takeTransportFrame,
  type TransportFrame,
} from '../lib/transportFrames';

let transport: WebTransport | null = null;
// Identitas koneksi yang sedang dipakai. `closed`/`ERROR` dari transport yang
// sudah digantikan (CONNECT kedua, fallback WSS) dulu diteruskan sebagai
// DISCONNECTED global, sehingga main thread menganggap koneksi AKTIF putus lalu
// retry instan dan akhirnya memaksa WSS padahal jaringan sehat.
let connectionGeneration = 0;
let controlStream: WebTransportBidirectionalStream | null = null;
let controlWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
let datagramWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;

// --- TRAFFIC COVER: CHAFFING ---
// [docs/35 Fase 3] Profil chaff dapat diubah runtime (visibility-aware):
// tab background berhenti mengirim chaff — chaff dari tab yang tidak dilihat
// justru mengkorelasikan "user membuka app" dengan lonjakan trafik, dan
// membakar kuota tanpa manfaat penyamaran.
const CHAFF_INTERVAL_MS = 3000;
const CHAFF_JITTER_MS = 500;
// Ukuran chaff ≤ MTU datagram QUIC (~1200B) agar tidak drop diam-diam.
const CHAFF_DATAGRAM_SIZE = 1000;
let isChaffingActive = false;

const chaffProfile = {
  enabled: true,
  intervalMs: CHAFF_INTERVAL_MS,
  jitterMs: CHAFF_JITTER_MS,
  sizeBytes: CHAFF_DATAGRAM_SIZE,
};

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function updateChaffProfile(input: { enabled?: boolean; intervalMs?: number; jitterMs?: number; sizeBytes?: number }) {
  if (typeof input.enabled === 'boolean') chaffProfile.enabled = input.enabled;
  chaffProfile.intervalMs = clampInt(input.intervalMs, 500, 60_000, chaffProfile.intervalMs);
  chaffProfile.jitterMs = clampInt(input.jitterMs, 0, 5_000, chaffProfile.jitterMs);
  // 1..1000 byte: 0 berarti "tidak mengirim apa pun" yang bukan chaff.
  chaffProfile.sizeBytes = clampInt(input.sizeBytes, 1, 1000, chaffProfile.sizeBytes);
}

// Serialisasi pengiriman frame (FIFO) tanpa delay buatan:
// pesan asli dikirim SEKETIKA, chaff dummy dikirim oleh loop interval.
let sendChain: Promise<void> = Promise.resolve();
let pendingSends = 0;

// Perbaikan #5: antrean fallback untuk frame gagal kirim (bukan chaff).
// Sebelumnya enqueueSend menelan error kirim — pesan user bisa hilang diam-diam
// saat transport tertutup di tengah pengiriman. Frame yang gagal kini disimpan
// dan di-flush ulang ke sendChain saat koneksi pulih (CONNECTED).
// Koneksi putus lebih awal (transport null) ditangani offlineQueue di
// transportClient.ts — di sini hanya error PENGIRIMAN yang di-re-queue.
const MAX_RETRY_QUEUE = 200;

// [docs/29 §5.6] Batas tunggu balasan HELLO kapabilitas. Sidecar lama tidak
// menjawab; setelah ini klien lanjut sebagai legacy (bukan error).
const CAPABILITY_HELLO_TIMEOUT_MS = 5000;
const retryQueue: { item: { opCode: number, payload: Uint8Array, useStream: boolean }, attempts: number }[] = [];
let flushingRetries = false;

const RETRYABLE_OPCODES = new Set<number>([
    TransportOpCode.CHAT_MESSAGE,
    TransportOpCode.KEY_SYNC,
    TransportOpCode.PRESENCE,
]);

function flushRetryQueue() {
    if (flushingRetries || retryQueue.length === 0) return;
    flushingRetries = true;
    // Salin & kosongkan antrean; jika flush ulang gagal lagi, item akan
    // masuk antrean lagi di catch (serahkan ke sendChain agar FIFO terjaga).
    const pending = retryQueue.splice(0, retryQueue.length);
    for (const entry of pending) {
        enqueueSend(entry.item, entry.attempts);
    }
    flushingRetries = false;
}

async function sendFrameItem(item: { opCode: number, payload: Uint8Array, useStream: boolean }) {
  if (!transport) return;
  if (item.useStream) {
    const stream = await transport.createUnidirectionalStream();
    const writer = stream.getWriter();
    const frame = new Uint8Array(5 + item.payload.length);
    frame[0] = item.opCode;
    new DataView(frame.buffer).setUint32(1, item.payload.length, false);
    frame.set(item.payload, 5);
    await writer.write(frame);
    await writer.close();
  } else if (datagramWriter) {
    const frame = new Uint8Array(5 + item.payload.length);
    frame[0] = item.opCode;
    new DataView(frame.buffer).setUint32(1, item.payload.length, false);
    frame.set(item.payload, 5);
    await datagramWriter.write(frame);
  }
}

function enqueueSend(item: { opCode: number, payload: Uint8Array, useStream: boolean }, attempts = 0) {
  pendingSends++;
  if (import.meta.env.DEV && pendingSends > 10) {
    console.debug(`[perf:transport] send chain depth ${pendingSends}`);
  }
  sendChain = sendChain
    .then(() => sendFrameItem(item))
    .catch((e) => {
      // Expected race saat koneksi baru saja tertutup (reconnect) — bukan error nyata
      console.debug("Transport: failed to send frame (connection closing):", e instanceof Error ? e.message : e);
      // Perbaikan #5: re-queue frame pesan user yang gagal kirim (maks 3 percobaan,
      // maks 200 frame agar memori worker tidak membengkak). Chaff sengaja dibuang:
      // dummy traffic yang hilang tidak berpengaruh.
      if (RETRYABLE_OPCODES.has(item.opCode) && attempts < 3) {
        if (retryQueue.length >= MAX_RETRY_QUEUE) retryQueue.shift();
        retryQueue.push({ item, attempts: attempts + 1 });
      }
    })
    .finally(() => { pendingSends--; });
}

async function chaffingLoop() {
    if (isChaffingActive) return;
    isChaffingActive = true;

    while (isChaffingActive) {
        if (!transport || !datagramWriter || !chaffProfile.enabled) {
            // Diam tanpa antre: saat profil hidup lagi, interval di-resample.
            await new Promise(r => setTimeout(r, 1000));
            continue;
        }

        // Generate encrypted-looking dummy data (traffic cover saat idle)
        const dummyPayload = new Uint8Array(chaffProfile.sizeBytes);
        self.crypto.getRandomValues(dummyPayload);
        enqueueSend({ opCode: TransportOpCode.CHAFF, payload: dummyPayload, useStream: false });

        // Wait for next interval with jitter
        const jitter = Math.floor(Math.random() * (chaffProfile.jitterMs * 2)) - chaffProfile.jitterMs;
        await new Promise(r => setTimeout(r, Math.max(500, chaffProfile.intervalMs + jitter)));
    }
}

function startChaffing() {
    chaffingLoop().catch(console.error);
}

function stopChaffing() {
    isChaffingActive = false;
}

async function initWebTransport(url: string, token: string, certificateHash?: string, deviceIdentity?: string) {
  const generation = ++connectionGeneration;
  /** Hanya koneksi terbaru yang boleh mengubah state di main thread. */
  const isCurrent = () => generation === connectionGeneration;
  // Handle lokal, BUKAN variabel global: sesudah `await`, `transport` bisa
  // sudah menunjuk koneksi yang lebih baru. Init lama tidak boleh memasang
  // writer/reader ke koneksi itu.
  let wt: WebTransport | null = null;
  const abandon = () => {
    try { wt?.close(); } catch { /* sudah tertutup */ }
  };
  try {
    const options: WebTransportOptions = {};
    if (certificateHash && certificateHash.trim()) {
      // Robust hash parsing: Remove colons/spaces and verify length
      const hex = certificateHash.replace(/[:\s]/g, '');
      if (hex.length === 64) { // SHA-256 is 32 bytes = 64 hex chars
        const match = hex.match(/.{1,2}/g);
        if (match) {
          const hashArray = new Uint8Array(match.map(byte => parseInt(byte, 16)));
          options.serverCertificateHashes = [{ algorithm: 'sha-256', value: hashArray }];
        }
      }
    }

    wt = new WebTransport(url, options);
    transport = wt;
    
    // Prevent "Uncaught (in promise)" error when connection is rejected
    wt.closed.then((info) => {
      if (!isCurrent()) return;
      stopChaffing();
      postMessage({ 
        type: 'DISCONNECTED', 
        reason: info?.reason || 'connection closed',
        generation,
      } satisfies TransportWorkerToMain);
    }).catch((err) => {
      if (!isCurrent()) return;
      stopChaffing();
      postMessage({ 
        type: 'DISCONNECTED', 
        reason: err?.message || 'connection error',
        generation,
      } satisfies TransportWorkerToMain);
    });

    await wt.ready;
    if (!isCurrent()) { abandon(); return; }
    
    // Auth stream
    const stream = await wt.createBidirectionalStream();
    if (!isCurrent()) { abandon(); return; }
    controlStream = stream;
    controlWriter = stream.writable.getWriter();
    datagramWriter = wt.datagrams.writable.getWriter();
    
    // Auth Payload: Combine JWT Token and Device Identity Metadata
    let parsedIdentity: unknown = null;
    if (deviceIdentity) {
      try { parsedIdentity = JSON.parse(deviceIdentity); } catch (_e) { parsedIdentity = null; }
    }
    const authData = JSON.stringify({ token, identity: parsedIdentity });
    const authBytes = new TextEncoder().encode(authData);
    
    // Simple framing: OP_CODE (0x00 for auth) + length + authData
    const authFrame = new Uint8Array(1 + 4 + authBytes.length);
    authFrame[0] = 0x00;
    const view = new DataView(authFrame.buffer);
    view.setUint32(1, authBytes.length, false); // Big endian
    authFrame.set(authBytes, 5);
    
    await controlWriter.write(authFrame);
    if (!isCurrent()) { abandon(); return; }

    // Koneksi bisa sudah digantikan saat `await` di atas berjalan; jangan
    // menyalakan state koneksi yang bukan milik generasi ini.
    postMessage({ type: 'CONNECTED', generation } satisfies TransportWorkerToMain);
    startChaffing();
    // Perbaikan #5: kirim ulang frame pesan user yang gagal terkirim pada
    // koneksi sebelumnya (maks 3 percobaan per frame, dilihat enqueueSend).
    flushRetryQueue();

    // Start reading streams
    readIncomingStreams(wt.incomingUnidirectionalStreams).catch(console.error);
    readIncomingBidirectionalStreams(wt.incomingBidirectionalStreams).catch(console.error);
    readIncomingDatagrams(wt.datagrams.readable).catch(console.error);
    
  } catch (error: unknown) {
    if (!isCurrent()) return;
    const msg = error instanceof Error ? error.message : 'Connection failed';
    postMessage({ type: 'ERROR', error: msg, generation } satisfies TransportWorkerToMain);
  }
}

async function readIncomingStreams(readable: ReadableStream<ReadableStream<Uint8Array>>) {
  const reader = readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        readSingleStream(value).catch(console.error);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function readIncomingBidirectionalStreams(readable: ReadableStream<WebTransportBidirectionalStream>) {
  const reader = readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        handleBidirectionalStream(value).catch(console.error);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function handleBidirectionalStream(stream: WebTransportBidirectionalStream) {
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  let buffer: Uint8Array = new Uint8Array(0);

  try {
    // [AUDIT fragmented frames] Baca sampai stream selesai, bukan satu chunk:
    // server menulis balasan HELLO lalu ACK pada stream yang sama, dan byte
    // stream boleh terpecah/tergabung. Lihat `lib/transportFrames.ts`.
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer = appendTransportChunk(buffer, value);

      while (true) {
        const { frame, rest } = takeTransportFrame(buffer);
        if (!frame) break;
        postFrame(frame);
        if (frame.opCode === TransportOpCode.HANDSHAKE) {
          // Balasan ACK untuk handshake, seperti perilaku lama, tetapi baru
          // dikirim setelah frame lengkap terbaca.
          await writer.write(new Uint8Array([TransportOpCode.ACK, 0, 0, 0, 0]));
        }
        buffer = rest;
      }
    }
  } finally {
    await writer.close();
    reader.releaseLock();
  }
}

async function readSingleStream(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let buffer: Uint8Array = new Uint8Array(0);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) buffer = appendTransportChunk(buffer, value);
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  while (true) {
    const { frame, rest } = takeTransportFrame(buffer);
    if (!frame) break;
    postFrame(frame);
    buffer = rest;
  }
}

async function readIncomingDatagrams(readable: ReadableStream<Uint8Array>) {
  const reader = readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        // Satu datagram cacat/oversized tidak boleh mematikan seluruh jalur
        // datagram sampai reconnect. Frame yang valid sesudahnya tetap diproses.
        try {
          processChunk(value);
        } catch (error) {
          console.warn('[transport] datagram ditolak', error);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function postFrame(frame: TransportFrame) {
  postMessage({
    type: 'DATA_RECEIVED',
    opCode: frame.opCode as TransportOpCode,
    payload: frame.payload,
  } satisfies TransportWorkerToMain, [frame.payload.buffer as ArrayBuffer]);
}

function processChunk(chunk: Uint8Array) {
  let buffer = chunk;
  while (true) {
    const { frame, rest } = takeTransportFrame(buffer);
    if (!frame) return;
    postFrame(frame);
    buffer = rest;
  }
}

self.onmessage = async (event: MessageEvent<MainToTransportWorker>) => {
  const data = event.data;
  switch (data.type) {
    case 'CONNECT':
      // Cleanup previous connection if any. Naikkan generation SEBELUM close
      // agar event `closed` dari koneksi lama tidak pernah dilaporkan sebagai
      // disconnect koneksi baru.
      if (transport) {
        connectionGeneration++;
        try { transport.close(); } catch (e) {}
        transport = null;
      }
      await initWebTransport(data.url, data.token, data.certificateHash, data.deviceIdentity);
      break;
    case 'CHAFF_CONFIG':
      updateChaffProfile(data);
      break;
    case 'DISCONNECT':
      // Naikkan generation DULU: init yang masih berjalan dan handler `closed`
      // dari transport lama tidak boleh melapor setelah kita menutupnya.
      {
        const generation = ++connectionGeneration;
        if (transport) {
          stopChaffing();
          if (datagramWriter) {
            try { datagramWriter.releaseLock(); } catch (e) {}
            datagramWriter = null;
          }
          transport.close();
          transport = null;
          postMessage({
            type: 'DISCONNECTED',
            reason: 'client closed',
            generation,
          } satisfies TransportWorkerToMain);
        }
      }
      break;
    case 'SEND_STREAM':
      if (transport) {
        enqueueSend({ opCode: data.opCode, payload: data.payload, useStream: true });
      }
      break;
    case 'SEND_DATAGRAM':
      if (transport) {
        enqueueSend({ opCode: data.opCode, payload: data.payload, useStream: false });
      }
      break;
    case 'CAPABILITY_HELLO':
      // [docs/29 §5.6] HELLO dikirim di stream BIDI supaya balasan sidecar
      // (irisan kapabilitas) bisa dibaca di stream yang sama. Balasannya
      // diteruskan sebagai DATA_RECEIVED dengan opcode HELLO (0x0B) dan
      // ditangani jalur routeOpCode yang sama dengan frame masuk lainnya.
      if (transport) {
        try {
          const stream = await transport.createBidirectionalStream();
          const writer = stream.writable.getWriter();
          const reader = stream.readable.getReader();

          const frame = new Uint8Array(5 + data.payload.length);
          frame[0] = TransportOpCode.HELLO;
          new DataView(frame.buffer).setUint32(1, data.payload.length, false);
          frame.set(data.payload, 5);

          await writer.write(frame);
          // `close()` bisa ditolak STOP_SENDING kalau sidecar sudah menutup sisi
          // bacanya setelah membaca frame (ia membalas lalu berhenti membaca).
          // Itu bukan kegagalan kirim: balasan tetap dibaca di bawah, dan tanpa
          // toleransi ini negosiasi jatuh ke mode legacy.
          await writer.close().catch(() => undefined);

          const timeout = new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), CAPABILITY_HELLO_TIMEOUT_MS)
          );
          const readReply = (async () => {
            const { value, done } = await reader.read();
            return done || !value ? null : value;
          })();

          const reply = await Promise.race([readReply, timeout]);
          if (reply && reply.length >= 5) {
            const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
            const replyOpCode = reply[0] as TransportOpCode;
            const replyLength = view.getUint32(1, false);
            if (reply.length >= 5 + replyLength) {
              const payload = new Uint8Array(reply.subarray(5, 5 + replyLength));
              postMessage(
                { type: 'DATA_RECEIVED', opCode: replyOpCode, payload } satisfies TransportWorkerToMain,
                [payload.buffer]
              );
            }
          }
        } catch (e) {
          // Bukan fatal: timer di transportClient.ts akan menandai mode legacy.
          console.debug('Transport: HELLO kapabilitas gagal dikirim:', e instanceof Error ? e.message : e);
        }
      }
      break;
    case 'START_HANDSHAKE':
      if (transport) {
        let stream: WebTransportBidirectionalStream | null = null;
        try {
          stream = await transport.createBidirectionalStream();
          const writer = stream.writable.getWriter();
          const reader = stream.readable.getReader();
          
          const frame = new Uint8Array(5 + data.payload.length);
          frame[0] = TransportOpCode.HANDSHAKE;
          const view = new DataView(frame.buffer);
          view.setUint32(1, data.payload.length, false);
          frame.set(data.payload, 5);
          
          await writer.write(frame);
          await writer.close();
          
          // Timeout & Retry Logic (5 seconds)
          const timeoutPromise = new Promise<never>((_, reject) => 
            setTimeout(() => reject(new Error('Handshake timeout')), 5000)
          );
          
          const readPromise = (async () => {
            const { value, done } = await reader.read();
            if (done || !value) throw new Error('Stream closed prematurely');
            
            // Check for ACK OpCode
            if (value[0] === TransportOpCode.ACK || value[0] === TransportOpCode.HANDSHAKE) {
                return true;
            }
            throw new Error('Invalid handshake response');
          })();
          
          await Promise.race([readPromise, timeoutPromise]);
          
          postMessage({ type: 'HANDSHAKE_COMPLETED', success: true } satisfies TransportWorkerToMain);
          
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : 'Handshake failed';
          console.error("Handshake failed:", e);
          postMessage({ 
            type: 'HANDSHAKE_COMPLETED', 
            success: false, 
            error: msg 
          } satisfies TransportWorkerToMain);
        } finally {
            // Reader cleanup is handled by GC or explicit release if needed
        }
      }
      break;
  }
};
