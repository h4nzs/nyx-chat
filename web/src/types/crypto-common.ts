// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// PostMessage may deliver Uint8Array, ArrayBuffer or a plain number array.
export type CryptoBuffer = number[] | Uint8Array;

export interface SodiumKeyPair {
  publicKey?: CryptoBuffer;
  privateKey: CryptoBuffer;
}

export interface GroupRatchetState {
  CK: string;
  N: number;
  // A key request seals this start-of-era key with N=0, not the current ratchet position.
  initialCK?: string;
  skippedKeys?: Record<string, string>;
  createdAt?: number;
  messageCount?: number;
  lastActivityTime?: number;
  requiresImmediateRotation?: boolean;
  // ML-DSA-65 sender key; message wrappers with sigV:2 verify against it.
  signingKeyV2?: string;
  // 8-byte id (base64url) of that verification key, from the v3 envelope.
  senderKeyId?: string;
  // Era identity for replay detection without rewinding; also used by era archives.
  eraCK?: string;
  // Stable era id carried in the wrapper so routing needs no prefix guessing.
  chainId?: string;
  // Era metadata key, sealed at rest and delivered by the v2 envelope.
  metadataKey?: string;
  // Record ids are device-keyed, so the sender is read from here, not from the key.
  senderId?: string;
  // Account id verified from the v5 envelope; decrypt compares the plaintext sender with it.
  senderUserId?: string;
  archivedAt?: number;
}

export interface GroupRatchetHeader {
  n: number;
}

export interface DoubleRatchetHeader {
  kemPk: string;
  ct: string;
  n: number;
  pn: number;
}
