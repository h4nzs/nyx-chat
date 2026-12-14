// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * OPRF for the search blind index. The client needs
 * `SHA-256(domain || OPRF(k, identifier))` and the server must learn neither the
 * identifier nor the final index. Uses RFC 9497 `ristretto255-SHA512` from
 * `@noble/curves`; never write your own group or OPRF.
 *
 * The identifier is the 32-byte Argon2id(username) the client already computed.
 * The input domain keeps this output from being reused in another protocol.
 */

import { ristretto255_oprf } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const SEARCH_OPRF_SUITE = 'ristretto255-SHA512' as const;

const IDENTIFIER_BYTES = 32;
const OPRF_KEY_INFO = new TextEncoder().encode('nyx:search-index:key:v1');
const OPRF_INPUT_DOMAIN = new TextEncoder().encode('nyx:search-index:input:v1\0');
const OPRF_INDEX_DOMAIN = new TextEncoder().encode('nyx:search-index:index:v1\0');

export type SearchOprfServerKeys = {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
};

export type SearchOprfBlind = {
  /** Domain-tagged input; keep it on the client, never send it. */
  input: Uint8Array;
  /** Client blind scalar, secret. */
  blind: Uint8Array;
  /** Blinded element, sent to the server. */
  blinded: Uint8Array;
};

function assertBytes(value: Uint8Array, length: number, label: string): void {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`${label} harus ${length} byte`);
  }
}

function concatBytes(prefix: Uint8Array, value: Uint8Array): Uint8Array {
  const result = new Uint8Array(prefix.length + value.length);
  result.set(prefix, 0);
  result.set(value, prefix.length);
  return result;
}

/** Server key derived from a 32-byte seed (never store the seed in the DB). */
export function deriveSearchOprfServerKeys(seed: Uint8Array): SearchOprfServerKeys {
  assertBytes(seed, 32, 'seed OPRF');
  const keys = ristretto255_oprf.oprf.deriveKeyPair(seed, OPRF_KEY_INFO);
  return {
    secretKey: new Uint8Array(keys.secretKey),
    publicKey: new Uint8Array(keys.publicKey),
  };
}

/** Client step 1: blind the 32-byte Argon2id(username). */
export function blindSearchIdentifier(identifier: Uint8Array): SearchOprfBlind {
  assertBytes(identifier, IDENTIFIER_BYTES, 'identifier');
  const input = concatBytes(OPRF_INPUT_DOMAIN, identifier);
  const result = ristretto255_oprf.oprf.blind(input);
  return {
    input,
    blind: new Uint8Array(result.blind),
    blinded: new Uint8Array(result.blinded),
  };
}

/** Server step: evaluate the blinded element with the OPRF key. */
export function evaluateSearchOprfBlinded(
  secretKey: Uint8Array,
  blinded: Uint8Array,
): Uint8Array {
  assertBytes(secretKey, IDENTIFIER_BYTES, 'secretKey OPRF');
  assertBytes(blinded, IDENTIFIER_BYTES, 'blinded OPRF');
  return new Uint8Array(ristretto255_oprf.oprf.blindEvaluate(secretKey, blinded));
}

/** Client step 2: unblind and derive the 64-hex blind index. */
export function finalizeSearchOprfIndex(
  input: Uint8Array,
  blind: Uint8Array,
  evaluated: Uint8Array,
): string {
  assertBytes(blind, IDENTIFIER_BYTES, 'blind OPRF');
  assertBytes(evaluated, IDENTIFIER_BYTES, 'evaluated OPRF');
  const output = ristretto255_oprf.oprf.finalize(input, blind, evaluated);
  return bytesToHex(sha256(concatBytes(OPRF_INDEX_DOMAIN, output)));
}
