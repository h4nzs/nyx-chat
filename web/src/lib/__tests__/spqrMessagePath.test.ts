// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import sodium from 'libsodium-wrappers';

import { buildSpqrHeader, decodeSpqrFrames, parseSpqrHeader, type SpqrDrHeader } from '../spqrWire';
import { initSpqrSession, spqrRecvStep, spqrSendStep } from '../spqrSession';
import { instantiateSpqrRatchet, type SpqrRatchet } from '../spqrRatchet';

const WASM_PATH = resolve(process.cwd(), '../packages/spqr-wasm/dist/spqr.wasm');
const HAS_WASM = existsSync(WASM_PATH);
const AUTH_KEY = new Uint8Array(32).fill(0x5a);

function seededRandomBytes(seed: number): (length: number) => Uint8Array {
  let state = seed >>> 0 || 0x12345678;
  return (length: number) =>
    Uint8Array.from({ length }, () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state & 0xff;
    });
}

interface WireMessage {
  header: SpqrDrHeader;
  ciphertext: Uint8Array;
  sealedPlaintext: string;
  mk: Uint8Array;
}

interface PathClient {
  name: string;
  ratchet: SpqrRatchet;
  braidState: Uint8Array | null;
}

function makeClient(
  name: string,
  direction: 'A2B' | 'B2A',
  seed: number,
  options: { withBraidRoot?: boolean } = {}
): PathClient {
  const ratchet = instantiateSpqrRatchet(new Uint8Array(readFileSync(WASM_PATH)), {
    randomBytes: seededRandomBytes(seed),
  });
  return {
    name,
    ratchet,
    braidState: options.withBraidRoot === false
      ? null
      : initSpqrSession(ratchet, { authKey: AUTH_KEY, direction }),
  };
}

async function sendMessage(client: PathClient, text: string): Promise<WireMessage> {
  const sealedPlaintext = JSON.stringify({ content: text });
  if (!client.braidState) throw new Error('SPQR: this session has no braid root');

  const step = spqrSendStep(client.ratchet, client.braidState);
  client.braidState = step.state;
  const header = buildSpqrHeader({ frames: step.frames });
  const { ciphertext } = sealWith(step.key, sealedPlaintext);
  return { header, ciphertext, sealedPlaintext, mk: step.key };
}

function receiveMessage(client: PathClient, message: WireMessage): string {
  const header = parseSpqrHeader(message.header);
  if (!header) throw new Error('test: the header is not v2');
  if (!client.braidState) throw new Error('test: client without a braid root');
  const step = spqrRecvStep(client.ratchet, {
    state: client.braidState,
    frames: decodeSpqrFrames(header),
  });
  client.braidState = step.state;
  if (!step.key) throw new Error('test: frame chain without a message key');
  return openWith(step.key, message.ciphertext);
}

function utf8(text: string): Uint8Array {
  return Uint8Array.from(new TextEncoder().encode(text));
}

function sealWith(key: Uint8Array, plaintext: string): { ciphertext: Uint8Array; nonce: Uint8Array } {
  const nonce = sodium.randombytes_buf(24);
  const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    utf8(plaintext),
    null,
    null,
    nonce,
    key
  );
  const combined = new Uint8Array(nonce.length + encrypted.length);
  combined.set(nonce);
  combined.set(encrypted, nonce.length);
  return { ciphertext: combined, nonce };
}

function openWith(key: Uint8Array, ciphertext: Uint8Array): string {
  const nonce = ciphertext.slice(0, 24);
  const body = ciphertext.slice(24);
  const plain = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, body, null, nonce, key);
  if (!plain) throw new Error('test: AEAD failed to open');
  return sodium.to_string(plain);
}

const withSkip = HAS_WASM ? describe : describe.skip;
if (!HAS_WASM) {
  describe('artefak spqr.wasm', () => {
    it('packages/spqr-wasm/dist/spqr.wasm must exist — the v2 crypto suite must not be skipped silently', () => {
      expect(HAS_WASM).toBe(true);
    });
  });
}

beforeAll(async () => {
  await sodium.ready;
});

