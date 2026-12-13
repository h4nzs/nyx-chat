// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import type { KtMonitoringRecord } from './storage/types';
import { decryptValueAtRest, deriveKtSearchIndexKey, encryptValueAtRest } from './keychainDb';
import {
  clearKvPrefix,
  KT_MONITORING_PREFIX,
  listKvPrefix,
  openKtSqliteKv,
} from './storage/ktKv';
import type { KvStore } from './storage/types';
import type {
  KeyTransparencyVerifier,
  KtConfig,
  KtMonitoringData,
  KtStoredTreeHead,
} from './keyTransparencyV2';

export interface KtStoredState {
  searchKey: Uint8Array;
  treeHead?: KtStoredTreeHead;
  monitoringData?: KtMonitoringData;
  distinguishedTreeHead?: KtStoredTreeHead;
  keyVersion?: number;
  treeSize?: number;
}

export interface KtStateUpdate {
  searchKey: Uint8Array;
  treeHead?: KtStoredTreeHead;
  monitoringData?: KtMonitoringData;
  distinguishedTreeHead?: KtStoredTreeHead;
  keyVersion?: number;
  treeSize?: number;
}

export interface KtMonitorPlan {
  distinguishedTreeHead: KtStoredTreeHead;
  lastTreeHead?: KtStoredTreeHead;
  states: KtStoredState[];
}

export interface KtMonitorChange {
  searchKey: Uint8Array;
  previousVersion: number;
  newVersion: number;
}

export interface KtMonitorOutcome {
  checked: number;
  changed: KtMonitorChange[];
}

export const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const base64UrlToBytes = (value: string): Uint8Array => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out;
};

export const ktSearchKeyHex = (searchKey: Uint8Array): string => bytesToHex(searchKey);

export async function ktSearchKeyRowId(searchKey: Uint8Array): Promise<string> {
  const key = await deriveKtSearchIndexKey();
  const sodium = await import('@lib/sodiumInitializer').then((m) => m.getSodium());
  return bytesToHex(sodium.crypto_generichash(32, searchKey, key));
}

async function sealBytes(bytes: Uint8Array | undefined | null): Promise<string | null> {
  if (!bytes || bytes.length === 0) return null;
  return await encryptValueAtRest(bytesToBase64Url(bytes));
}

async function openBytes(sealed: string | null | undefined): Promise<Uint8Array | undefined> {
  if (!sealed) return undefined;
  const plain = await decryptValueAtRest(sealed);
  if (!plain) return undefined;
  try {
    return base64UrlToBytes(plain);
  } catch {
    return undefined;
  }
}

interface KtMonitoringBackend {
  get(id: string): Promise<KtMonitoringRecord | undefined>;
  put(record: KtMonitoringRecord): Promise<void>;
  delete(id: string): Promise<void>;
  all(): Promise<KtMonitoringRecord[]>;
  clear(): Promise<void>;
}

function sqliteKtMonitoring(kv: KvStore): KtMonitoringBackend {
  return {
    get: (id) => kv.get<KtMonitoringRecord>(`${KT_MONITORING_PREFIX}${id}`),
    put: async (record) => {
      await kv.put({ key: `${KT_MONITORING_PREFIX}${record.searchKeyHex}`, value: record });
    },
    delete: async (id) => { await kv.delete(`${KT_MONITORING_PREFIX}${id}`); },
    all: () => listKvPrefix<KtMonitoringRecord>(kv, KT_MONITORING_PREFIX),
    clear: () => clearKvPrefix(kv, KT_MONITORING_PREFIX),
  };
}

async function getKtMonitoringBackend(): Promise<KtMonitoringBackend> {
  return sqliteKtMonitoring(await openKtSqliteKv());
}

export async function listKtMonitoringRows(): Promise<KtMonitoringRecord[]> {
  return (await getKtMonitoringBackend()).all();
}

export async function saveKtState(update: KtStateUpdate): Promise<void> {
  const searchKeyHex = await ktSearchKeyRowId(update.searchKey);
  const legacyKeyHex = ktSearchKeyHex(update.searchKey);
  const backend = await getKtMonitoringBackend();
  const legacyRow =
    legacyKeyHex === searchKeyHex ? undefined : await backend.get(legacyKeyHex);
  const existing = (await backend.get(searchKeyHex)) ?? legacyRow;

  const record: KtMonitoringRecord = {
    searchKeyHex,
    searchKey: existing?.searchKey ?? (await sealBytes(update.searchKey)) ?? null,
    treeHead: (await sealBytes(update.treeHead)) ?? existing?.treeHead ?? null,
    monitoringData: (await sealBytes(update.monitoringData)) ?? existing?.monitoringData ?? null,
    distinguishedTreeHead:
      (await sealBytes(update.distinguishedTreeHead)) ?? existing?.distinguishedTreeHead ?? null,
    keyVersion:
      update.keyVersion === undefined
        ? existing?.keyVersion ?? null
        : await encryptValueAtRest(String(update.keyVersion)),
    treeSize:
      update.treeSize === undefined
        ? existing?.treeSize ?? null
        : await encryptValueAtRest(String(update.treeSize)),
    updatedAt: await encryptValueAtRest(new Date().toISOString()),
  };

  await backend.put(record);
  if (legacyRow) await backend.delete(legacyKeyHex);
}

