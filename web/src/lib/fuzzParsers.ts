// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import {
  BACKUP_SALT_BYTES,
  BackupFormatError,
  BackupFrameType,
  readBackupHeader,
  parseBackupArchive,
  unpadBackupPayload,
  type BackupCryptoBackend,
  type BackupFrameOutput,
} from './backupFormat';
import {
  BACKUP_TABLE_FRAME_TYPE,
  readBackupChunk,
  type BackupValueCodec,
} from './backupPayload';
import { parseTransportHello } from '@nyx/shared';

export class FuzzRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  next(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x;
  }

  below(maxExclusive: number): number {
    return maxExclusive <= 0 ? 0 : this.next() % maxExclusive;
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.next() & 0xff;
    return out;
  }
}

function seedArchiveHeader(): Uint8Array {
  const out = new Uint8Array(32);
  out[0] = 0x4e;
  out[1] = 0x59;
  out[2] = 0x58;
  out[3] = 0x42;
  out[4] = 1;
  out[6] = 0;
  out[7] = 2;
  for (let i = 8; i < 8 + BACKUP_SALT_BYTES; i++) out[i] = (i * 7) & 0xff;
  return out;
}

function seedFrameBytes(): Uint8Array {
  const out = new Uint8Array(32 + 1 + 4 + 24 + 4 + 16);
  out.set(seedArchiveHeader(), 0);
  let offset = 32;
  out[offset] = BACKUP_TABLE_FRAME_TYPE['messages']!;
  offset += 5;
  offset += 24;
  const view = new DataView(out.buffer);
  view.setUint32(offset, 16, false);
  return out;
}

export const FUZZ_SEEDS: ReadonlyArray<Uint8Array> = [
  new Uint8Array(0),
  seedArchiveHeader(),
  seedFrameBytes(),
  new TextEncoder().encode('{"v":1,"caps":["hello-v1"]}'),
  new TextEncoder().encode('{"v":1,"caps":[]}'),
];

export function mutateBytes(rng: FuzzRng, input: Uint8Array): Uint8Array {
  const out = input.slice();
  const strategy = rng.below(8);

  switch (strategy) {
    case 0: {
      if (out.length === 0) return out;
      const at = rng.below(out.length);
      out[at] = (out[at]! ^ (1 << rng.below(8))) & 0xff;
      return out;
    }
    case 1: {
      if (out.length === 0) return out;
      out[rng.below(out.length)] = rng.next() & 0xff;
      return out;
    }
    case 2: {
      return out.slice(0, rng.below(out.length + 1));
    }
    case 3: {
      const extra = rng.bytes(1 + rng.below(64));
      const merged = new Uint8Array(out.length + extra.length);
      merged.set(out, 0);
      merged.set(extra, out.length);
      return merged;
    }
    case 4: {
      if (out.length === 0) return out;
      const start = rng.below(out.length);
      const end = Math.min(out.length, start + 1 + rng.below(32));
      const piece = out.slice(start, end);
      const merged = new Uint8Array(out.length + piece.length);
      merged.set(out.slice(0, start), 0);
      merged.set(piece, start);
      merged.set(out.slice(start), start + piece.length);
      return merged;
    }
    case 5: {
      return rng.bytes(rng.below(96));
    }
    case 6: {
      if (out.length < 2) return out;
      const cut = rng.below(out.length);
      return Uint8Array.from([...out.slice(cut), ...out.slice(0, cut)]);
    }
    default: {
      if (out.length === 0) return out;
      const start = rng.below(out.length);
      const len = 1 + rng.below(Math.max(1, out.length - start));
      out.fill(0, start, start + len);
      return out;
    }
  }
}

export function makeFuzzCrypto(rng: FuzzRng): BackupCryptoBackend {
  return {
    randomBytes: (length) => rng.bytes(length),
    aeadSeal: () => rng.bytes(16),
    aeadOpen: ({ ciphertext }) => {
      if (rng.below(4) !== 0) return null;
      return rng.bytes(rng.below(1 + (ciphertext.length % 97)));
    },
  };
}

