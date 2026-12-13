// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import type { KtConfigRow } from './storage/types';
import { decryptValueAtRest, encryptValueAtRest } from './keychainDb';
import { clearKvPrefix, KT_CONFIG_PREFIX, openKtSqliteKv } from './storage/ktKv';
import type { KvStore } from './storage/types';

export const KT_CONFIG_ROW_ID = 'kt-config';

export type KtConfigAbi = 2;

const HEX_1952_BYTE = /^[0-9a-fA-F]{3904}$/;

export interface KtConfigPin {
  abiVersion: KtConfigAbi;
  mode: number;
  signatureKey: string;
  auditorKeys: string[];
}

const isHex1952 = (value: unknown): value is string =>
  typeof value === 'string' && HEX_1952_BYTE.test(value);

export function parseKtConfigPin(value: unknown): KtConfigPin | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Partial<KtConfigPin> & { vrfKey?: unknown };
  if (typeof candidate.mode !== 'number' || !Number.isInteger(candidate.mode)) return undefined;

  if (candidate.abiVersion !== 2) return undefined;
  if (!isHex1952(candidate.signatureKey)) return undefined;
  if (candidate.vrfKey !== undefined && candidate.vrfKey !== '') return undefined;

  const auditorKeys = candidate.auditorKeys ?? [];
  if (!Array.isArray(auditorKeys) || !auditorKeys.every((key) => isHex1952(key))) {
    return undefined;
  }

  return {
    abiVersion: 2,
    mode: candidate.mode,
    signatureKey: candidate.signatureKey.toLowerCase(),
    auditorKeys: auditorKeys.map((key) => key.toLowerCase()),
  };
}

export function ktConfigPinMatches(pin: KtConfigPin, candidate: KtConfigPin): boolean {
  if (pin.mode !== candidate.mode) return false;
  if (pin.signatureKey !== candidate.signatureKey) return false;
  if (pin.auditorKeys.length !== candidate.auditorKeys.length) return false;
  return pin.auditorKeys.every((key, index) => key === candidate.auditorKeys[index]);
}

export function ktConfigPinRowId(userId: string): string {
  return `${KT_CONFIG_ROW_ID}:${userId}`;
}

interface KtConfigBackend {
  get(id: string): Promise<KtConfigRow | undefined>;
  put(row: KtConfigRow): Promise<void>;
  clear(): Promise<void>;
}

function sqliteKtConfig(kv: KvStore): KtConfigBackend {
  return {
    get: (id) => kv.get<KtConfigRow>(`${KT_CONFIG_PREFIX}${id}`),
    put: async (row) => { await kv.put({ key: `${KT_CONFIG_PREFIX}${row.id}`, value: row }); },
    clear: () => clearKvPrefix(kv, KT_CONFIG_PREFIX),
  };
}

async function getKtConfigBackend(): Promise<KtConfigBackend> {
  return sqliteKtConfig(await openKtSqliteKv());
}

async function currentKtAccountId(): Promise<string | undefined> {
  try {
    const { useAuthStore } = await import('@store/auth');
    const id = useAuthStore.getState().user?.id;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export type KtConfigPinState =
  | { status: 'pin'; pin: KtConfigPin }
  | { status: 'empty' }
  | { status: 'unknown-account' }
  | { status: 'unreadable' };

export async function resolveKtConfigPin(): Promise<KtConfigPinState> {
  const accountId = await currentKtAccountId();
  if (!accountId) return { status: 'unknown-account' };
  try {
    const row = await (await getKtConfigBackend()).get(ktConfigPinRowId(accountId));
    if (!row) return { status: 'empty' };
    const plain = await decryptValueAtRest(row.blob);
    if (!plain) return { status: 'unreadable' };
    const pin = parseKtConfigPin(JSON.parse(plain));
    return pin ? { status: 'pin', pin } : { status: 'unreadable' };
  } catch {
    return { status: 'unreadable' };
  }
}

export async function loadKtConfigPin(): Promise<KtConfigPin | undefined> {
  const state = await resolveKtConfigPin();
  return state.status === 'pin' ? state.pin : undefined;
}

export async function saveKtConfigPin(pin: KtConfigPin): Promise<void> {
  try {
    const accountId = await currentKtAccountId();
    if (!accountId) return;
    const blob = await encryptValueAtRest(JSON.stringify(pin));
    await (await getKtConfigBackend()).put({ id: ktConfigPinRowId(accountId), blob });
  } catch {
  }
}

export async function clearKtConfigPin(): Promise<void> {
  try {
    await (await getKtConfigBackend()).clear();
  } catch {
  }
}
