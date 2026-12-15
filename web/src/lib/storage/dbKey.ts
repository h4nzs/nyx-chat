// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { base64UrlToBytes, bytesToBase64Url } from '../base64url';
import { decryptValueAtRest, encryptValueAtRest } from '../keychainDb';
import { keyVault } from './idbKv';
import { createKeyStore } from './keyStore';
import type { KeyStore } from './types';

const DB_KEY_ID = 'keychain:sqlite-messages:key:v1';

let keyStore: KeyStore | null = null;

function getKeyStore(): KeyStore {
  if (!keyStore) {
    keyStore = createKeyStore(keyVault);
  }
  return keyStore;
}

export async function getSqliteMessagesKey(): Promise<Uint8Array> {
  const store = getKeyStore();
  const sealedBytes = await store.get(DB_KEY_ID);

  if (sealedBytes) {
    const sealed = new TextDecoder().decode(sealedBytes);
    const plain = await decryptValueAtRest(sealed);
    if (!plain) {
      throw new Error('Kunci database SQLite tidak dapat dibuka (vault terkunci atau rusak)');
    }
    const key = base64UrlToBytes(plain);
    if (key.length !== 32) {
      throw new Error('Kunci database SQLite tidak valid');
    }
    return key;
  }

  const key = crypto.getRandomValues(new Uint8Array(32));
  await persistSqliteMessagesKey(key);
  return key;
}

export async function persistSqliteMessagesKey(key: Uint8Array): Promise<void> {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error('Kunci database SQLite tidak valid');
  }
  const sealed = await encryptValueAtRest(bytesToBase64Url(key));
  await getKeyStore().put(DB_KEY_ID, new TextEncoder().encode(sealed));
}

export async function clearSqliteMessagesKey(): Promise<void> {
  await keyVault.clear();
}
