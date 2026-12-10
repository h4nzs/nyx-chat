// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44 A] Encrypted receipt batches.
 *
 * The server stores no per-message, per-reader receipt row anymore. A reader
 * seals one batch `{ status, readAt, ids }` with the conversation key and
 * posts it. The batch carries no reader identity (docs/44 §44.13 item 3: the
 * sender sees an aggregate state, not a per-member list), so a member who can
 * open the batch still cannot learn who else acknowledged:
 *
 *   - group conversation → the group key (every member can open it, and the
 *     server only sees an opaque blob);
 *   - 1:1 conversation  → the session key of the messages in the batch, which
 *     both the sender and the reader already hold. A stored 1:1 message often
 *     carries no session id, so the batch falls back to a conversation session
 *     key; the sender tries every key it holds, so it can still open it.
 *
 * The batch is padded to `RECEIPT_PAD_BYTES` so its length does not reveal how
 * many messages were acknowledged (the same reasoning as the 8 KB message
 * cover). The server stores it under a peppered per-conversation reader tag and
 * relays it to the sender; an offline sender fetches it through
 * `GET /api/messages/:conversationId/receipts`.
 *
 * A receipt is never a read gate: a failed send or decrypt is logged and
 * dropped, never retried forever.
 */

import { conversationFetch } from '@lib/conversationAuth';
import {
  getGroupKey,
  getSessionKey,
  listSessionKeys,
} from '@lib/keychainDb';
import { workerXChaChaOpen, workerXChaChaSeal } from '@lib/crypto-worker-proxy';

/** Must match `MAX_RECEIPT_IDS` in the server route. */
export const RECEIPT_CHUNK_SIZE = 100;

/** Fixed plaintext size; padding hides how many IDs a batch carries. */
export const RECEIPT_PAD_BYTES = 8192;

/** Event name for the live relay of a stored batch. */
export const RECEIPT_BATCH_EVENT = 'receipt:batch';

export type ReceiptStatus = 'DELIVERED' | 'READ';

export interface ReceiptableMessage {
  id: string;
  /** Decrypted sender identity (pseudonym in group v2). */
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
/** Last seen `seq` per conversation; the server pages by that monotonic row. */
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

/** Keys that can open a batch in this conversation, cheapest source first. */
async function conversationKeys(conversationId: string, isGroup: boolean): Promise<string[]> {
  if (isGroup) {
    const groupKey = await getGroupKey(conversationId);
    return groupKey ? [bytesToBase64Url(groupKey)] : [];
  }
  return (await listSessionKeys(conversationId)).map((row) => bytesToBase64Url(row.key));
}

/**
 * One key that opens this batch. For 1:1 the exact session key is preferred;
 * the send path does not persist a session id on every message, so fall back to
 * any session key of the conversation. `openReceiptBatch` tries every key, so
 * the sender can open a batch sealed with a session key it also holds.
 */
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

/**
 * Seal and post receipts for `messages`, grouped by (sender, session) so each
 * batch can be opened with one key. `targetOf` maps a message to the real
 * account id of its sender (group v2 senders are pseudonyms on the wire).
 *
 * Returns the number of batches posted; 0 means nothing was eligible.
 */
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
    // 1:1 batches must share a session key; group batches share the group key.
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
        // One bad target must not silence the other batches of this call.
        console.warn('[Receipt] batch not stored for one target:', error);
        continue;
      }
      posted += 1;
      // The relay goes to the sender only, so a READ records itself here.
      // Without this the same message is acknowledged again on every render
      // that still sees it as unread.
      if (status === 'READ') applyPayload(conversationId, payload, true);
    }
  }
  return posted;
}

/**
 * How long collected READs wait before one request is posted. Scrolling a long
 * chat makes many bubbles visible within a few hundred ms.
 */
export const READ_QUEUE_DELAY_MS = 500;

interface QueuedRead {
  conversationId: string;
  isGroup: boolean;
  target: string;
  messages: ReceiptableMessage[];
}

const pendingReads = new Map<string, QueuedRead>();
let readTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Collect one `READ` for the next batch. This is the only path that may produce
 * READ, as before.
 *
 * One request per bubble would spend the shared REST budget on receipts: a chat
 * with 130 unread bubbles burnt the message-send limit and the next send got a
 * 429. Batches are grouped the same way `sendDeliveryReceipts` groups them.
 */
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

/** Post every collected READ now. Returns how many batches were stored. */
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

/** Open a batch with any conversation key. `null` = wrong key or tampered. */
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
      // Wrong key for this batch; try the next one.
    }
  }
  return null;
}

/**
 * `fromSelf` = this batch is my own acknowledgement: it marks the messages as
 * read by me. A batch from another member only moves the aggregate state of the
 * messages I sent, so a member never inherits another member's read state.
 */
function applyPayload(conversationId: string, payload: ReceiptBatchPayload, fromSelf: boolean): void {
  void import('@store/message').then(({ useMessageStore }) => {
    const store = useMessageStore.getState();
    if (fromSelf) store.markMessagesReadByMe(conversationId, payload.ids);
    else store.applyReceivedReceipts(conversationId, payload.ids, payload.status);
  });
}

/** Live relay: decrypt one batch and apply it to the local message store. */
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

/**
 * Fetch stored batches after the last seen cursor. Runs when a conversation is
 * opened and after reconnect, so a sender who was offline still gets READ /
 * DELIVERED state. Idempotent: applying the same payload twice is harmless.
 */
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
    // Advance to the last row even on the final page: the last page is short,
    // so a cursor kept only from `nextCursor` would re-decrypt it every time.
    const lastBatch = response.batches[response.batches.length - 1];
    if (lastBatch) {
      cursor = lastBatch.seq;
      RECEIPT_CURSORS.set(conversationId, cursor);
    }
    if (!response.nextCursor) break;
  }
  return applied;
}
