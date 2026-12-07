/**
 * [AUDIT fragmented frames] Pemecah frame WebTransport.
 *
 * Stream WebTransport adalah byte stream, bukan message stream: satu `read()`
 * bisa berisi separuh frame, beberapa frame, atau satu frame utuh. Pemecah ini
 * menyimpan sisa byte agar frame yang terfragmentasi tidak hilang dan frame
 * yang tergabung tidak hanya membuang yang pertama.
 */

export interface TransportFrame {
  opCode: number;
  payload: Uint8Array;
}

export interface FrameSlice {
  frame: TransportFrame | null;
  rest: Uint8Array;
}

/** Batas aman frame transport; frame normal jauh di bawah ini (≤32 KB). */
export const MAX_TRANSPORT_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * Ambil satu frame lengkap dari awal buffer.
 * `frame` null berarti buffer belum memuat header+payload lengkap; `rest`
 * adalah buffer yang harus disimpan untuk pembacaan berikutnya.
 */
export function takeTransportFrame(buffer: Uint8Array): FrameSlice {
  if (buffer.length < 5) return { frame: null, rest: buffer };

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const length = view.getUint32(1, false);
  if (length > MAX_TRANSPORT_FRAME_BYTES) {
    throw new Error(`Frame transport terlalu besar: ${length} byte`);
  }

  const total = 5 + length;
  if (buffer.length < total) return { frame: null, rest: buffer };

  return {
    // Salin payload: `rest` boleh menunjuk buffer asli tanpa menahan frame.
    frame: { opCode: buffer[0]!, payload: buffer.slice(5, total) },
    rest: buffer.subarray(total),
  };
}

/** Gabungkan chunk baru ke sisa buffer tanpa memutasi keduanya. */
export function appendTransportChunk(buffer: Uint8Array, chunk: Uint8Array): Uint8Array {
  if (buffer.length === 0) return chunk;
  const merged = new Uint8Array(buffer.length + chunk.length);
  merged.set(buffer, 0);
  merged.set(chunk, buffer.length);
  return merged;
}
