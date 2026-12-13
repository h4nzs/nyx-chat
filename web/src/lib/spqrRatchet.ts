// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const SPQR_OK = 0;
export const SPQR_ERR_CRATE = 1;
export const SPQR_ERR_ARGS = 3;
export const SPQR_ERR_ENTROPY = 4;
export const SPQR_VERSION_NEGOTIATING = 100;

export const SPQR_MAX_ENTROPY_BYTES = 4096;
export const SPQR_SCRATCH_BYTES = 256 * 1024;

export type SpqrVersion = 'V0' | 'V1';
export type SpqrDirection = 'A2B' | 'B2A';
export type SpqrVersionStatus = SpqrVersion | 'NEGOTIATING';

export class SpqrError extends Error {
  constructor(
    public readonly code: number,
    message: string
  ) {
    super(message);
    this.name = 'SpqrError';
  }
}

const describeCode = (code: number): string => {
  switch (code) {
    case SPQR_ERR_CRATE:
      return 'spqr: state/pesan tidak bisa diproses (StateDecode/ChainNotAvailable/dll)';
    case SPQR_ERR_ARGS:
      return 'spqr: argumen tidak sah (panjang di luar batas)';
    case SPQR_ERR_ENTROPY:
      return 'spqr: entropi host habis/tidak disuntik';
    default:
      return `spqr: kode hasil tak dikenal (${code})`;
  }
};

interface SpqrExports {
  memory: WebAssembly.Memory;
  spqr_in_ptr(): number;
  spqr_out_ptr(): number;
  spqr_out_len(): number;
  spqr_seed_entropy(length: number): number;
  spqr_empty_state(): number;
  spqr_current_version(length: number): number;
  spqr_initial_state(authKeyLen: number, direction: number, version: number, minVersion: number): number;
  spqr_send(stateLen: number, entropyLen: number): number;
  spqr_recv(stateLen: number, msgLen: number): number;
}

export interface SpqrRatchet {
  emptyState(): Uint8Array;
  currentVersion(state: Uint8Array): SpqrVersionStatus;
  initialState(input: {
    authKey: Uint8Array;
    direction: SpqrDirection;
    version?: SpqrVersion;
    minVersion?: SpqrVersion;
  }): Uint8Array;
  send(state: Uint8Array): { state: Uint8Array; msg: Uint8Array; key: Uint8Array | null };
  recv(state: Uint8Array, msg: Uint8Array): { state: Uint8Array; key: Uint8Array | null };
  readonly entropyBytes: number;
}

const DIRECTION_CODE: Record<SpqrDirection, number> = { A2B: 0, B2A: 1 };
const VERSION_CODE: Record<SpqrVersion, number> = { V0: 0, V1: 1 };

function defaultRandomBytes(length: number): Uint8Array {
  const globalCrypto = globalThis.crypto as Crypto | undefined;
  if (!globalCrypto || typeof globalCrypto.getRandomValues !== 'function') {
    throw new SpqrError(SPQR_ERR_ENTROPY, 'spqr: crypto.getRandomValues tidak tersedia');
  }
  return globalCrypto.getRandomValues(new Uint8Array(length));
}

function readFramed(buffer: Uint8Array, offset: number): { bytes: Uint8Array; next: number } {
  const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 4);
  const length = view.getUint32(0, false);
  const start = offset + 4;
  const end = start + length;
  if (end > buffer.length) throw new SpqrError(SPQR_ERR_CRATE, 'spqr: framing output rusak');
  return { bytes: buffer.slice(start, end), next: end };
}

function readOptionalKey(buffer: Uint8Array, offset: number): { key: Uint8Array | null; next: number } {
  const present = buffer[offset] ?? 0;
  const { bytes, next } = readFramed(buffer, offset + 1);
  return { key: present === 1 ? bytes : null, next };
}

export function instantiateSpqrRatchet(
  bytes: Uint8Array<ArrayBuffer>,
  options: { randomBytes?: (length: number) => Uint8Array; entropyBytes?: number } = {}
): SpqrRatchet {
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length > 0) {
    throw new SpqrError(SPQR_ERR_ARGS, `spqr: modul WASM punya ${imports.length} import (diharapkan 0)`);
  }

  const instance = new WebAssembly.Instance(module, {});
  const wasm = instance.exports as unknown as SpqrExports;
  const memory = wasm.memory;
  if (!memory) throw new SpqrError(SPQR_ERR_ARGS, 'spqr: modul tidak mengekspor memory');

  const entropyBytes = options.entropyBytes ?? 128;
  const randomBytes = options.randomBytes ?? defaultRandomBytes;

  const inputView = () => {
    const ptr = wasm.spqr_in_ptr();
    return new Uint8Array(memory.buffer, ptr, SPQR_SCRATCH_BYTES);
  };
  const outputBytes = () => {
    const ptr = wasm.spqr_out_ptr();
    const length = wasm.spqr_out_len();
    return new Uint8Array(memory.buffer, ptr, length).slice();
  };

  const writeInput = (bytes: Uint8Array, offset = 0) => {
    if (bytes.length + offset > SPQR_SCRATCH_BYTES) {
      throw new SpqrError(SPQR_ERR_ARGS, 'spqr: input melebihi scratch buffer');
    }
    inputView().set(bytes, offset);
  };

  const seedEntropy = (length: number) => {
    if (length <= 0 || length > SPQR_MAX_ENTROPY_BYTES) {
      throw new SpqrError(SPQR_ERR_ARGS, 'spqr: panjang entropi di luar batas');
    }
    const seed = randomBytes(length);
    if (seed.length !== length) throw new SpqrError(SPQR_ERR_ENTROPY, 'spqr: sumber entropi mengembalikan panjang salah');
    writeInput(seed);
    const code = wasm.spqr_seed_entropy(length);
    if (code !== SPQR_OK) throw new SpqrError(code, describeCode(code));
  };

  const expect = (code: number) => {
    if (code !== SPQR_OK) throw new SpqrError(code, describeCode(code));
    return outputBytes();
  };

  return {
    entropyBytes,

    emptyState() {
      return expect(wasm.spqr_empty_state());
    },

    currentVersion(state) {
      writeInput(state);
      const raw = expect(wasm.spqr_current_version(state.length));
      const code = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
      if (code === SPQR_VERSION_NEGOTIATING) return 'NEGOTIATING';
      return code === 1 ? 'V1' : 'V0';
    },

    initialState({ authKey, direction, version = 'V1', minVersion = 'V1' }) {
      writeInput(authKey);
      return expect(
        wasm.spqr_initial_state(authKey.length, DIRECTION_CODE[direction], VERSION_CODE[version], VERSION_CODE[minVersion])
      );
    },

    send(state) {
      seedEntropy(entropyBytes);
      writeInput(state);
      const raw = expect(wasm.spqr_send(state.length, entropyBytes));

      const stateFrame = readFramed(raw, 0);
      const msgFrame = readFramed(raw, stateFrame.next);
      const { key } = readOptionalKey(raw, msgFrame.next);
      return { state: stateFrame.bytes, msg: msgFrame.bytes, key };
    },

    recv(state, msg) {
      writeInput(state);
      writeInput(msg, state.length);
      const raw = expect(wasm.spqr_recv(state.length, msg.length));

      const stateFrame = readFramed(raw, 0);
      const { key } = readOptionalKey(raw, stateFrame.next);
      return { state: stateFrame.bytes, key };
    },
  };
}