export async function loadKtStates(): Promise<KtStoredState[]> {
  const backend = await getKtMonitoringBackend();
  const records = await backend.all();
  const out: KtStoredState[] = [];
  for (const record of records) {
    let searchKey: Uint8Array | undefined;

    if (record.searchKey) {
      searchKey = await openBytes(record.searchKey);
      if (!searchKey) continue;
    } else {
      try {
        searchKey = hexToBytes(record.searchKeyHex);
      } catch {
        continue;
      }
      try {
        const rowId = await ktSearchKeyRowId(searchKey);
        if (rowId !== record.searchKeyHex) {
          const existing = await backend.get(rowId);
          if (existing) {
            await backend.delete(record.searchKeyHex);
          } else {
            await backend.put({
              ...record,
              searchKeyHex: rowId,
              searchKey: (await sealBytes(searchKey)) ?? null,
            });
            await backend.delete(record.searchKeyHex);
          }
        }
      } catch {
      }
    }

    const rawVersion = record.keyVersion ? await decryptValueAtRest(record.keyVersion) : null;
    const keyVersion = rawVersion === null ? undefined : Number.parseInt(rawVersion, 10);
    const rawTreeSize = record.treeSize ? await decryptValueAtRest(record.treeSize) : null;
    const treeSize = rawTreeSize === null ? undefined : Number.parseInt(rawTreeSize, 10);
    out.push({
      searchKey,
      treeHead: await openBytes(record.treeHead),
      monitoringData: await openBytes(record.monitoringData),
      distinguishedTreeHead: await openBytes(record.distinguishedTreeHead),
      keyVersion: Number.isFinite(keyVersion as number) ? (keyVersion as number) : undefined,
      treeSize: Number.isFinite(treeSize as number) ? (treeSize as number) : undefined,
    });
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error('kt: hex tidak sah');
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

export function planKtMonitor(states: KtStoredState[]): KtMonitorPlan | null {
  const ready = states.filter((state) => state.monitoringData && state.distinguishedTreeHead);
  if (ready.length === 0) return null;

  const anchor = ready[0]!.distinguishedTreeHead!;
  const lastTreeHead = states.find((state) => state.treeHead)?.treeHead;

  return { distinguishedTreeHead: anchor, lastTreeHead, states: ready };
}

export async function runKtMonitorOnce(deps: {
  verifier: KeyTransparencyVerifier;
  config: KtConfig;
  fetchMonitor: (request: Uint8Array) => Promise<Uint8Array>;
  states?: KtStoredState[];
  now?: Date | number;
}): Promise<KtMonitorOutcome> {
  const states = deps.states ?? (await loadKtStates());
  const plan = planKtMonitor(states);
  if (!plan) return { checked: 0, changed: [] };

  const request = deps.verifier.buildMonitorRequest({
    monitoringData: plan.states.map((state) => state.monitoringData!),
    distinguishedTreeHead: plan.distinguishedTreeHead,
    lastTreeHead: plan.lastTreeHead,
  });

  const response = await deps.fetchMonitor(request);

  const result = deps.verifier.verifyMonitor({
    config: deps.config,
    request,
    response,
    context: {
      lastTreeHead: plan.lastTreeHead,
      lastDistinguishedTreeHead: plan.distinguishedTreeHead,
      data: new Map(plan.states.map((state) => [ktSearchKeyHex(state.searchKey), state.monitoringData!])),
    },
    now: deps.now,
  });

  const changed: KtMonitorChange[] = [];
  for (const state of plan.states) {
    const key = ktSearchKeyHex(state.searchKey);
    const updated = result.monitoringData.get(key);
    if (!updated) continue;

    const version = deps.verifier.monitorStep(updated).greatestVersion;
    if (state.keyVersion !== undefined && version > state.keyVersion) {
      changed.push({ searchKey: state.searchKey, previousVersion: state.keyVersion, newVersion: version });
    }

    await saveKtState({
      searchKey: state.searchKey,
      monitoringData: updated,
      treeHead: result.treeHead,
      keyVersion: version,
    });
  }

  return { checked: plan.states.length, changed };
}

export async function clearKtStates(): Promise<void> {
  await (await getKtMonitoringBackend()).clear();
}

export const KT_MONITOR_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const KT_MONITOR_INITIAL_DELAY_MS = 30 * 1000;

export interface KtMonitorLoopOptions {
  run: () => Promise<KtMonitorOutcome>;
  onChanged?: (changes: KtMonitorChange[]) => void;
  onError?: (error: unknown) => void;
  intervalMs?: number;
  initialDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function startKtMonitorLoop(options: KtMonitorLoopOptions): () => void {
  const intervalMs = options.intervalMs ?? KT_MONITOR_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? KT_MONITOR_INITIAL_DELAY_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimer(() => {
      timer = null;
      void tick();
    }, ms);
  };

  const tick = async () => {
    if (stopped) return;
    if (running) {
      schedule(intervalMs);
      return;
    }
    running = true;
    try {
      const outcome = await options.run();
      if (!stopped && outcome.changed.length > 0) options.onChanged?.(outcome.changed);
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
      schedule(intervalMs);
    }
  };

  schedule(initialDelayMs);

  return () => {
    stopped = true;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
  };
}
