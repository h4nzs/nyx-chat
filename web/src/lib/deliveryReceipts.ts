// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { conversationFetch } from '@lib/conversationAuth';
import {
  getGroupKey,
  getSessionKey,
  listSessionKeys,
} from '@lib/keychainDb';
import { workerXChaChaOpen, workerXChaChaSeal } from '@lib/crypto-worker-proxy';

export const RECEIPT_CHUNK_SIZE = 100;

export const RECEIPT_PAD_BYTES = 8192;

export const RECEIPT_BATCH_EVENT = 'receipt:batch';

export type ReceiptStatus = 'DELIVERED' | 'READ';

export interface ReceiptableMessage {
  id: string;
  senderId?: string | null;
  sessionId?: string | null;
}

export interface ReceiptBatchPayload {
  status: ReceiptStatus;
  readAt: number;
  ids: string[];
}

interface ReceiptBatchWire {
  conversationId?: unknown;
  ciphertext?: unknown;
  createdAt?: unknown;
  id?: unknown;
}

const PAD_CHAR = ' ';
const RECEIPT_CURSORS = new Map<string, string>();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function padPlaintext(payload: ReceiptBatchPayload): string {
  const json = JSON.stringify({ v: 1, ...payload });
  if (json.length >= RECEIPT_PAD_BYTES) return json;
  return json + PAD_CHAR.repeat(RECEIPT_PAD_BYTES - json.length);
}

function parsePayload(plaintext: string): ReceiptBatchPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) return null;
  if (record.status !== 'DELIVERED' && record.status !== 'READ') return null;
  if (!Array.isArray(record.ids) || record.ids.length === 0) return null;
  const ids = record.ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (ids.length === 0 || ids.length > RECEIPT_CHUNK_SIZE) return null;
  const readAt = typeof record.readAt === 'number' && Number.isFinite(record.readAt)
    ? record.readAt
    : Date.now();
  return { status: record.status, readAt, ids };
}

async function conversationKeys(conversationId: string, isGroup: boolean): Promise<string[]> {
  if (isGroup) {
    const groupKey = await getGroupKey(conversationId);
    return groupKey ? [bytesToBase64Url(groupKey)] : [];
  }
  return (await listSessionKeys(conversationId)).map((row) => bytesToBase64Url(row.key));
}

async function batchKey(
  conversationId: string,
  isGroup: boolean,
  sessionId: string | null | undefined,
): Promise<Uint8Array | null> {
  if (isGroup) return getGroupKey(conversationId);
  if (sessionId) {
    const exact = await getSessionKey(conversationId, sessionId);
    if (exact) return exact;
  }
  return (await listSessionKeys(conversationId))[0]?.key ?? null;
}

async function sealBatch(
  conversationId: string,
  isGroup: boolean,
  sessionId: string | null | undefined,
  payload: ReceiptBatchPayload,
): Promise<string | null> {
  const keyBytes = await batchKey(conversationId, isGroup, sessionId);
  if (!keyBytes) return null;
  return workerXChaChaSeal(bytesToBase64Url(keyBytes), padPlaintext(payload));
}

async function postBatch(conversationId: string, ciphertext: string, targetRecipient: string): Promise<void> {
  await conversationFetch(conversationId, `/api/messages/${encodeURIComponent(conversationId)}/receipts`, {
    method: 'POST',
    body: JSON.stringify({ ciphertext, targetRecipient }),
  });
}

export async function sendDeliveryReceipts(
  conversationId: string,
  isGroup: boolean,
  messages: ReceiptableMessage[],
  status: ReceiptStatus,
  targetOf: (message: ReceiptableMessage) => string | null,
  seal: typeof sealBatch = sealBatch,
  post: typeof postBatch = postBatch,
): Promise<number> {
  const bySender = new Map<string, { sessionId: string | null; messages: ReceiptableMessage[] }>();
  const seen = new Set<string>();

  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || message.id.length === 0) continue;
    if (seen.has(message.id)) continue;
    const target = targetOf(message);
    if (!target) continue;
    seen.add(message.id);
    const groupKeyId = `${target}|${isGroup ? '' : (message.sessionId ?? '')}`;
    const group = bySender.get(groupKeyId) ?? { sessionId: isGroup ? null : (message.sessionId ?? null), messages: [] };
    group.messages.push(message);
    bySender.set(groupKeyId, group);
  }

  let posted = 0;
  const readAt = Date.now();
  for (const [groupKeyId, group] of bySender.entries()) {
    const target = groupKeyId.split('|')[0]!;
    for (let i = 0; i < group.messages.length; i += RECEIPT_CHUNK_SIZE) {
      const chunk = group.messages.slice(i, i + RECEIPT_CHUNK_SIZE);
      const payload: ReceiptBatchPayload = {
        status,
        readAt,
        ids: chunk.map((message) => message.id),
      };
      const ciphertext = await seal(conversationId, isGroup, group.sessionId, payload);
      if (!ciphertext) continue;
      try {
        await post(conversationId, ciphertext, target);
      } catch (error) {
        console.warn('[Receipt] batch not stored for one target:', error);
        continue;
      }
      posted += 1;
      if (status === 'READ') applyPayload(conversationId, payload, true);
    }
  }
  return posted;
}