export const identityCodec: BackupValueCodec = {
  encodeBytes: (bytes) => Array.from(bytes).join(','),
  decodeBytes: (text) => Uint8Array.from(text.length === 0 ? [] : text.split(',').map((n) => Number(n) & 0xff)),
};

export interface FuzzCrash {
  target: string;
  seed: number;
  iteration: number;
  inputHex: string;
  inputLength: number;
  errorName: string;
  errorMessage: string;
}

export interface FuzzTargetReport {
  name: string;
  iterations: number;
  crashes: FuzzCrash[];
}

export interface FuzzReport {
  seed: number;
  iterationsPerTarget: number;
  ms: number;
  targets: FuzzTargetReport[];
  totalCrashes: number;
}

export interface FuzzOptions {
  seed?: number;
  iterations?: number;
  seconds?: number;
  progressEvery?: number;
}

function toHex(bytes: Uint8Array, maxBytes = 256): string {
  const slice = bytes.slice(0, maxBytes);
  let out = '';
  for (const byte of slice) out += byte.toString(16).padStart(2, '0');
  return out + (bytes.length > maxBytes ? `…(+${bytes.length - maxBytes}B)` : '');
}

function asHex(value: unknown): string {
  if (value instanceof Uint8Array) return toHex(value);
  if (typeof value === 'string') return value.slice(0, 512);
  return String(value).slice(0, 512);
}

export interface FuzzTarget {
  name: string;
  run(input: Uint8Array, rng: FuzzRng): void;
}

function assertOnlyBackupFormatError(target: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof BackupFormatError) return;
    throw new Error(
      `[${target}] melempar ${(error as Error)?.name ?? typeof error}: ${(error as Error)?.message ?? ''}`,
      { cause: error }
    );
  }
}

export const FUZZ_TARGETS: ReadonlyArray<FuzzTarget> = [
  {
    name: 'parseTransportHello',
    run: (input) => {
      const fromBytes = parseTransportHello(input);
      const text = new TextDecoder().decode(input);
      const fromText = parseTransportHello(text);
      for (const parsed of [fromBytes, fromText]) {
        if (parsed === null) continue;
        if (!Number.isInteger(parsed.v) || parsed.v < 1 || parsed.v > 65535) {
          throw new Error(`hello.v di luar batas: ${String(parsed.v)}`);
        }
        if (!Array.isArray(parsed.caps) || parsed.caps.length > 32) {
          throw new Error(`hello.caps tidak sah: ${JSON.stringify(parsed.caps).slice(0, 80)}`);
        }
        if (parsed.caps.some((cap) => typeof cap !== 'string' || cap.length === 0 || cap.length > 64)) {
          throw new Error(`hello cap tidak sah: ${JSON.stringify(parsed.caps).slice(0, 80)}`);
        }
      }
    },
  },
  {
    name: 'readBackupHeader',
    run: (input) =>
      assertOnlyBackupFormatError('readBackupHeader', () => {
        const header = readBackupHeader(input);
        if (header.salt.length !== BACKUP_SALT_BYTES) throw new Error(`salt ${header.salt.length} byte`);
        if (header.frameCount < 1) throw new Error(`frameCount ${header.frameCount}`);
        if (header.formatVersion !== 1) throw new Error(`formatVersion ${header.formatVersion}`);
      }),
  },
  {
    name: 'unpadBackupPayload',
    run: (input) =>
      assertOnlyBackupFormatError('unpadBackupPayload', () => {
        const payload = unpadBackupPayload(input);
        if (payload.length > input.length) throw new Error('payload lebih panjang dari input');
      }),
  },
  {
    name: 'parseBackupArchive',
    run: (input, rng) => {
      const key = new Uint8Array(32);
      const crypto = makeFuzzCrypto(rng);
      assertOnlyBackupFormatError('parseBackupArchive', () => {
        const parsed = parseBackupArchive(input, key, crypto);
        const known = new Set<number>(Object.values(BackupFrameType) as number[]);
        for (const frame of parsed.frames) {
          if (!known.has(frame.type)) throw new Error(`tipe frame tidak dikenal: ${String(frame.type)}`);
        }
        if (parsed.formatVersion !== 1) throw new Error(`formatVersion ${parsed.formatVersion}`);
        if (parsed.salt.length !== BACKUP_SALT_BYTES) throw new Error(`salt ${parsed.salt.length} byte`);
      });
    },
  },
  {
    name: 'readBackupChunk',
    run: (input) => {
      const frame: BackupFrameOutput = {
        type: BACKUP_TABLE_FRAME_TYPE['messages']!,
        payload: input,
      };
      assertOnlyBackupFormatError('readBackupChunk', () => {
        readBackupChunk(frame, identityCodec);
      });
    },
  },
];

