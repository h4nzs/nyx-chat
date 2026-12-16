// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { base64UrlToBytes, bytesToBase64Url } from '../base64url';
import type { KeyStore, KvStore } from './types';

interface StoredKey {
  v: string;
}

function isStoredKey(value: unknown): value is StoredKey {
  return !!value
    && typeof value === 'object'
    && typeof (value as { v?: unknown }).v === 'string';
}

export function createKeyStore(kv: KvStore): KeyStore {
  return {
    async get(key: string): Promise<Uint8Array | undefined> {
      const stored = await kv.get(key);
      if (stored === undefined) return undefined;
      if (!isStoredKey(stored)) {
        throw new Error(`KeyStore: value '${key}' is corrupt (not key material)`);
      }
      return base64UrlToBytes(stored.v);
    },

    async put(key: string, value: Uint8Array): Promise<void> {
      if (!(value instanceof Uint8Array)) {
        throw new TypeError('KeyStore: value must be a Uint8Array');
      }
      await kv.put({ key, value: { v: bytesToBase64Url(value) } });
    },

    async delete(key: string): Promise<void> {
      await kv.delete(key);
    },

    async keys(prefix = ''): Promise<string[]> {
      const keys = await kv.keys();
      return keys.filter((key) => key.startsWith(prefix));
    },

    async clear(): Promise<void> {
      await kv.clear();
    },
  };
}
