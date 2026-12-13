// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
import { getSodiumLib } from '@utils/crypto';
import { worker_generate_random_key, workerXChaChaSeal, workerXChaChaOpen } from './crypto-worker-proxy';

export async function generateStoryKey(): Promise<string> {
  const sodium = await getSodiumLib();
  const keyBytes = await worker_generate_random_key();
  return sodium.to_base64(keyBytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export async function encryptStoryPayload(payload: unknown, base64Key: string): Promise<string> {
  return workerXChaChaSeal(base64Key, JSON.stringify(payload));
}

export async function decryptStoryPayload(encryptedDataB64: string, base64Key: string): Promise<unknown> {
  const plaintext = await workerXChaChaOpen(base64Key, encryptedDataB64);
  return JSON.parse(plaintext);
}