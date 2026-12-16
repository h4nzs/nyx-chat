// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  OHTTP_AEAD_AES256_GCM,
  OHTTP_KDF_SHA256,
  OHTTP_KEM_P256_SHA256,
  type OhttpKeyConfig,
} from '@nyx/shared';
import { OhttpPinError, evaluateOhttpConfigPin } from '../ohttpPin';

function keyConfig(keyId: number, fill: number): OhttpKeyConfig {
  return {
    keyId,
    kemId: OHTTP_KEM_P256_SHA256,
    kdfId: OHTTP_KDF_SHA256,
    aeadId: OHTTP_AEAD_AES256_GCM,
    publicKey: new Uint8Array(65).fill(fill),
  };
}

describe('evaluateOhttpConfigPin', () => {
  it('no pin: selects the highest key id and writes the pin', async () => {
    const decision = await evaluateOhttpConfigPin(
      [keyConfig(1, 1), keyConfig(2, 2)],
      null,
    );
    expect(decision.keyId).toBe(2);
    expect(decision.changed).toBe(true);
    expect(JSON.parse(decision.pinJson)).toEqual({ '2': expect.any(String) });
  });

  it('identical config: the pin does not change', async () => {
    const configs = [keyConfig(1, 1), keyConfig(2, 2)];
    const first = await evaluateOhttpConfigPin(configs, null);
    const second = await evaluateOhttpConfigPin(configs, first.pinJson);
    expect(second.keyId).toBe(2);
    expect(second.changed).toBe(false);
    expect(second.pinJson).toBe(first.pinJson);
  });

  it('server adds a new key while the old key exists: the client STILL uses the pinned key', async () => {
    const pinned = await evaluateOhttpConfigPin([keyConfig(1, 1)], null);
    const decision = await evaluateOhttpConfigPin(
      [keyConfig(1, 1), keyConfig(2, 2)],
      pinned.pinJson,
    );
    expect(decision.keyId).toBe(1);
    expect(decision.changed).toBe(false);
  });

  it('the public key for the pinned key id changes: fail-closed', async () => {
    const pinned = await evaluateOhttpConfigPin([keyConfig(1, 1)], null);
    await expect(
      evaluateOhttpConfigPin([keyConfig(1, 9)], pinned.pinJson),
    ).rejects.toThrow(OhttpPinError);
    await expect(
      evaluateOhttpConfigPin([keyConfig(1, 9)], pinned.pinJson),
    ).rejects.toThrow('OHTTP_CONFIG_CHANGED');
  });

  it('rotation done (old key retired): the new key is adopted and the pin replaced', async () => {
    const pinned = await evaluateOhttpConfigPin([keyConfig(1, 1)], null);
    const decision = await evaluateOhttpConfigPin([keyConfig(2, 2)], pinned.pinJson);
    expect(decision.keyId).toBe(2);
    expect(decision.changed).toBe(true);
    expect(JSON.parse(decision.pinJson)).toEqual({ '2': expect.any(String) });
  });

  it('empty collection is rejected', async () => {
    await expect(evaluateOhttpConfigPin([], null)).rejects.toThrow('OHTTP_CONFIG_EMPTY');
  });
});