withSkip('SPQR v2 message path: wire + braid (real module & WASM)', () => {
  it('both directions use the v2 header and can open each other\'s messages', async () => {
    const alice = makeClient('alice', 'A2B', 0xa11ce);
    const bob = makeClient('bob', 'B2A', 0xb0b);

    const a1 = await sendMessage(alice, 'halo');
    const header = parseSpqrHeader(a1.header);
    expect(header).not.toBeNull();
    expect(header!.v).toBe(2);
    expect(header!.b.length).toBeGreaterThan(0);
    expect('kemPk' in a1.header).toBe(false);
    expect('n' in a1.header).toBe(false);
    expect('pn' in a1.header).toBe(false);

    const bobRead = receiveMessage(bob, a1);
    expect(JSON.parse(bobRead)).toMatchObject({ content: 'halo' });

    const b1 = await sendMessage(bob, 'reply');
    expect(receiveMessage(alice, b1)).toBe(b1.sealedPlaintext);
    const a2 = await sendMessage(alice, 'third');
    expect(JSON.parse(receiveMessage(bob, a2))).toMatchObject({ content: 'third' });

    expect(a1.ciphertext.length).toBe(24 + utf8(a1.sealedPlaintext).length + 16);
  });

  it('a session without a braid root fails visibly, not a v1 fallback', async () => {
    const legacy = makeClient('legacy', 'A2B', 0xfeed, { withBraidRoot: false });
    expect(legacy.braidState).toBeNull();
    await expect(sendMessage(legacy, 'old session')).rejects.toThrow(/braid root/);
  });
});

describe('message path source guard (utils/crypto.ts + worker + proxy)', () => {
  const cryptoSource = readFileSync(resolve(process.cwd(), 'src/utils/crypto.ts'), 'utf8');
  const workerSource = readFileSync(resolve(process.cwd(), 'src/workers/crypto.worker.ts'), 'utf8');
  const proxySource = readFileSync(resolve(process.cwd(), 'src/lib/crypto-worker-proxy.ts'), 'utf8');

  const occurrences = (haystack: string, needle: string): number =>
    haystack.split(needle).length - 1;

  it('the wire/state module is really imported by the message path', () => {
    expect(cryptoSource).toContain("from '@lib/spqrWire'");
    expect(cryptoSource).toContain("from '@lib/spqrState'");
    expect(cryptoSource).toContain('encryptSpqrMessage({');
    expect(cryptoSource).toContain('decryptSpqrMessage({');
  });

  it('the only wire shape: the v2 header is built on send and parsed on receive', () => {
    expect(cryptoSource).toContain('const header = buildSpqrHeader({ frames: result.frames });');
    expect(cryptoSource).toContain('const frames = decodeSpqrFrames(input.header);');

    const parseIndex = cryptoSource.indexOf('const spqrHeader = parseSpqrHeader(payload.dr);');
    expect(parseIndex).toBeGreaterThan(-1);
    expect(cryptoSource).toContain("header: spqrHeader,\n          actualCipher,");
    expect(cryptoSource).not.toContain('worker_dr_ratchet_decrypt({');
    expect(cryptoSource).not.toContain('worker_dr_ratchet_encrypt({');
    expect(cryptoSource).toContain('ratchet header is not v2 (old format)');
  });

  it('no leftover version negotiation / ackV / kill switch', () => {
    expect(cryptoSource).not.toContain('versionDeclaration');
    expect(cryptoSource).not.toContain('extractVersionDeclaration');
    expect(cryptoSource).not.toContain('resolveOutboundRatchetVersion');
    expect(cryptoSource).not.toContain('spqrSendingEnabled');
    expect(cryptoSource).not.toContain('SPQR_CAPABILITY_OVERRIDE');
    expect(cryptoSource).not.toContain('peerAckRatchetVersion');
    expect(cryptoSource).not.toContain('ratchetVersion');
  });

  it('braid state: born lazily, saved/loaded, archived on a new session, flushed', () => {
    expect(occurrences(cryptoSource, 'await saveSpqrState({')).toBeGreaterThanOrEqual(2);
    expect(cryptoSource).toContain('(await loadSpqrState(input.conversationId))?.state');
    expect(cryptoSource).toContain('await rotateSpqrStateForNewSession(conversationId);');
    expect(cryptoSource).toContain('void flushSpqrState().catch(() => {});');
    expect(cryptoSource).toContain("'spqr: this session has no braid root'");
  });

  it('worker + proxy ops exist, and use the same padding/AEAD', () => {
    expect(workerSource).toContain("case 'spqr_ratchet_init':");
    expect(workerSource).toContain("case 'spqr_ratchet_encrypt':");
    expect(workerSource).toContain("case 'spqr_ratchet_decrypt':");
    expect(workerSource).toContain('spqrSendStep(ratchet, stateBytes)');
    expect(workerSource).toContain('spqrRecvStep(ratchet, { state: stateBytes, frames: frameBytes })');
    expect(workerSource).toContain('padBuffer(plaintextBytes, PADDING_BLOCK_SIZE - FINAL_OVERHEAD)');
    expect(workerSource).toContain('unpadBuffer(decrypted, PADDING_BLOCK_SIZE - FINAL_OVERHEAD)');

    expect(proxySource).toContain('export function worker_spqr_ratchet_init(');
    expect(proxySource).toContain('export function worker_spqr_ratchet_encrypt(');
    expect(proxySource).toContain('export function worker_spqr_ratchet_decrypt(');
  });
});
