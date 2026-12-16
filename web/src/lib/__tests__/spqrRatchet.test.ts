// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  SPQR_ERR_ARGS,
  SPQR_ERR_CRATE,
  SPQR_ERR_ENTROPY,
  SpqrError,
  instantiateSpqrRatchet,
  type SpqrRatchet,
} from '../spqrRatchet';

const WASM_PATH = resolve(process.cwd(), '../packages/spqr-wasm/dist/spqr.wasm');
const HAS_WASM = existsSync(WASM_PATH);

const AUTH_KEY = new Uint8Array(32).fill(0x7c);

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

let wasmBytes: Uint8Array<ArrayBuffer>;
let ratchet: SpqrRatchet;

beforeAll(() => {
  wasmBytes = HAS_WASM ? new Uint8Array(readFileSync(WASM_PATH)) : new Uint8Array();
  if (HAS_WASM) ratchet = instantiateSpqrRatchet(wasmBytes);
});

const withSkip = HAS_WASM ? describe : describe.skip;
if (!HAS_WASM) {
  describe('artefak spqr.wasm', () => {
    it('packages/spqr-wasm/dist/spqr.wasm must exist — the v2 crypto suite must not be skipped silently', () => {
      expect(HAS_WASM).toBe(true);
    });
  });
}

withSkip('spqr wasm: module & ABI', () => {
  it('module has no imports and exports the whole ABI', () => {
    const module = new WebAssembly.Module(wasmBytes);
    expect(WebAssembly.Module.imports(module)).toEqual([]);

    const names = WebAssembly.Module.exports(module).map((e) => e.name);
    for (const expected of [
      'memory',
      'spqr_in_ptr',
      'spqr_out_ptr',
      'spqr_out_len',
      'spqr_seed_entropy',
      'spqr_empty_state',
      'spqr_current_version',
      'spqr_initial_state',
      'spqr_send',
      'spqr_recv',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('empty state and initial state differ', () => {
    const empty = ratchet.emptyState();
    const initial = ratchet.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    expect(empty.length).toBeGreaterThanOrEqual(0);
    expect(initial.length).toBeGreaterThan(empty.length);
  });

  it('version negotiation finishes after the first exchange', () => {
    const sender = instantiateSpqrRatchet(wasmBytes);
    const receiver = instantiateSpqrRatchet(wasmBytes);

    let senderState = sender.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    let receiverState = receiver.initialState({ authKey: AUTH_KEY, direction: 'B2A' });

    expect(sender.currentVersion(senderState)).toBe('NEGOTIATING');
    expect(receiver.currentVersion(receiverState)).toBe('NEGOTIATING');

    const sent = sender.send(senderState);
    senderState = sent.state;
    const received = receiver.recv(receiverState, sent.msg);
    receiverState = received.state;

    expect(receiver.currentVersion(receiverState)).toBe('V1');
  });
});

withSkip('spqr wasm: ratchet', () => {
  it('send/recv: message key agreement and state advance', () => {
    const alice = instantiateSpqrRatchet(wasmBytes);
    const bob = instantiateSpqrRatchet(wasmBytes);

    let aliceState = alice.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    let bobState = bob.initialState({ authKey: AUTH_KEY, direction: 'B2A' });

    const aliceInit = aliceState;
    const first = alice.send(aliceState);
    aliceState = first.state;
    expect(first.msg.length).toBeGreaterThan(0);
    expect(first.state).not.toEqual(aliceInit);

    const firstRecv = bob.recv(bobState, first.msg);
    bobState = firstRecv.state;
    expect(first.key).not.toBeNull();
    expect(firstRecv.key).toEqual(first.key);

    const second = bob.send(bobState);
    bobState = second.state;
    const secondRecv = alice.recv(aliceState, second.msg);
    aliceState = secondRecv.state;
    expect(second.key).not.toBeNull();
    expect(secondRecv.key).toEqual(second.key);

    const third = alice.send(aliceState);
    expect(third.key).not.toEqual(first.key);
  });

  it('entropy from host: fixed source → deterministic messages', () => {
    const fixed = new Uint8Array(128).fill(0x5a);
    const a = instantiateSpqrRatchet(wasmBytes, { randomBytes: () => fixed });
    const b = instantiateSpqrRatchet(wasmBytes, { randomBytes: () => fixed });

    const stateA = a.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    const stateB = b.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    expect(stateA).toEqual(stateB);

    const sendA = a.send(stateA);
    const sendB = b.send(stateB);
    expect(sendA.msg).toEqual(sendB.msg);
    expect(sendA.state).toEqual(sendB.state);
  });

  it('insufficient entropy → SpqrError(4), not a trap', () => {
    const stingy = instantiateSpqrRatchet(wasmBytes, {
      entropyBytes: 64,
      randomBytes: () => new Uint8Array(8),
    });
    const state = stingy.initialState({ authKey: AUTH_KEY, direction: 'A2B' });

    expect(() => stingy.send(state)).toThrow(SpqrError);
    try {
      stingy.send(state);
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as SpqrError).code).toBe(SPQR_ERR_ENTROPY);
    }
  });

  it('losing 1..N−1 messages: the next message still agrees & the ratchet heals', () => {
    const N = 8;

    for (let drop = 1; drop < N; drop++) {
      const alice = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0x51ed0000 + drop) });
      const bob = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0x9b0b0000 + drop) });

      let aliceState = alice.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
      let bobState = bob.initialState({ authKey: AUTH_KEY, direction: 'B2A' });

      const first = alice.send(aliceState);
      aliceState = first.state;
      bobState = bob.recv(bobState, first.msg).state;

      for (let i = 0; i < drop; i++) aliceState = alice.send(aliceState).state;
      const survivor = alice.send(aliceState);
      aliceState = survivor.state;
      const survivorRecv = bob.recv(bobState, survivor.msg);
      bobState = survivorRecv.state;

      expect(survivor.key).not.toBeNull();
      expect(survivorRecv.key).toEqual(survivor.key);

      const reply = bob.send(bobState);
      bobState = reply.state;
      const replyRecv = alice.recv(aliceState, reply.msg);
      aliceState = replyRecv.state;
      expect(reply.key).not.toBeNull();
      expect(replyRecv.key).toEqual(reply.key);
    }
  });

  it('out-of-order sending: each message\'s key stays the same (skipped key)', () => {
    const alice = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0x00c0ffee) });
    const bob = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0xfeedface) });

    let aliceState = alice.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    let bobState = bob.initialState({ authKey: AUTH_KEY, direction: 'B2A' });

    const first = alice.send(aliceState);
    aliceState = first.state;
    bobState = bob.recv(bobState, first.msg).state;

    const sent: Array<{ msg: Uint8Array; key: Uint8Array | null }> = [];
    for (let i = 0; i < 5; i++) {
      const step = alice.send(aliceState);
      aliceState = step.state;
      sent.push({ msg: step.msg, key: step.key });
    }

    for (const index of [4, 0, 2, 1, 3]) {
      const message = sent[index]!;
      const received = bob.recv(bobState, message.msg);
      bobState = received.state;
      expect(message.key).not.toBeNull();
      expect(received.key).toEqual(message.key);
    }
  });

  it('alternating losses in both directions: state stays in sync', () => {
    const alice = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0x1a2b3c4d) });
    const bob = instantiateSpqrRatchet(wasmBytes, { randomBytes: seededRandomBytes(0x4d3c2b1a) });

    let aliceState = alice.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    let bobState = bob.initialState({ authKey: AUTH_KEY, direction: 'B2A' });

    const first = alice.send(aliceState);
    aliceState = first.state;
    bobState = bob.recv(bobState, first.msg).state;

    for (let i = 0; i < 2; i++) aliceState = alice.send(aliceState).state;
    const aMsg = alice.send(aliceState);
    aliceState = aMsg.state;
    const aRecv = bob.recv(bobState, aMsg.msg);
    bobState = aRecv.state;
    expect(aRecv.key).toEqual(aMsg.key);

    bobState = bob.send(bobState).state;
    const bMsg = bob.send(bobState);
    bobState = bMsg.state;
    const bRecv = alice.recv(aliceState, bMsg.msg);
    aliceState = bRecv.state;
    expect(bRecv.key).toEqual(bMsg.key);

    const normal = alice.send(aliceState);
    aliceState = normal.state;
    const normalRecv = bob.recv(bobState, normal.msg);
    bobState = normalRecv.state;
    expect(normalRecv.key).toEqual(normal.key);
  });

  it('random input does not break the instance (fuzz + instance still usable)', () => {
    const victim = instantiateSpqrRatchet(wasmBytes);
    let failures = 0;

    let seed = 0x12345678;
    const nextByte = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed & 0xff;
    };
    const randomBytesOf = (length: number) => Uint8Array.from({ length }, nextByte);

    for (let i = 0; i < 64; i++) {
      const size = 1 + nextByte();
      const junk = randomBytesOf(size);
      try {
        const result = victim.recv(junk, junk);
        expect(result.state.length).toBeGreaterThanOrEqual(0);
      } catch (error) {
        const spqrError = error as SpqrError;
        expect(spqrError).toBeInstanceOf(SpqrError);
        expect([SPQR_ERR_CRATE, SPQR_ERR_ARGS]).toContain(spqrError.code);
        failures++;
      }

      try {
        victim.currentVersion(junk);
      } catch (error) {
        expect((error as SpqrError).code).toBe(SPQR_ERR_CRATE);
      }
    }

    expect(failures).toBeGreaterThan(0);

    const peer = instantiateSpqrRatchet(wasmBytes);
    const state = victim.initialState({ authKey: AUTH_KEY, direction: 'A2B' });
    const peerState = peer.initialState({ authKey: AUTH_KEY, direction: 'B2A' });
    const sent = victim.send(state);
    const received = peer.recv(peerState, sent.msg);
    expect(received.key).toEqual(sent.key);
  });
});
