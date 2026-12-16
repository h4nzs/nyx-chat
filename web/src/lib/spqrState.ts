// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { getKvStore } from './storage/appKv';
import { decryptValueAtRest, encryptValueAtRest } from './keychainDb';

// Braid state lives in the KvStore here, sealed with ENC1 and marked v: 2.
export const SPQR_STATE_KEY_PREFIX = 'nyx_spqr_state_v1:';

export const SPQR_MAX_STATE_BYTES = 64 * 1024;

export const SPQR_STATE_WRITE_DEBOUNCE_MS = 250;

export interface SpqrStateRecord {
  sessionId: string;
  state: Uint8Array;
  updatedAt: number;
  advanced: boolean;
}

export class SpqrStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpqrStateError';
  }
}

const stateKey = (sessionId: string): string => `${SPQR_STATE_KEY_PREFIX}${sessionId}`;

function assertSessionId(sessionId: string): void {
  if (!sessionId || sessionId.length > 200 || sessionId.includes('\u0000')) {
    throw new SpqrStateError('spqr: invalid sessionId');
  }
}

interface PendingWrite {
  sessionId: string;
  state: Uint8Array;
  advanced: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const pending = new Map<string, PendingWrite>();

async function writeSealedRow(
  key: string,
  input: { state: Uint8Array; now: number; advanced: boolean },
): Promise<void> {
  if (input.state.length === 0) throw new SpqrStateError('spqr: state is empty');
  if (input.state.length > SPQR_MAX_STATE_BYTES) {
    throw new SpqrStateError(
      `spqr: state is too large (${input.state.length} > ${SPQR_MAX_STATE_BYTES} bytes)`
    );
  }
  await (await getKvStore()).put({
    key,
    value: await encryptValueAtRest(JSON.stringify({
      v: 2,
      s: base64FromBytes(input.state),
      t: input.now,
      a: input.advanced ? 1 : 0,
    })),
  });
}

async function writeState(entry: PendingWrite, now: number): Promise<void> {
  await writeSealedRow(stateKey(entry.sessionId), {
    state: entry.state,
    now,
    advanced: entry.advanced,
  });
}

function decodeStoredRow(
  plain: string,
  label: string,
): { state: Uint8Array; updatedAt: number; advanced: boolean } | undefined {
  try {
    const parsed = JSON.parse(plain) as { v?: unknown; s?: unknown; t?: unknown; a?: unknown };
    if (parsed.v !== 2) throw new Error('unknown state version');
    if (typeof parsed.s !== 'string') throw new Error('state is not base64');
    const state = bytesFromBase64(parsed.s);
    if (state.length === 0) throw new Error('state is empty');
    return {
      state,
      updatedAt: typeof parsed.t === 'number' ? parsed.t : 0,
      advanced: parsed.a === undefined ? true : parsed.a === 1,
    };
  } catch (error) {
    console.error('[SPQR] Ratchet state is corrupt:', label, error);
    return undefined;
  }
}

export async function saveSpqrState(input: {
  sessionId: string;
  state: Uint8Array;
  now?: number;
  advanced?: boolean;
}): Promise<void> {
  assertSessionId(input.sessionId);
  if (input.state.length === 0) throw new SpqrStateError('spqr: state is empty');
  if (input.state.length > SPQR_MAX_STATE_BYTES) {
    throw new SpqrStateError(
      `spqr: state is too large (${input.state.length} > ${SPQR_MAX_STATE_BYTES} bytes)`
    );
  }

  const existing = pending.get(input.sessionId);
  if (existing?.timer) clearTimeout(existing.timer);

  const entry: PendingWrite = {
    sessionId: input.sessionId,
    state: input.state.slice(),
    advanced: input.advanced !== false || existing?.advanced === true,
    timer: null,
  };
  entry.timer = setTimeout(() => {
    void flushSpqrState(input.sessionId);
  }, SPQR_STATE_WRITE_DEBOUNCE_MS);
  pending.set(input.sessionId, entry);
}

export async function flushSpqrState(sessionId?: string): Promise<void> {
  const targets = sessionId
    ? [pending.get(sessionId)].filter((entry): entry is PendingWrite => !!entry)
    : [...pending.values()];

  for (const entry of targets) {
    if (entry.timer) clearTimeout(entry.timer);
    pending.delete(entry.sessionId);
    try {
      await writeState(entry, Date.now());
    } catch (error) {
      console.error('[SPQR] Failed to save the ratchet state:', entry.sessionId, error);
    }
  }
}

export function discardPendingSpqrState(): void {
  for (const entry of pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pending.clear();
}

export async function loadSpqrState(sessionId: string): Promise<SpqrStateRecord | undefined> {
  assertSessionId(sessionId);

  const pendingEntry = pending.get(sessionId);
  if (pendingEntry) {
    return {
      sessionId,
      state: pendingEntry.state.slice(),
      updatedAt: Date.now(),
      advanced: pendingEntry.advanced,
    };
  }

  const stored = await (await getKvStore()).get<string>(stateKey(sessionId));
  if (typeof stored !== 'string') return undefined;

  const plain = await decryptValueAtRest(stored);
  if (!plain) {
    console.warn('[SPQR] Ratchet state cannot be opened (vault locked?) — session treated as new.');
    return undefined;
  }

  const decoded = decodeStoredRow(plain, sessionId);
  if (!decoded) return undefined;
  return { sessionId, ...decoded };
}

export async function deleteSpqrState(sessionId: string): Promise<void> {
  assertSessionId(sessionId);
  const entry = pending.get(sessionId);
  if (entry?.timer) clearTimeout(entry.timer);
  pending.delete(sessionId);
  await (await getKvStore()).delete(stateKey(sessionId));
}

export const SPQR_STATE_ARCHIVE_SLOTS = 3;

const eraStateKey = (sessionId: string, slot: number): string =>
  `${SPQR_STATE_KEY_PREFIX}${sessionId}#era_${slot}`;

async function loadEraState(
  sessionId: string,
  slot: number,
): Promise<SpqrStateRecord | undefined> {
  const stored = await (await getKvStore()).get<string>(eraStateKey(sessionId, slot));
  if (typeof stored !== 'string') return undefined;
  const plain = await decryptValueAtRest(stored);
  if (!plain) return undefined;
  const decoded = decodeStoredRow(plain, `${sessionId}#era_${slot}`);
  if (!decoded) return undefined;
  return { sessionId, ...decoded };
}

export async function rotateSpqrStateForNewSession(sessionId: string): Promise<void> {
  assertSessionId(sessionId);
  await flushSpqrState(sessionId);
  const current = await loadSpqrState(sessionId);

  if (current) {
    if (current.advanced) {
      for (let slot = SPQR_STATE_ARCHIVE_SLOTS - 1; slot > 0; slot--) {
        const older = await loadEraState(sessionId, slot - 1);
        if (older) {
          await writeSealedRow(eraStateKey(sessionId, slot), {
            state: older.state,
            now: older.updatedAt,
            advanced: older.advanced,
          });
        } else {
          await (await getKvStore()).delete(eraStateKey(sessionId, slot));
        }
      }
      await writeSealedRow(eraStateKey(sessionId, 0), {
        state: current.state,
        now: current.updatedAt || Date.now(),
        advanced: current.advanced,
      });
    }
  }

  await deleteSpqrState(sessionId);
}

export async function loadArchivedSpqrStates(sessionId: string): Promise<SpqrStateRecord[]> {
  assertSessionId(sessionId);
  const out: SpqrStateRecord[] = [];
  for (let slot = 0; slot < SPQR_STATE_ARCHIVE_SLOTS; slot++) {
    const record = await loadEraState(sessionId, slot);
    if (record) out.push(record);
  }
  return out;
}

export async function clearSpqrStates(): Promise<void> {
  discardPendingSpqrState();
  try {
    await (await getKvStore()).deleteByPrefix(SPQR_STATE_KEY_PREFIX);
  } catch (error) {
    console.warn('[SPQR] Failed to delete the braid state:', error);
  }
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytesFromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out;
}