export const READ_QUEUE_DELAY_MS = 500;

interface QueuedRead {
  conversationId: string;
  isGroup: boolean;
  target: string;
  messages: ReceiptableMessage[];
}

const pendingReads = new Map<string, QueuedRead>();
let readTimer: ReturnType<typeof setTimeout> | null = null;

export function queueReadReceipt(
  conversationId: string,
  message: ReceiptableMessage,
  targetRecipient: string,
  isGroup: boolean,
): void {
  if (!conversationId || !message?.id || !targetRecipient) return;
  const key = `${conversationId}|${targetRecipient}|${isGroup ? '' : message.sessionId ?? ''}`;
  const queued = pendingReads.get(key)
    ?? { conversationId, isGroup, target: targetRecipient, messages: [] };
  if (!queued.messages.some((entry) => entry.id === message.id)) {
    queued.messages.push(message);
  }
  pendingReads.set(key, queued);
  if (readTimer) return;
  readTimer = setTimeout(() => { void flushReadQueue(); }, READ_QUEUE_DELAY_MS);
}

export async function flushReadQueue(): Promise<number> {
  if (readTimer) {
    clearTimeout(readTimer);
    readTimer = null;
  }
  const queued = Array.from(pendingReads.values());
  pendingReads.clear();

  let posted = 0;
  for (const entry of queued) {
    posted += await sendDeliveryReceipts(
      entry.conversationId,
      entry.isGroup,
      entry.messages,
      'READ',
      () => entry.target,
    ).catch((error: unknown) => {
      console.warn('[Receipt] READ batch not stored:', error);
      return 0;
    });
  }
  return posted;
}

export async function openReceiptBatch(
  conversationId: string,
  ciphertext: string,
  isGroup: boolean,
): Promise<ReceiptBatchPayload | null> {
  for (const keyB64 of await conversationKeys(conversationId, isGroup)) {
    try {
      const plaintext = await workerXChaChaOpen(keyB64, ciphertext);
      const payload = parsePayload(plaintext);
      if (payload) return payload;
    } catch {
    }
  }
  return null;
}

function applyPayload(conversationId: string, payload: ReceiptBatchPayload, fromSelf: boolean): void {
  void import('@store/message').then(({ useMessageStore }) => {
    const store = useMessageStore.getState();
    if (fromSelf) store.markMessagesReadByMe(conversationId, payload.ids);
    else store.applyReceivedReceipts(conversationId, payload.ids, payload.status);
  });
}

export async function applyIncomingReceipt(
  data: ReceiptBatchWire,
  isGroup: boolean,
): Promise<boolean> {
  const conversationId = typeof data.conversationId === 'string' ? data.conversationId : '';
  const ciphertext = typeof data.ciphertext === 'string' ? data.ciphertext : '';
  if (!conversationId || !ciphertext) return false;
  const payload = await openReceiptBatch(conversationId, ciphertext, isGroup);
  if (!payload) return false;
  applyPayload(conversationId, payload, false);
  return true;
}

interface ReceiptPage {
  batches: Array<{ seq: string; ciphertext: string }>;
  nextCursor: { after: string } | null;
}

export async function syncReceipts(conversationId: string, isGroup: boolean): Promise<number> {
  let cursor = RECEIPT_CURSORS.get(conversationId);
  let applied = 0;
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams();
    if (cursor) query.set('after', cursor);
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const response = await conversationFetch<ReceiptPage>(
      conversationId,
      `/api/messages/${encodeURIComponent(conversationId)}/receipts${suffix}`,
    );
    for (const batch of response.batches) {
      const payload = await openReceiptBatch(conversationId, batch.ciphertext, isGroup);
      if (payload) {
        applyPayload(conversationId, payload, false);
        applied += 1;
      }
    }
    const lastBatch = response.batches[response.batches.length - 1];
    if (lastBatch) {
      cursor = lastBatch.seq;
      RECEIPT_CURSORS.set(conversationId, cursor);
    }
    if (!response.nextCursor) break;
  }
  return applied;
}