export function runParserFuzz(
  options: FuzzOptions = {},
  targetsOverride?: ReadonlyArray<FuzzTarget>
): FuzzReport {
  const targetList = targetsOverride ?? FUZZ_TARGETS;
  const seed = options.seed ?? 0x1f2e3d4c;
  const seconds = options.seconds ?? 0;
  const iterations = Math.max(1, options.iterations ?? 3000);
  const started = Date.now();
  const targets: FuzzTargetReport[] = [];
  const perTargetMs = seconds > 0 ? (seconds * 1000) / targetList.length : Number.POSITIVE_INFINITY;

  for (const target of targetList) {
    const report: FuzzTargetReport = { name: target.name, iterations: 0, crashes: [] };
    const deadline = Date.now() + perTargetMs;

    const limit = seconds > 0 ? Number.POSITIVE_INFINITY : iterations;
    for (let i = 0; i < limit; i++) {
      if (seconds > 0 && Date.now() >= deadline) break;
      report.iterations = i + 1;

      const iterationSeed = (seed + Math.imul(i + 1, 0x9e3779b1)) >>> 0;
      const rng = new FuzzRng(iterationSeed);
      const seedBytes = FUZZ_SEEDS[i % FUZZ_SEEDS.length]!;
      const input = rng.below(2) === 0 ? mutateBytes(rng, seedBytes) : rng.bytes(rng.below(96));

      try {
        target.run(input, rng);
      } catch (error) {
        report.crashes.push({
          target: target.name,
          seed: iterationSeed,
          iteration: i,
          inputHex: asHex(input),
          inputLength: input.length,
          errorName: (error as Error)?.name ?? typeof error,
          errorMessage: (error as Error)?.message ?? String(error),
        });
        break;
      }

      if (options.progressEvery && i > 0 && i % options.progressEvery === 0) {
        console.log(`[fuzz] ${target.name}: ${i} iterasi, ${report.crashes.length} temuan`);
      }
    }

    targets.push(report);
  }

  const totalCrashes = targets.reduce((sum, t) => sum + t.crashes.length, 0);
  return {
    seed,
    iterationsPerTarget: Math.min(...targets.map((t) => t.iterations)),
    ms: Date.now() - started,
    targets,
    totalCrashes,
  };
}

export function formatFuzzReport(report: FuzzReport): string {
  const lines = [
    `[fuzz] parsers: ${report.iterationsPerTarget} iterasi/target dalam ${report.ms} ms (seed 0x${report.seed.toString(16)})`,
  ];
  for (const target of report.targets) {
    lines.push(`  - ${target.name}: ${target.iterations} iterasi, ${target.crashes.length} temuan`);
    for (const crash of target.crashes) {
      lines.push(
        `      ✖ seed=0x${crash.seed.toString(16)} iter=${crash.iteration} ${crash.errorName}: ${crash.errorMessage}\n        input(${crash.inputLength}B)=${crash.inputHex || '(kosong)'}`
      );
    }
  }
  return lines.join('\n');
}
