// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import type {UserId, ConversationId, MessageSendPayload, SystemMessagePayload} from '@nyx/shared';
import { asUserId, asConversationId, asMessageId, getParticipantUserId } from '@nyx/shared';
import { createWithEqualityFn } from "zustand/traditional";
const uuidv4 = () => crypto.randomUUID();
import {api, ApiError} from "@lib/api"; 
import { conversationFetch, fetchConversationMetadata } from "@lib/conversationAuth";
import {transportClient, emitGroupKeyDistribution} from '@lib/transportClient';
// [docs/35 Fase 3] Jitter/batching kirim pada mode Maximum (client-local).
import { applyMaximumSendDelay } from '@lib/sendTiming';
// [docs/44 A] Receipts are encrypted batches; arrival = DELIVERED, never READ.
import { sendDeliveryReceipts } from '@lib/deliveryReceipts';
// [docs/44 M] The client declares persistence so the server can drop ciphertext.
import { markPayloadHistoryComplete, markPayloadHistoryIncomplete, notePayloadAcked } from '@lib/payloadAck';
import { captureAndLog } from '@utils/feedback';
// [2026-10-27] Kode error 4xx dari server tidak boleh tampil mentah.
import { apiErrorTranslator, formatApiErrorCode, formatApiErrorOr } from '@lib/apiErrorText';
import { reportSandboxLimit } from '@lib/sandboxLimitNotice';
import { 
  encryptMessage, 
  encryptFile, 
  ensureGroupSession,
  getPseudonymMap,
  resolvePseudonymToUserId,
  // [docs/28 Tier 4] hydrate pseudonym agar senderPseudonym tidak kosong
  // (dulu kosong → server menyimpan userId asli di Message.senderId).
  ensureMyPseudonym,
} from "@utils/crypto";
import toast from "react-hot-toast";
import { useAuthStore } from "./auth";
import type { RawServerMessage } from "./conversation";
import type { User, Message, MessageReceipt, Participant } from '@nyx/shared';
import useDynamicIslandStore, { UploadActivity } from './dynamicIsland';
import { useConversationStore } from "./conversation";
import { addToQueue, getQueueItems, removeFromQueue, updateQueueAttempt } from "@lib/offlineQueueDb";

import { useKeychainStore } from "./keychain";

import { shadowVault, saveStoryKey } from "../lib/shadowVaultDb";

import { useProfileStore, type DecryptedProfile } from './profile';

// Pipeline dekripsi & evaluasi control message (diekstrak ke lib/messagePipeline)
import { decryptMessageObject, evaluateControlMessage, createRepliedToForStoryReply } from '../lib/messagePipeline';
export { decryptMessageObject } from '../lib/messagePipeline';

import {isReactionPayload, isEditPayload, isSilentPayload, isStoryReplyPayload, isPlainObject} from '@utils/typeGuards';
import { generateTempId as generateTempIdSafe } from '@utils/tempId';
import { compareMessagesByOrder, olderPageCursor } from '@utils/messageOrder';
import { coverTargetAllowed } from '@lib/coverTraffic';
import { isEphemeralReceipts, scheduleEphemeralReceipt, RECEIPT_JITTER_MAX_MS, getDeliveryTokenMap } from '@lib/groupPseudonyms';
import type { SilentPayload } from '@utils/typeGuards';import i18n from '../i18n';

/**
 * [T3b TOKEN-FIRST] Peta target-userId → delivery token dari encrypted
 * metadata v2. Dipiggyback ke SETIAP pesan grup: server mendaftarkan row
 * keanggotaan (token-keyed, userId routing-only) untuk target yang belum
 * punya. undefined (metadata v1) → server tidak membuat row baru.
 */
/**
 * [docs/44 H] Normal UI sends go through the conversation token, never the
 * account-authenticated socket. The callback shape stays the same so the
 * optimistic-message handling below does not fork into a second pipeline.
 */
function sendConversationMessage(
  conversationId: string,
  payload: MessageSendPayload,
  callback: (err: unknown, res: { ok: boolean; msg?: RawServerMessage; error?: string }) => void,
): void {
  const body = JSON.stringify({
    ...payload,
    // Stable across retries: the REST route returns the already-stored row
    // instead of creating a second message.
    idempotencyKey: `${conversationId}:${payload.tempId}`,
  });
  void conversationFetch<RawServerMessage>(conversationId, '/api/messages', {
    method: 'POST',
    body,
  }).then((msg) => callback(null, { ok: true, msg })).catch((error: unknown) => {
    if (error instanceof ApiError) {
      callback(null, { ok: false, error: error.message });
      return;
    }
    callback(error, { ok: false, error: 'NETWORK_ERROR' });
  });
}

function buildTargetDeliveryTokens(conv: { isGroup?: boolean }): Record<string, string> | undefined {
  if (!conv.isGroup) return undefined;
  return getDeliveryTokenMap(String((conv as { id?: string }).id ?? ''));
}

const incomingMessageLocks = new Map<string, Promise<void>>();

// [ROBUSTNESS] Guard re-entrancy untuk processOfflineQueue. Tanpa ini, dua
// pemanggil yang overlap (reconnect cepat, caller baru di masa depan) bisa
// memproses item queue yang SAMA → pesan terkirim dobel. Pemanggil kedua saat
// drain berjalan hanya menandai rerun; loop aktif meng-drain ulang setelah
// selesai, sehingga item yang baru masuk tetap terkirim.
let offlineQueueBusy = false;
let offlineQueueRerunNeeded = false;
function enrichMessagesWithSenderProfile(conversationId: string, messages: Message[]): Message[] {
    const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    if (!conv) return messages;
    // [T1] Metadata v2 membawa peta pseudonym→userId. Resolusi dilakukan SEKALI
    // di sini: sisa pipeline (profil, receipts UI, dsb.) tetap bekerja dengan
    // userId seperti biasa. Pseudonym asli TETAP di field senderId pesan yang
    // tersimpan/diteruskan server — hanya tampilan yang di-resolve.
    const pseudoMap = getPseudonymMap(conversationId);
    const resolveSender = (senderId: string): string =>
      (pseudoMap && pseudoMap[senderId]) ? pseudoMap[senderId] : senderId;
    // [P2 NORMALISASI] getParticipantUserId (dulu 'userId' in p ? userId||id : id —
    // cabangnya menyimpang dari rantai legacy, kini SATU rantai || penuh).
    const participantsMap = new Map(conv.participants.map(p => [getParticipantUserId(p), p]));
    const cachedProfiles = useProfileStore.getState().profiles;
    
    // O(profiles) sekali: petakan profile cache by userId (format key: `<userId>_<hash32>`).
    // Sebelumnya: Object.keys().find() per pesan → O(messages × profiles).
    const profilesByUser = new Map<string, DecryptedProfile>();
    for (const [key, profile] of Object.entries(cachedProfiles)) {
      const idPart = (key.length > 33 && key[key.length - 33] === '_') ? key.slice(0, key.length - 33) : key;
      if (!profilesByUser.has(idPart)) profilesByUser.set(idPart, profile);
    }
    
    return messages.map(m => {
        const resolvedUserId = resolveSender(m.senderId);
        const pInfo = participantsMap.get(resolvedUserId);
        const globalProfile = profilesByUser.get(resolvedUserId) ?? null;

        const resolvedName = globalProfile?.name || pInfo?.name;
        const resolvedUsername = globalProfile?.username || pInfo?.username;
        const resolvedAvatar = globalProfile?.avatarUrl || pInfo?.avatarUrl;
        const encryptedProfile = pInfo?.encryptedProfile || (m.sender?.encryptedProfile);

        // If we found any real name, apply it and preserve metadata
        if (resolvedName && resolvedName !== 'Unknown' && resolvedName !== 'Encrypted User') {
            return {
                ...m,
                sender: { 
                    // [UI AUDIT 2026-10-05] sender.id = userId KANONIK (resolved
                    // dari pseudonym) — bukan senderId wire yang berbentuk
                    // pseudonym di grup v2. Profil/hooks keyed by real userId.
                    id: asUserId(resolvedUserId), 
                    name: resolvedName, 
                    username: resolvedUsername, 
                    avatarUrl: resolvedAvatar,
                    encryptedProfile
                }
            };
        }
        
        // Ensure encryptedProfile is at least present for the UI hook to attempt decryption
        if (encryptedProfile && !(m.sender?.encryptedProfile)) {
            return {
                ...m,
                sender: {
                    ...(m.sender || { id: asUserId(resolvedUserId) }),
                    encryptedProfile
                }
            };
        }

        return m;
    });
}

/**
 * Reconstruct 1-1 conversation participants from message sender info.
 * Used in Opaque Mailbox when the server doesn't store participant lists.
 * Safe to call even if participants already exist (guarded by length check).
 */
function reconstructDirectParticipants(conversationId: string, messages: Message[]): void {
    const currentUser = useAuthStore.getState().user;
    if (!currentUser || messages.length === 0) return;

    const firstMsgWithSender = messages.find(m => m.senderId && m.senderId !== currentUser.id);
    if (!firstMsgWithSender) return;

    const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    if (!conv || conv.isGroup || conv.participants.length > 0) return;

    const cachedProfiles = useProfileStore.getState().profiles;
    const profileKey = Object.keys(cachedProfiles).find(k => k.startsWith(firstMsgWithSender.senderId));
    const peerProfile = profileKey ? cachedProfiles[profileKey] : null;
    const peerEncryptedProfile = firstMsgWithSender.sender?.encryptedProfile;

    useConversationStore.getState().addOrUpdateConversation({
    ...conv,
    participants: [
      { id: currentUser.id, role: 'MEMBER' as const },
      {
        id: firstMsgWithSender.senderId,
        name: peerProfile?.name || '',
        encryptedProfile: peerEncryptedProfile,
        role: 'MEMBER' as const
      }
    ]
  });
}



// Robust helper to parse reaction payload
function parseReaction(content: string | null | undefined): { targetMessageId: string, emoji: string } | null {
  if (!content) return null;
  try {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"type":"reaction"')) return null;
    
    const parsed = JSON.parse(trimmed);
    if (isReactionPayload(parsed)) {
      return { targetMessageId: parsed.targetMessageId, emoji: parsed.emoji };
    }
  } catch (_e) {}
  return null;
}

function parseEdit(content: string | null | undefined): { targetMessageId: string, text: string } | null {
  if (!content) return null;
  try {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"type":"edit"')) return null;
    const parsed = JSON.parse(trimmed);
    if (isEditPayload(parsed)) {
      return { targetMessageId: parsed.targetMessageId, text: parsed.text };
    }
  } catch (_e) {}
  return null;
}

function parseSilent(content: string | null | undefined): SilentPayload | null {
  if (!content) return null;
  try {
    let trimmed = content.trim();
    if (trimmed.startsWith('STORY_KEY:')) {
        trimmed = trimmed.replace('STORY_KEY:', '');
    }
    if (!trimmed.startsWith('{')) return null;
    const parsed = JSON.parse(trimmed);
    
    if (isStoryReplyPayload(parsed)) {
      return null;
    }
    if (isSilentPayload(parsed)) {
      return parsed;
    }
  } catch (_e) {}
  return null;
}

// Helper to separate messages and reactions
// Helper to separate messages and reactions
function processMessagesAndReactions(decryptedItems: Message[], existingMessages: Message[] = []) {
  const chatMessages: Message[] = [];
  
  interface ReactionPayload { id: string; messageId: string; emoji: string; userId: string; createdAt: string; user?: unknown; isMessage: boolean; }
  const reactions: ReactionPayload[] = [];
  
  interface EditPayload { targetMessageId: string; text: string; timestamp: number; }
  const edits: EditPayload[] = [];

  // Keranjang penampung sinyal E2EE baru
  const unsends: { targetMessageId: string; senderId: string; createdAt: string; conversationId: string }[] = [];
  const reactionRemoves: { targetMessageId: string; emoji: string; senderId: string }[] = [];

  // ==========================================
  // TAHAP 1: EKSTRAKSI & PENGELOMPOKAN
  // ==========================================
  for (const msg of decryptedItems) {
    const reactionPayload = parseReaction(msg.content);
    const editPayload = parseEdit(msg.content);
    const silentPayload = parseSilent(msg.content);

    // [docs/28 Tier 2 — B3] `createdAt` server kini kasar → resolusi konflik
    // (reaksi/edit/unsend) memakai waktu presisi dari ciphertext bila ada.
    const preciseSentAt = typeof msg.sentAt === 'number'
      ? new Date(msg.sentAt).toISOString()
      : msg.createdAt;

    if (reactionPayload) {
        reactions.push({
          id: msg.id,
          messageId: reactionPayload.targetMessageId,
          emoji: reactionPayload.emoji,
          userId: msg.senderId,
          createdAt: preciseSentAt,
          user: msg.sender,
          isMessage: true
        });
    } else if (editPayload) {
        edits.push({
           targetMessageId: editPayload.targetMessageId, text: editPayload.text, timestamp: new Date(preciseSentAt).getTime()
        });
    } else {
      if (silentPayload) {
          if (silentPayload.type === 'STORY_KEY' && silentPayload.key && silentPayload.storyId) {
              // Save the story key
              saveStoryKey(silentPayload.storyId, silentPayload.key).catch(e => console.error("Failed to save story key from history", e));
              continue;
          }
          
          // Masukkan ke keranjang reactionRemoves
          if (silentPayload.type === 'reaction_remove' && silentPayload.targetMessageId && silentPayload.emoji) {
              reactionRemoves.push({
                  targetMessageId: silentPayload.targetMessageId,
                  emoji: silentPayload.emoji,
                  senderId: msg.senderId
              });
              continue; 
          }

          // Masukkan ke keranjang unsends
          if (silentPayload.type === 'UNSEND' && silentPayload.targetMessageId) {
             unsends.push({
                 targetMessageId: silentPayload.targetMessageId,
                 senderId: msg.senderId,
                 createdAt: preciseSentAt,
                 conversationId: msg.conversationId
             });
             continue;
          }
          
          msg.content = silentPayload.text;
          msg.isSilent = true;
          if (!msg.content) {
              continue; 
          }
      }
      chatMessages.push(msg);
    }
  }

  // ==========================================
  // TAHAP 2: MEMBUAT PETA PESAN
  // ==========================================
  const messageMap = new Map([...existingMessages, ...chatMessages].map(m => [m.id, m]));
  
  // ==========================================
  // TAHAP 3: MENERAPKAN SEMUA PERUBAHAN
  // ==========================================

  // 1. Terapkan Reaksi & Cabut Reaksi — ✅ FIX: Apply in order using last-action map
  // Build a map keyed by `${messageId}|${userId}|${emoji}` to track the final action
  const reactionActionMap = new Map<string, { action: 'add' | 'remove', ts: number }>();

  // First, mark all existing reactions as "add" baseline
  for (const msg of messageMap.values()) {
    for (const r of (msg.reactions || [])) {
      const key = `${msg.id}|${r.userId}|${r.emoji}`;
      const rObj = r as { createdAt?: string | Date };
      reactionActionMap.set(key, { action: 'add', ts: rObj.createdAt ? new Date(rObj.createdAt).getTime() : Date.now() });
    }
  }

  // Then apply incoming adds
  for (const reaction of reactions) {
    const key = `${reaction.messageId}|${reaction.userId}|${reaction.emoji}`;
    const rObj = reaction as { createdAt?: string | Date };
    const eventTs = rObj.createdAt ? new Date(rObj.createdAt).getTime() : Date.now();
    const existing = reactionActionMap.get(key);
    if (!existing || eventTs >= existing.ts) {
        reactionActionMap.set(key, { action: 'add', ts: eventTs });
    }
  }

  // Then apply removes
  for (const rr of reactionRemoves) {
    const key = `${rr.targetMessageId}|${rr.senderId}|${rr.emoji}`;
    const rrObj = rr as { createdAt?: string | Date };
    const eventTs = rrObj.createdAt ? new Date(rrObj.createdAt).getTime() : Date.now();
    const existing = reactionActionMap.get(key);
    if (!existing || eventTs >= existing.ts) {
        reactionActionMap.set(key, { action: 'remove', ts: eventTs });
    }
  }

  // Now rebuild reactions based on final state
  for (const msg of messageMap.values()) {
    const finalReactions: Message['reactions'] = [];
    for (const r of (msg.reactions || [])) {
      const key = `${msg.id}|${r.userId}|${r.emoji}`;
      if (reactionActionMap.get(key)?.action === 'add') {
        finalReactions.push(r);
      }
    }
    msg.reactions = finalReactions;
  }

  // Add new reactions that weren't in the original map
  for (const reaction of reactions) {
    const target = messageMap.get(asMessageId(reaction.messageId));
    if (target) {
      const key = `${reaction.messageId}|${reaction.userId}|${reaction.emoji}`;
      if (reactionActionMap.get(key)?.action === 'add' && !target.reactions?.some(r => r.id === reaction.id)) {
        target.reactions = [...(target.reactions || []), { ...reaction, userId: asUserId(reaction.userId) }];
      }
    }
  }

  // 3. Terapkan Editan (Diurutkan dari yang terbaru)
  edits.sort((a, b) => a.timestamp - b.timestamp);
  for (const edit of edits) {
     const target = messageMap.get(asMessageId(edit.targetMessageId));
     if (target) {
        target.content = edit.text;
        target.isEdited = true;
     }
  }

  // 4. Terapkan Tarik Pesan (Unsend Tombstones)
  for (const un of unsends) {
      const targetId = asMessageId(un.targetMessageId);
      const target = messageMap.get(targetId);

      // Keamanan E2EE: Hanya pengirim asli yang berhak menarik pesannya
      if (target && target.senderId === un.senderId) {
          target.content = null;
          target.fileUrl = undefined;
          target.fileKey = undefined;
          target.fileName = undefined;
          target.fileType = undefined;
          target.fileSize = undefined;
          target.duration = undefined;
          target.isBlindAttachment = false;
          target.isDeletedLocal = true;
          target.reactions = [];
      } else if (!target) {
          // Jika pesan aslinya belum ter-load ke UI, suntikkan nisannya langsung ke DB
          import('@lib/shadowVaultDb').then(m => m.shadowVault.upsertMessages([{
              id: targetId,
              conversationId: asConversationId(un.conversationId),
              isDeletedLocal: true,
              content: null,
              fileUrl: undefined,
              fileKey: undefined,
              fileName: undefined,
              fileType: undefined,
              fileSize: undefined,
              duration: undefined,
              isBlindAttachment: false,
              createdAt: un.createdAt,
              senderId: asUserId(un.senderId)
          } as Message]));
      }
  }

  // [docs/28 Tier 2 — B1] seq (deterministik) jadi penentu utama; pesan
  // pending/optimistik (belum punya seq) selalu dianggap paling baru — lihat
  // utils/messageOrder.ts. createdAt hanya tie-break baris legacy.
  return Array.from(messageMap.values()).sort(compareMessagesByOrder);
}

type State = {
  messages: Record<string, Message[]>;
  pendingDecryptions: Message[];
  isFetchingMore: Record<string, boolean>;
  hasMore: Record<string, boolean>;
  // [PAGINATION] Ada lagi pesan di SERVER yang belum ter-fetch (cursor belum
  // habis). Berbeda dengan hasMore yang murni status vault lokal — serverHasMore
  // memicu fallback fetch server di loadPreviousMessages ketika vault lokal
  // sudah habis tapi riwayat server masih panjang (user offline lama di grup
  // aktif yang window 250 pertamanya tidak cukup).
  serverHasMore: Record<string, boolean>;
  hasLoadedHistory: Record<string, boolean>;
  selectedMessageIds: string[];
};

type Actions = {
  sendReaction: (conversationId: string, messageId: string, emoji: string) => Promise<void>;
  uploadFile: (conversationId: string, file: File) => Promise<void>;
  loadMessagesForConversation: (id: string) => Promise<void>;
  loadPreviousMessages: (conversationId: string) => Promise<void>;
  loadMessageContext: (messageId: string) => Promise<void>;
  addOptimisticMessage: (conversationId: string, message: Message) => void;
  addIncomingMessage: (conversationId: string, message: Message) => Promise<Message | null>;
  doAddIncomingMessage: (conversationId: string, message: Message) => Promise<Message | null>;
  replaceOptimisticMessage: (conversationId: string, tempId: number, newMessage: Partial<Message>) => Promise<void>;
  removeMessage: (conversationId: string, messageId: string) => void;
  removeMessages: (conversationId: string, messageIds: string[]) => Promise<void>;
  updateMessage: (conversationId: string, messageId: string, updates: Partial<Message>) => void;
  addLocalReaction: (conversationId: string, messageId: string, reaction: { id: string; emoji: string; userId: string; isMessage?: boolean }) => void;
  removeLocalReaction: (conversationId: string, messageId: string, reactionId: string) => void;
  replaceOptimisticReaction: (conversationId: string, messageId: string, tempId: string, finalReaction: { id: string; emoji: string; userId: string; isMessage?: boolean }) => void;
  updateSenderDetails: (user: Partial<User>) => void;
  /**
   * [docs/44 A + §44.13 item 3] Aggregate receipt from a batch opened for a
   * message I sent: DELIVERED/READ once at least one recipient acknowledged.
   */
  applyReceivedReceipts: (conversationId: string, messageIds: string[], receipt: MessageReceipt) => void;
  /** [docs/44 A] I acknowledged these messages; stops a repeated READ batch. */
  markMessagesReadByMe: (conversationId: string, messageIds: string[]) => void;
  /**
   * `preserveVault`: jangan hapus pesan di ShadowVault maupun state kripto
   * (kunci grup per era). Dipakai saat anggota dikeluarkan dari grup — riwayat
   * harus tetap terbaca bila di-add kembali.
   */
  clearMessagesForConversation: (conversationId: string, opts?: { preserveVault?: boolean }) => void;
  retrySendMessage: (message: Message) => void;
  addSystemMessage: (conversationId: string, content: string) => Promise<void>;
  reDecryptPendingMessages: (conversationId: string) => Promise<void>;
  failPendingMessages: (conversationId: string, reason: string) => void;
  processOfflineQueue: () => Promise<void>;
  reset: () => void;
  resendPendingMessages: () => void;
  sendMessage: (conversationId: string, data: Partial<Message>, tempId?: number, isSilent?: boolean) => Promise<void>;
  /** [T4] Kirim satu cover message (26.10) — dipanggil scheduler Poisson. */
  sendCoverTraffic: (conversationId: string) => Promise<void>;
  toggleMessageSelection: (id: string) => void;
  clearMessageSelection: () => void;
  repairSecureSession: (conversationId: string, isGroup: boolean, isAuto?: boolean) => Promise<void>;
};

// [Temuan #3] Generator tempId dipindah ke util bersama — skema packing bit
// (epoch-detik | counter per-tab | boot-random) tahan collision antar-tab.
// Kontrak retry-dengan-tempId-sama untuk dedupe server tidak berubah.
const generateTempId = () => generateTempIdSafe();

/**
 * [BUGFIX 2026-10-18] Tulis keadaan reaksi terbaru ke ShadowVault.
 *
 * Reaksi dulu hanya hidup di store: vault tidak punya kolomnya, sehingga
 * `loadMessagesForConversation` (langkah 1: baca vault → replace store) dan
 * reload menghapus reaksi dari UI. Dipakai oleh SEMUA mutasi reaksi lokal:
 * optimistik saat kirim, penggantian id temp oleh id server, echo socket, dan
 * rollback saat kirim gagal — jadi vault selalu memegang keadaan akhirnya.
 */
function persistReactionsToVault(message: Message): void {
  shadowVault.upsertMessages([message]).catch(captureAndLog);
}

const initialState: State = {
  messages: {},
  pendingDecryptions: [],
  isFetchingMore: {},
  hasMore: {},
  serverHasMore: {},
  hasLoadedHistory: {},
  selectedMessageIds: [],
};

// ✅ FIX: Use composite key `${conversationId}:${messageId}` to prevent race overwrites
// [docs/44 A] A batch can arrive before the optimistic row gets its real id.
const pendingReceipts: Record<string, MessageReceipt> = {};

const RECEIPT_RANK: Record<MessageReceipt, number> = { DELIVERED: 1, READ: 2 };

/** Monotonic: a receipt never goes backwards (READ then DELIVERED = READ). */
function higherReceipt(current: Message['receipt'], next: MessageReceipt): MessageReceipt {
  if (!current) return next;
  return RECEIPT_RANK[next] > RECEIPT_RANK[current] ? next : current;
}

/**
 * [docs/44 A + §44.13 item 3] Apply one aggregate receipt to a message list.
 *
 * `onlyMine` = the receipt came from another member: it may only move messages
 * I sent, because `receipt` on a received message means "I acknowledged it".
 * Without that rule a member would inherit another member's read state from a
 * batch it can open with the shared group key.
 *
 * Returns the new list and the rows to persist, or null when nothing changed.
 */
export function applyReceiptToMessages(
  messages: Message[] | undefined,
  options: {
    conversationId: string;
    messageIds: string[];
    receipt: MessageReceipt;
    meId: string | undefined;
    onlyMine: boolean;
  },
): { messages: Message[]; changed: Message[] } | null {
  if (!messages || messages.length === 0 || options.messageIds.length === 0) return null;
  const wanted = new Set(options.messageIds);
  const changed: Message[] = [];
  const next = messages.map((message) => {
    if (!wanted.has(message.id)) return message;
    if (options.onlyMine) {
      const mine = !!options.meId
        && (message.senderId === options.meId
          || resolvePseudonymToUserId(options.conversationId, message.senderId) === options.meId);
      if (!mine) return message;
    }
    const receipt = higherReceipt(message.receipt, options.receipt);
    if (receipt === message.receipt) return message;
    const updated = { ...message, receipt };
    changed.push(updated);
    return updated;
  });
  return changed.length > 0 ? { messages: next, changed } : null;
}

function persistReceiptRows(changed: Message[]): void {
  if (changed.length === 0) return;
  import('@lib/shadowVaultDb')
    .then((module) => module.shadowVault.upsertMessages(changed))
    .catch(captureAndLog);
}

/**
 * Hapus pesan + blob lampirannya di server: satu jalur untuk hapus tunggal
 * (`MessageItem`) dan hapus massal (`removeMessages`).
 *
 * Dulu blok ini disalin di dua tempat, jadi setiap perubahan protokol
 * (`r2Key`/`r2KeyToken`/`X-Delete-Token`) harus dikerjakan dua kali — dan
 * bug `apiUploads`/`file` muncul justru karena satu salinan tertinggal.
 *
 * `attachmentOnly`: hapus dari bubble hanya mengirim permintaan bila pesan
 * memang punya lampiran (jalur tanpa lampiran sudah ditangani `message:unsend`).
 */
export async function deleteMessageOnServer(
  message: Message,
  options: { attachmentOnly?: boolean } = {},
): Promise<void> {
  let targetUrl = message.fileUrl;
  let keyToken: string | undefined;
  try {
    if (message.content && message.content.startsWith('{')) {
      const metadata = JSON.parse(message.content) as { url?: string; keyToken?: string };
      if (metadata.url) targetUrl = metadata.url;
      keyToken = metadata.keyToken;
    }
  } catch (_e) {}

  let query = '';
  if (targetUrl && !targetUrl.startsWith('blob:')) {
    try {
      const key = new URL(targetUrl).pathname.substring(1);
      if (key) {
        query = `?r2Key=${encodeURIComponent(key)}`;
        // [docs/43 T2] kepemilikan key dibuktikan token dari presign.
        if (keyToken) query += `&r2KeyToken=${encodeURIComponent(keyToken)}`;
      }
    } catch (_e) {
      console.error("Failed to parse file URL for deletion:", _e);
    }
  }
  if (options.attachmentOnly && !query) return;

  await api(`/api/messages/${message.id}${query}`, {
    method: 'DELETE',
    headers: message.deleteSecret ? { 'X-Delete-Token': message.deleteSecret } : undefined,
  });
}

export const useMessageStore = createWithEqualityFn<State & Actions>((set, get) => ({
  ...initialState,

  reset: () => {
    set(initialState);
  },

  toggleMessageSelection: (id) => set(state => ({
      selectedMessageIds: state.selectedMessageIds.includes(id)
          ? state.selectedMessageIds.filter(x => x !== id)
          : [...state.selectedMessageIds, id]
  })),

  clearMessageSelection: () => set({ selectedMessageIds: [] }),

  repairSecureSession: async (conversationId, isGroup, isAuto = false) => {
    try {
      // ✅ FIX: Karena semua chat (1-on-1 maupun grup) kini menggunakan Sender Key Fan-Out,
      // kita perbaiki sesinya dengan cara yang sama. Tidak ada lagi X3DH GHOST_SYNC.
      const { forceRotateGroupSenderKey, rotateGroupKey } = await import('@utils/crypto');
      await forceRotateGroupSenderKey(conversationId);
      await rotateGroupKey(conversationId, 'periodic_rotation');
      
      if (!isAuto) {
          toast.success(i18n.t('common:secure_session_state_reset_next_message_', 'Secure session state reset. Next message will negotiate new keys.'));
      }
    } catch (error) {
      console.error("Failed to repair session:", error);
      if (!isAuto) toast.error(i18n.t('errors:failed_to_repair_session', 'Failed to repair session.'));
    }
  },

  removeMessages: async (conversationId, messageIds) => {
    const { user } = useAuthStore.getState();
    const currentMessages = get().messages[conversationId] || [];
    const selectedMessages = currentMessages.filter(m => messageIds.includes(m.id));
    
    // Check if all selected messages are mine
    const allMine = user && selectedMessages.every(m => m.senderId === user.id);

    // 1. Delete from Server (only if all are mine)
    if (allMine) {
        selectedMessages.forEach(message => {
            deleteMessageOnServer(message).catch((error) => {
                console.error(`Failed to delete message ${message.id} from server:`, error);
            });
        });
    }

    // 2. TOMBSTONE in local vault & Wipe MK (Always)
    const tombstones: Message[] = [];
    for (const id of messageIds) {
        const existing = selectedMessages.find(m => m.id === id);
        if (existing) {
            // Soft delete: Keep record but strip content
            tombstones.push({ ...existing, content: null, fileUrl: undefined, isDeletedLocal: true });
        } else {
            tombstones.push({ id, conversationId, isDeletedLocal: true, createdAt: new Date().toISOString(), senderId: 'unknown' } as Message);
        }
        import('@utils/crypto').then(m => m.deleteMessageKeySecurely(id)).catch(captureAndLog);
    }
    shadowVault.upsertMessages(tombstones).catch(captureAndLog);

    // 3. Remove from active state
    set(state => {
        const current = state.messages[conversationId] || [];
        return { 
          messages: { ...state.messages, [conversationId]: current.filter(m => !messageIds.includes(m.id)) },
          selectedMessageIds: [] // Clear selection after deletion
        };
    });
  },

  sendReaction: async (conversationId: string, messageId: string, emoji: string) => {
      const { user } = useAuthStore.getState();
      if (!user) return;

      const timestamp = Date.now();
      const tempReactionId = `temp_react_${timestamp}`;
      const optimisticReaction = {
          id: tempReactionId,
          messageId,
          emoji,
          userId: user.id,
          createdAt: new Date().toISOString(),
          user: user,
          isMessage: true
      };
      get().addLocalReaction(conversationId, messageId, optimisticReaction);

      const metadata = {
          type: 'reaction',
          targetMessageId: messageId,
          emoji
      };
      
      await get().sendMessage(conversationId, {
          content: JSON.stringify(metadata)
      }, timestamp);
  },

  // [T4] Cover traffic (doc 26.10) — pesan pengisi via pipeline sendMessage
  // PENUH (metadata bit-for-bit sama: tempId, deleteSecret, TTL distribusi
  // identik, 8KB padding, senderPseudonym). Hanya payload terenkripsi yang
  // beda: { type: 'COVER', ts }. Penerima drop setelah dekripsi.
  // [26.10.5 Q5] Burner default Maximum: cover dikirim juga ke burner (1:1,
  // prefix burner_) tanpa opt-in eksplisit — jalur burner sendMessage sudah
  // menangani isSilent (tanpa bubble optimistik) di atas.
  sendCoverTraffic: async (conversationId) => {
    // [docs/35 Fase 3] 1:1 opt-in: DM yang sudah punya riwayat boleh mengirim
    // cover. Tanpa riwayat (`lastMessage` null) cover akan memulai handshake /
    // percakapan baru di server — metadata baru, bukan yang disembunyikan.
    const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    if (!coverTargetAllowed({
      conversationId: String(conversationId),
      isGroup: conv?.isGroup === true,
      hasHistory: Boolean(conv?.lastMessage),
    })) return;
    try {
      await get().sendMessage(conversationId, {
        content: JSON.stringify({ type: 'COVER', ts: Date.now() }),
        isSilent: true,
      }, undefined, true);
    } catch (e) {
      // Cover gagal = tidak masalah; jangan sampai mengganggu UX real.
      console.debug('[T4] Cover send failed (ignored):', e);
    }
  },

  sendMessage: async (conversationId, data, tempId?: number, isSilent = false) => {
    const { user, hasRestoredKeys } = useAuthStore.getState();
    if (!user) return;

    if (conversationId.startsWith('burner_')) {
      const actualTempId = tempId !== undefined ? tempId : generateTempId();
      
      const { useBurnerStore } = await import('./burner');
      const burnerState = useBurnerStore.getState();
      const session = burnerState.activeSessions[conversationId];
      const state = session?.drState;

      if (!state) {
        toast.error(i18n.t('errors:waiting_for_guest'));
        return;
      }
      
      let lastMsgPreview = data.content;
      try {
         if (lastMsgPreview?.startsWith('{') && lastMsgPreview.includes('"type":"file"')) {
             lastMsgPreview = '📎 Sent a file';
         }
      } catch {}

      const msg: Message = {
          id: asMessageId(`temp_${actualTempId}`), tempId: actualTempId, optimistic: true,
          content: data.content, senderId: asUserId(user.id), sender: user,
          createdAt: new Date().toISOString(), conversationId: asConversationId(conversationId), status: 'SENDING' as const,
          isSilent: isSilent, reactions: [],
      };

      if (!isSilent) {
        get().addOptimisticMessage(conversationId, msg);
        const { useConversationStore } = await import('./conversation');
        useConversationStore.getState().updateConversationLastMessage(conversationId, { ...msg, content: lastMsgPreview, fileType: data.fileType, fileName: data.fileName });
      }
      
      try {
        const { worker_burner_dr_encrypt } = await import('../lib/crypto-worker-proxy');
        const { state: newState, header, ciphertext } = await worker_burner_dr_encrypt({
          state,
          plaintext: data.content || ""
        });
        useBurnerStore.setState((s) => ({
          activeSessions: {
            ...s.activeSessions,
            [conversationId]: { ...session, drState: newState }
          }
        }));
        
        const { getSodiumLib } = await import('../utils/crypto');
        const sodium = await getSodiumLib();
        const ciphertextB64 = sodium.to_base64(ciphertext, sodium.base64_variants.URLSAFE_NO_PADDING);
        const payload = { header, ciphertext: ciphertextB64 };
        
        transportClient.sendEvent('burner:reply', { roomId: conversationId, ciphertext: JSON.stringify(payload) });
        
        // Update local status to SENT
        get().updateMessage(conversationId, `temp_${actualTempId}`, { status: 'SENT' });
      } catch (e) {
        console.error('Burner encrypt failed:', e);
        toast.error(i18n.t('errors:failed_to_send_burner_message'));
        get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true });
      }
        return;
    }

    if (!hasRestoredKeys) {
      toast.error(i18n.t('errors:you_must_restore_your_keys_from_your_rec', 'You must restore your keys from your recovery phrase before you can send messages.'));
      return;
    }

    let conversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    if (!conversation) {
      toast.error(i18n.t('errors:conversation_not_found', 'Conversation not found.'));
      return;
    }

    // [OPAQUE MAILBOX FIX] Populate participants from IndexedDB cache if empty,
    // so non-creator members can send messages before metadata is re-decrypted.
    if (conversation.isGroup && (!conversation.participants || conversation.participants.length === 0)) {
        const { getCachedGroupParticipants } = await import('@lib/keychainDb');
        const cachedUserIds = await getCachedGroupParticipants(conversationId);
        if (cachedUserIds && cachedUserIds.length > 0) {
            const currentUser = useAuthStore.getState().user;
            const reconstructedParticipants = cachedUserIds.map(id => ({
                id, name: id === currentUser?.id ? currentUser.name || '' : '', role: 'MEMBER' as const
            })) as Participant[];
            // Update the store so both ensureGroupSession and targetRecipients use the correct list
            await useConversationStore.getState().updateConversation(conversationId, { participants: reconstructedParticipants });
            conversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
        } else {
            // Fallback: try to fetch encryptedMetadata from server and decrypt to get participants
            try {
                const serverConv: any = await fetchConversationMetadata(conversationId);
                if (serverConv?.encryptedMetadata) {
                    await useConversationStore.getState().updateConversation(conversationId, {
                        encryptedMetadata: serverConv.encryptedMetadata
                    });
                    conversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
                }
            } catch (e) {
                console.warn(`[OpaqueMailbox] Failed to fetch conversation ${conversationId} from server`, e);
            }
        }
    }

    if (!conversation) {
      toast.error(i18n.t('errors:conversation_not_found', 'Conversation not found.'));
      return;
    }
    const forceRotate = conversation.requiresKeyRotation === true;

    // ✅ FASE 3: Distribusi Sender Key (hanya untuk grup, SPQR 1-1 pakai DR langsung)
    if (conversation.isGroup) {
      try {
        const distributionKeys = await ensureGroupSession(conversationId, conversation.participants, forceRotate);
        if (distributionKeys && distributionKeys.length > 0) {
          await emitGroupKeyDistribution(
            conversationId,
            distributionKeys as { userId: string; key: string }[]
          );
          if (forceRotate) {
              useConversationStore.getState().markKeyRotationNeeded(conversationId, false);
          }
          await new Promise(r => setTimeout(r, 300)); 
        }
      } catch (e) {
        console.error("Failed to ensure session", e);
        toast.error(i18n.t('errors:failed_to_establish_secure_session', 'Failed to establish secure session. Please try again.'));
        return;
      }
    }

    const actualTempId = tempId !== undefined ? tempId : generateTempId();
    const deleteSecret = uuidv4().replace(/-/g, '') + uuidv4().replace(/-/g, '');

    const isReactionPayload = !!parseReaction(data.content);
    const silentPayload = parseSilent(data.content);
    const isEditPayload = !!parseEdit(data.content);
    
    // [FIX] Detect CALL_INIT or GHOST_SYNC and force silence to prevent empty bubble
    const isCallInit = silentPayload?.type === 'CALL_INIT';
    const isGhostSync = silentPayload?.type === 'GHOST_SYNC';
    const isUnsend = silentPayload?.type === 'UNSEND';
    const isReactionRemove = silentPayload?.type === 'reaction_remove';
    // [T4] Cover traffic: silent penuh — tanpa bubble optimistik, tanpa push.
    const isCover = silentPayload?.type === 'COVER';
    const isSystemKeyRequest = silentPayload?.type === 'SYSTEM_KEY_REQUEST' || (typeof data.content === 'string' && data.content.includes('SYSTEM_KEY_REQUEST')) || (typeof data.content === 'string' && data.content.includes('GROUP_KEY_DISTRIBUTION'));
    const shouldBeSilent = isSilent || data.isSilent || isCallInit || isGhostSync || isUnsend || isReactionRemove || isEditPayload || isReactionPayload || isSystemKeyRequest || isCover;

    // [T4] Kirim nyata tercatat untuk backoff scheduler cover (cover yield ke real).
    // Jalur burner kembali lebih awal sebelum titik ini — burner tidak masuk
    // bucket chat_message yang sama, tidak dihitung sebagai real send.
    if (!isCover && !conversationId.startsWith('burner_')) {
        // Percakapan ikut dicatat supaya λ cover bisa adaptif (docs/35 Fase 3):
        // percakapan ramai mendapat denyut cover lebih rapat, tanpa koordinasi.
        import('@lib/coverTraffic')
          .then(m => m.notifyRealSend(Date.now(), String(conversationId)))
          .catch(() => {});
    }

    // [docs/29 §7.2] HARD GATE: kunci identitas peer 1:1 berubah dan belum
    // diterima user → pesan USER ditahan (pesan kontrol/silent tetap lewat
    // supaya receipt & sinkronisasi tidak macet). Perubahan kunci tanpa
    // konfirmasi adalah sinyal MITM terarah; dulu ini hanya jadi bubble
    // peringatan sementara pengiriman tetap jalan ke kunci penyerang.
    if (!shouldBeSilent && !conversation.isGroup) {
      try {
        const { hasPendingIdentityChangeForConversation } = await import('@lib/peerIdentityTrust');
        if (await hasPendingIdentityChangeForConversation(conversationId)) {
          const blockedText = i18n.t(
            'errors:identity_changed_blocked',
            'Kunci keamanan kontak ini berubah. Verifikasi di Info Kontak sebelum mengirim pesan.'
          );
          toast.error(blockedText, { icon: '🛡️', duration: 8000 });
          // Jalur unggah media menaruh bubble optimistik lebih dulu — tandai gagal
          // supaya tidak menggantung 'SENDING' selamanya.
          get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true, status: 'FAILED' } as Partial<Message>);
          return;
        }
      } catch (e) {
        // Fail-open: kegagalan membaca pin tidak boleh memblokir pesan sah.
        console.warn('[Security] Gagal memeriksa pin identitas (gate dilewati):', e);
      }
    }

    // [BUGFIX 2026-10-18] Penanda auto-delete (pengirim memilih timer di
    // messageInput → `expiresAt` terisi). Dipakai bubble optimistik + ciphertext.
    const isAutoDeleteRequested = !!data.expiresAt;

    if (!shouldBeSilent) {
        let optimisticContent = data.content;
        let isOptimisticSilent = false;

        if (silentPayload) {
            optimisticContent = silentPayload.text;
            isOptimisticSilent = true;
        }

        const optimisticMessage: Message = {
            ...data,
            id: asMessageId(`temp_${actualTempId}`),
            tempId: actualTempId,
            optimistic: true,
            sender: user,
            senderId: asUserId(user.id),
            createdAt: new Date().toISOString(),
            // [docs/28 Tier 2 — B2] waktu kirim presisi bubble sendiri. Server
            // hanya menyimpan createdAt kasar (bucket 15 mnt); sentAt ini yang
            // dipakai tampilan & ikut dikirim di dalam ciphertext.
            sentAt: Date.now(),
            conversationId: asConversationId(conversationId),
            reactions: [],
            // [BUGFIX 2026-10-18] Timer di bubble sendiri langsung benar (tanpa
            // menunggu echo server) hanya bila pengirim memang menyalakan timer.
            autoDelete: isAutoDeleteRequested ? true : undefined,
            status: 'SENDING',
            repliedTo: data.repliedTo,
            isSilent: isOptimisticSilent || data.isSilent,
            deleteSecret // Persist locally for blind deletion auth
        };

        // Parse optimistic content for special message types
        if (silentPayload) {
            optimisticMessage.isSilent = true;
        }

        // Handle story_reply type - parse and set proper content + repliedTo
        if (optimisticContent && typeof optimisticContent === 'string' && optimisticContent.startsWith('{') && optimisticContent.includes('"type":"story_reply"')) {
            try {
                const metadata = JSON.parse(optimisticContent) as { type?: string, text?: string, storyAuthorId?: string, storyText?: string, hasMedia?: boolean };
                if (metadata.type === 'story_reply') {
                    optimisticMessage.content = metadata.text || 'Story reply';
                    optimisticMessage.repliedTo = createRepliedToForStoryReply(
                        conversationId,
                        metadata.storyAuthorId || '',
                        metadata.storyText,
                        metadata.hasMedia
                    );
                }
            } catch (e) {
                console.error('Failed to parse story_reply metadata:', e);
            }
        } else {
            optimisticMessage.content = optimisticContent;
        }

        if (optimisticMessage.content) {
            optimisticMessage.preview = optimisticMessage.content;
        }

        get().addOptimisticMessage(conversationId, optimisticMessage);

        // Update conversation last message with proper preview
        let lastMsgPreview = optimisticMessage.content;
        try {
           if (lastMsgPreview?.startsWith('{') && lastMsgPreview.includes('"type":"file"')) {
               lastMsgPreview = '📎 Sent a file';
           } else if (lastMsgPreview?.startsWith('{') && lastMsgPreview.includes('"type":"story_reply"')) {
               const meta = JSON.parse(lastMsgPreview) as { text?: string };
               lastMsgPreview = `Replying to story: ${meta.text}`;
           }
        } catch {}
        useConversationStore.getState().updateConversationLastMessage(conversationId, { ...optimisticMessage, content: lastMsgPreview, fileType: data.fileType, fileName: data.fileName });

    }

    // [docs/35 Fase 3] Mode Maximum: jeda acak 200–800 ms (jendela batching)
    // SEBELUM enkripsi/kirim, setelah bubble optimistik tampil. Pesan yang jatuh
    // di jendela sama dilepas bersama dalam urutan asli, jadi burst ketukan tidak
    // membentuk sidik jari timing. Silent (receipt/sinkronisasi kunci) dilewati.
    await applyMaximumSendDelay(String(conversationId), { silent: shouldBeSilent });

    // [BUG-FIX H1] Watchdog untuk menjamin bubble optimistik mencapai status
    // terminal (FAILED) bila callback emit transport tidak pernah fire.
    let sendWatchdog: ReturnType<typeof setTimeout> | undefined;
    const clearSendWatchdog = () => {
      if (sendWatchdog) {
        clearTimeout(sendWatchdog);
        sendWatchdog = undefined;
      }
    };

    try {
      let ciphertext = '';
      let mkToStore: Uint8Array | undefined;
      let contentToEncrypt = data.content;

      if (contentToEncrypt) {
        try {
            const profileKey = await import('@lib/keychainDb').then(m => m.getProfileKey(user.id));
            let parsedObj: Record<string, unknown> | null = null;
            if (contentToEncrypt.trim().startsWith('{')) {
                try { const _parsedObj = JSON.parse(contentToEncrypt); parsedObj = isPlainObject(_parsedObj) ? _parsedObj : null; } catch {}
            }

            const myUser = useAuthStore.getState().user;
            const myEncryptedProfile = myUser?.encryptedProfile;
            // [docs/28 Tier 2 — B2] Waktu kirim PRESISI hanya boleh hidup di dalam
            // ciphertext — server menyimpan `createdAt` kasar. `sentAt` dibuang lagi
            // oleh captureSentAt() saat dekripsi dan TIDAK pernah sampai server.
            // Ambil dari bubble optimistik (jalur unggah file/voice membuat bubble
            // lebih dulu) supaya waktu di layar == waktu di ciphertext; fallback now.
            const pendingBubble = get().messages[conversationId]?.find(m => String(m.tempId) === String(actualTempId));
            const sentAt = typeof pendingBubble?.sentAt === 'number' ? pendingBubble.sentAt : Date.now();
            // [BUGFIX 2026-10-18] Auto-delete = pengirim MEMILIH timer; satu-satunya
            // sumber kebenarannya adalah `expiresAt` yang diisi messageInput store
            // (TTL server 14 hari selalu ada di `expiresAt` wire, jadi tidak bisa
            // dipakai sebagai penanda). Penanda ini ikut di dalam ciphertext supaya
            // penerima tahu pesan ini memang menghapus diri.
            const isAutoDelete = isAutoDeleteRequested;

            if (parsedObj && typeof parsedObj === 'object') {
                if (profileKey) parsedObj.profileKey = profileKey;
                if (myEncryptedProfile) parsedObj.encryptedProfile = myEncryptedProfile;
                parsedObj.sentAt = sentAt;
                if (isAutoDelete) parsedObj.autoDelete = true;
                contentToEncrypt = JSON.stringify(parsedObj);
            } else if (profileKey || isAutoDelete) {
                // Teks polos tanpa profileKey: hanya dibungkus bila ada sesuatu
                // yang harus dibawa (profil / penanda auto-delete) — jalur baca
                // (`stripProfileKey`) sudah menangani envelope
                // `{text, sentAt, autoDelete}` dan mengembalikannya sebagai teks.
                const obj: Record<string, unknown> = { text: contentToEncrypt, sentAt };
                if (profileKey) obj.profileKey = profileKey;
                if (myEncryptedProfile) obj.encryptedProfile = myEncryptedProfile;
                if (isAutoDelete) obj.autoDelete = true;
                contentToEncrypt = JSON.stringify(obj);
            }
            // Tanpa profileKey & tanpa timer → biarkan apa adanya; tampilan memakai
            // fallback `createdAt` server.
        } catch (e) {
            console.error("Failed to inject profile key", e);
        }

        // Save sender state before silent group message encryption to prevent
        // SYSTEM/GHOST messages from ratcheting the state used for user messages.
        const isSilentGroupMsg = conversation.isGroup && shouldBeSilent;
        let savedSenderState: any = null;
        if (isSilentGroupMsg) {
            const { getGroupSenderState } = await import('@lib/keychainDb');
            savedSenderState = await getGroupSenderState(conversationId);
        }
        const result = await encryptMessage(contentToEncrypt, conversationId, !!conversation.isGroup, undefined, `temp_${actualTempId}`);
        if (isSilentGroupMsg && savedSenderState) {
            const { saveGroupSenderState } = await import('@lib/keychainDb');
            await saveGroupSenderState(savedSenderState).catch(e => console.warn("Failed to restore sender state after silent msg", e));
        }
        ciphertext = result.ciphertext;
        
        // [FIX PERSISTENCE] Store MK for ALL chats (Group + 1on1)
        if (result.mk) {
             mkToStore = result.mk;
             await import('@utils/crypto').then(({ storeMessageKeySecurely }) => 
                 storeMessageKeySecurely(`temp_${actualTempId}`, mkToStore!)
             );
        }
      }

      const pushPayloads: Record<string, string> = {};
      try {
        const { getSodium } = await import('@lib/sodiumInitializer');
        const sodium = await getSodium();

        const myAuthUser = useAuthStore.getState().user;
        let myName = 'Someone';

        if (myAuthUser?.encryptedProfile) {
           try {
              const profileStore = (await import('@store/profile')).useProfileStore.getState();
              // We pass null for profileKey fallback internally inside decryptAndCache
              const myDecrypted = await profileStore.decryptAndCache(myAuthUser.id, myAuthUser.encryptedProfile);
              if (myDecrypted && myDecrypted.name !== "Encrypted User") {
                  myName = myDecrypted.name;
              }
           } catch (e) {
              console.error("Failed to decrypt own profile for push", e);
           }
        }

        // DO NOT generate push payload for silent messages (STORY_KEY, CALL_INIT, GHOST_SYNC, etc.)
        const silentPayload = parseSilent(data.content);
        const isSilentMessage = data.isSilent || silentPayload !== null;
        
        if (!isSilentMessage) {
            // Prepare the push content securely
            let pushBody: string;
            
            // Check for story_reply type and extract the text
            if (typeof data.content === 'string' && data.content.startsWith('{') && data.content.includes('"type":"story_reply"')) {
                try {
                    const metadata = JSON.parse(data.content) as { type?: string, text?: string };
                    if (metadata.type === 'story_reply' && metadata.text) {
                        pushBody = `📖 Story reply: ${metadata.text}`;
                    } else {
                        pushBody = '📖 Replied to your story';
                    }
                } catch {
                    pushBody = '📖 Replied to your story';
                }
            } else if (data.fileUrl || data.fileName) {
                pushBody = `Sent a file: ${data.fileName || 'Attachment'}`;
            } else if (data.isViewOnce) {
                pushBody = 'Sent a view-once message';
            } else if (typeof data.content === 'string' && data.content.trim()) {
                const maxLength = 100;
                pushBody = data.content.length > maxLength
                    ? data.content.substring(0, maxLength) + '...'
                    : data.content;
            } else {
                pushBody = 'Sent a secure message';
            }

            const pushData = JSON.stringify({ title: myName, body: pushBody, conversationId });
            const pushDataBytes = new TextEncoder().encode(pushData);

            // Encrypt for each recipient using Web Worker
            type PublicKeyInput = string | Uint8Array | { type: 'Buffer'; data: number[] } | ArrayBufferView;
            // [PQ-only] Perangkat hanya membawa identitas X-Wing; tidak ada
            // kunci klasik lagi. `pqPublicKey` opsional hanya karena payload
            // participant lama bisa belum membawa daftar perangkat lengkap.
            type DeviceData = { id: string, pqPublicKey?: PublicKeyInput | null };
            type ParticipantData = { 
                id: string, 
                userId?: string, 
                user?: { 
                    id?: string, // [P2] agar kompatibel dgn getParticipantUserId (weak-type)
                    devices?: DeviceData[], 
                    pqPublicKey?: PublicKeyInput | null
                }, 
                devices?: DeviceData[], 
                pqPublicKey?: PublicKeyInput | null
            };

            const decodePublicKey = (key: PublicKeyInput): Uint8Array => {
                if (typeof key !== 'string') {
                    if (typeof key === 'object' && key !== null && 'type' in key && (key as Record<string, unknown>).type === 'Buffer' && Array.isArray((key as Record<string, unknown>).data)) {
                        return new Uint8Array((key as Record<string, unknown>).data as number[]);
                    }
                    if (key instanceof Uint8Array || ArrayBuffer.isView(key)) {
                        return new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
                    }
                    throw new Error("Invalid public key type: " + typeof key);
                }
                try {
                    return sodium.from_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING);
                } catch {
                    try {
                        return sodium.from_base64(key, sodium.base64_variants.ORIGINAL);
                    } catch {
                        return sodium.from_base64(key, sodium.base64_variants.URLSAFE);
                    }
                }
            };

            // Kumpulkan semua (deviceId → kunci PQ bytes) dulu, lalu seal
            // PARALEL via Promise.all — sebelumnya sequential per device.
            const sealTargets: { deviceId: string; pqBytes: Uint8Array }[] = [];

            for (const p of conversation.participants as ParticipantData[]) {
               // [P2 NORMALISASI] (dulu p.userId||p.id).
               const targetUserId = getParticipantUserId(p);
               const userObj = p.user || p;

               if (targetUserId !== user.id) {
                   const targetDevices = userObj.devices || [];
                   for (const device of targetDevices) {
                       // Kunci per-device diutamakan; `userObj.pqPublicKey` adalah
                       // identitas perangkat utama dari serializer lama.
                       const targetPqPublicKey = device.pqPublicKey || userObj.pqPublicKey;
                       if (!targetPqPublicKey) continue;
                       try {
                           sealTargets.push({ deviceId: device.id, pqBytes: decodePublicKey(targetPqPublicKey) });
                       } catch (e) {
                           console.error(`Failed to parse PQ public key for device ${device.id}`, e);
                       }
                   }
               }
            }

            const { sealForDevice } = await import('@lib/pqBoxSeal');

            await Promise.all(sealTargets.map(async ({ deviceId, pqBytes }) => {
                try {
                    // [PQ-only] Push payload wajib sealed box v2 (X-Wing).
                    // Perangkat tanpa kunci PQ tidak masuk sealTargets; tidak ada
                    // lagi fallback `crypto_box_seal`.
                    const sealed = await sealForDevice(pushDataBytes, pqBytes);
                    pushPayloads[deviceId] = sodium.to_base64(sealed, sodium.base64_variants.URLSAFE_NO_PADDING);
                } catch (e) {
                    console.error(`Failed to seal push for device ${deviceId}`, e);
                }
            }));
        }
      } catch (e) {
        console.error("Failed to generate push payloads", e);
      }

      const payload = {
          ...data,
          content: ciphertext,
          sessionId: undefined,
          fileKey: undefined, fileName: undefined, fileType: undefined, fileSize: undefined,
          pushPayloads: Object.keys(pushPayloads).length > 0 ? pushPayloads : undefined
      };

      const socket = transportClient;
      const isConnected = socket?.connected;

      if (!isConnected && !isReactionPayload) {
        const queueMsg = { ...payload, id: asMessageId(`temp_${actualTempId}`), tempId: actualTempId, conversationId: asConversationId(conversationId), senderId: asUserId(user.id), createdAt: new Date().toISOString() } as Message;
        await addToQueue(conversationId, queueMsg, actualTempId);
        return;
      }

      const myUserId = useAuthStore.getState().user?.id;
      const sendPayload: MessageSendPayload = {
        conversationId: asConversationId(conversationId),
        content: payload.content || "", 
        tempId: actualTempId,
        sessionId: payload.sessionId ?? undefined,
        expiresAt: payload.expiresAt ?? undefined,
        pushPayloads: payload.pushPayloads ?? undefined,
        repliedToId: payload.repliedToId ?? undefined,
        isViewOnce: payload.isViewOnce ?? false,
        // [P2 NORMALIZATION] (was p.userId||p.id). Never send to yourself: the
        // token server has no senderId to drop you from the list.
        targetRecipients: conversation.participants
          .map(getParticipantUserId)
          .filter((id) => id !== myUserId),
        deleteSecret,
        // [T1] Grup metadata v2: pseudonym pengirim (server simpan verbatim).
        // [docs/28 Tier 4] `ensureMyPseudonym` menghidrasi peta dari metadata
        // bila store belum punya — tanpa itu server jatuh ke fallback userId.
        senderPseudonym: conversation.isGroup ? await ensureMyPseudonym(conversationId) : undefined,
        // [T3b TOKEN-FIRST] Piggyback token target — server mendaftarkan row
        // keanggotaan (token-keyed) untuk penerima yang belum punya. Peta di
        // sini keyed by userId server-side (routing), token datang dari
        // encrypted metadata (server tidak bisa men-generate sendiri).
        targetDeliveryTokens: conversation.isGroup ? buildTargetDeliveryTokens(conversation) : undefined
      };

      // [BUG-FIX H1] Sabuk-dan-gesper: jika callback emit transport tidak pernah
      // fired (mis. transport mati di tengah pengiriman), paksa bubble optimistik
      // menuju status terminal FAILED agar tidak menggantung di 'SENDING' selamanya.
      sendWatchdog = setTimeout(() => {
        if (!isReactionPayload && !shouldBeSilent) {
          const pending = get().messages[conversationId]?.find(
            (m) => m.id === `temp_${actualTempId}` || m.tempId === actualTempId
          );
          if (pending && pending.status === 'SENDING') {
            get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true, status: 'FAILED' });
            toast.error(i18n.t('errors:failed_to_send_message_timeout', 'Failed to send message (Timeout).'));
          }
        }
        sendWatchdog = undefined;
      }, 20000);

      sendConversationMessage(
        conversationId,
        sendPayload,
        async (err: unknown, res: { ok: boolean, msg?: RawServerMessage, error?: string }) => {
          clearSendWatchdog();
          if (err) {
              console.error("Socket timeout or error:", err);
              if (!isReactionPayload && !shouldBeSilent) {
                  get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true, status: 'FAILED' });
                  toast.error(i18n.t('errors:failed_to_send_message_timeout', 'Failed to send message (Timeout).'));
              } else if (isReactionPayload) {
                  const reactionData = parseReaction(data.content);
                  if (reactionData) {
                      get().removeLocalReaction(conversationId, reactionData.targetMessageId, `temp_react_${actualTempId}`);
                  }
              }
              return;
          }

          if (res.ok && res.msg) {
              
            // 1. Pindah Kunci Dekripsi Segera
            const msgId = res.msg.id;
            import('@utils/crypto').then(async ({ retrieveMessageKeySecurely, storeMessageKeySecurely, deleteMessageKeySecurely }) => {
                const mk = await retrieveMessageKeySecurely(`temp_${actualTempId}`);
                if (mk) {
                    await storeMessageKeySecurely(msgId, mk);
                    await deleteMessageKeySecurely(`temp_${actualTempId}`);
                }
            }).catch(captureAndLog);

            // 2. Tangani Reaksi (Tanpa Gelembung Chat)
            if (isReactionPayload) {
                const reactionData = parseReaction(data.content);
                if (reactionData) {
                    const tempReactionId = `temp_react_${actualTempId}`;
                    get().replaceOptimisticReaction(conversationId, reactionData.targetMessageId, tempReactionId, {
                        ...reactionData,
                        id: res.msg.id, 
                        userId: user.id,
                        isMessage: true
                    });
                }
                return; // KELUAR DI SINI (Jangan buat bubble chat)
            }

            // 3. Tangani Pesan Siluman (Edit/Unsend/Story/Call)
            if (shouldBeSilent) {
                return; // KELUAR DI SINI (Jangan buat bubble chat agar JSON mentah tidak bocor)
            }

            // 4. Proses Pesan Chat Normal
            const tempIdStr = `temp_${actualTempId}`;
            const existingMsg = get().messages[conversationId]?.find(m => 
                 m.id === tempIdStr || m.tempId === actualTempId
            );

            let realFileUrl = existingMsg?.fileUrl;
            let realFileKey = existingMsg?.fileKey;
            try {
                if (data.content && typeof data.content === 'string' && data.content.startsWith('{')) {
                    const meta = JSON.parse(data.content) as { type?: string, url?: string, key?: string, name?: string, size?: number, mimeType?: string, text?: string, storyAuthorId?: string, isReply?: boolean, storyText?: string, hasMedia?: boolean };
                    if (meta.type === 'file' && meta.url) {
                        realFileUrl = meta.url;
                        realFileKey = meta.key;
                    }
                }
            } catch {}

            let finalContent = existingMsg !== undefined ? existingMsg.content : res.msg!.content;
            
            // Sealed Sender: pastikan senderId pesan kita sendiri tidak kosong
            if (!res.msg!.senderId && existingMsg?.senderId) {
                res.msg!.senderId = existingMsg.senderId;
            }

            // Jaring pengaman: Dekripsi Diri Sendiri
            if (finalContent && typeof finalContent === 'string' && finalContent.trim().startsWith('{') && finalContent.includes('"ciphertext"')) {
                 finalContent = "🔒 You sent this message (Encrypted)";
                 import('@utils/crypto').then(async ({ retrieveMessageKeySecurely }) => {
                     try {
                         // Kita ambil dari msgId karena kunci sudah dipindah di langkah 1
                         const mk = await retrieveMessageKeySecurely(msgId);
                         if (mk) {
                             const { worker_crypto_secretbox_xchacha20poly1305_open_easy } = await import('@lib/crypto-worker-proxy');
                             const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
                             
                             const parsed = JSON.parse(String(res.msg!.content)) as { ciphertext?: string };
                             const ciphertext = parsed.ciphertext;
                             if (ciphertext) {
                                 const combined = sodium.from_base64(ciphertext, sodium.base64_variants.URLSAFE_NO_PADDING);
                                 const nonce = combined.slice(0, 24);
                                 const encrypted = combined.slice(24);
                                 const decryptedBytes = await worker_crypto_secretbox_xchacha20poly1305_open_easy(encrypted, nonce, mk);
                                 const plainText = sodium.to_string(decryptedBytes);
                                 get().updateMessage(conversationId, res.msg!.id, { content: plainText });
                             }
                         }
                     } catch (e) {
                         console.error("Async self-decrypt failed in callback:", e);
                     }
                 }).catch(captureAndLog);
            }            const updatedMsg: Partial<Message> = {
                ...res.msg,
                id: asMessageId(res.msg.id),
                conversationId: asConversationId(res.msg.conversationId),
                senderId: asUserId(res.msg.senderId),
                sender: res.msg.sender ? { ...res.msg.sender, id: asUserId(res.msg.sender.id) } : undefined,
                repliedToId: res.msg.repliedToId ? asMessageId(res.msg.repliedToId) : undefined,
                tempId: typeof res.msg.tempId === 'number' ? res.msg.tempId : undefined,
                content: finalContent,
                repliedTo: existingMsg?.repliedTo,
                isBlindAttachment: existingMsg?.isBlindAttachment,
                // [docs/28 Tier 2 — B2] jangan hilangkan waktu presisi bubble sendiri
                // (balikan server tidak memuat sentAt; ia hidup di ciphertext).
                sentAt: existingMsg?.sentAt,
                fileUrl: realFileUrl,
                fileKey: realFileKey,
                fileName: existingMsg?.fileName,
                fileType: existingMsg?.fileType,
                fileSize: existingMsg?.fileSize,
                duration: existingMsg?.duration,
                status: 'SENT' as const
            };
            
            // Ubah bubble optimistik menjadi bubble permanen
            get().replaceOptimisticMessage(conversationId, actualTempId, updatedMsg);

          } else if (!res.ok) {
              if (!isReactionPayload && !shouldBeSilent) {
                  get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true, status: 'FAILED' });
                  // [2026-10-27] `res.error` adalah kode mesin (bisa ber-prefix
                  // ": kalimat"). Dulu string itu ditampilkan mentah — pengguna
                  // melihat `SANDBOX_LIMIT_REACHED: …` tanpa tahu harus apa.
                  // Batas sandbox adalah KEADAAN (bertahan sampai verifikasi),
                  // jadi yang tampil adalah banner dengan CTA; toast hanya umpan
                  // balik langsung untuk kegagalan lain.
                  if (reportSandboxLimit(res.error)) {
                      toast.error(i18n.t('errors:api_unverified_limited', 'Unverified accounts are limited. Verify your account to unlock this.'));
                  } else if (res.error) {
                      toast.error(formatApiErrorCode(res.error, apiErrorTranslator((key, opts) => i18n.t(key, opts))) ?? i18n.t('errors:api_unknown'));
                  }
              } else if (isReactionPayload) {
                  const reactionData = parseReaction(data.content);
                  if (reactionData) {
                      get().removeLocalReaction(conversationId, reactionData.targetMessageId, `temp_react_${actualTempId}`);
                  }
                  toast.error(i18n.t('errors:failed_to_send_reaction', 'Failed to send reaction'));
              }
          }
        });

    } catch (error) {
      clearSendWatchdog();
      console.error("Failed to encrypt/send:", error);
      if (!isReactionPayload) {
         get().updateMessage(conversationId, `temp_${actualTempId}`, { error: true, status: 'FAILED' });
      } else {
          const reactionData = parseReaction(data.content);
          if (reactionData) {
              get().removeLocalReaction(conversationId, reactionData.targetMessageId, `temp_react_${actualTempId}`);
          }
      }
    }
  },

  processOfflineQueue: async () => {
    // [ROBUSTNESS] Satu loop drain pada satu waktu (lihat komentar di atas).
    if (offlineQueueBusy) {
      offlineQueueRerunNeeded = true;
      return;
    }
    offlineQueueBusy = true;
    try {
    const queue = await getQueueItems();
    if (queue.length === 0) return;

    const socket = transportClient;
    if (!socket?.connected) return;

    // BATCH: tandai semua item queue sebagai SENDING dalam 1 set() + 1 vault write
    // (sebelumnya: updateMessage per item → N set + N persist).
    const sendingBatch: Message[] = [];
    for (const item of queue) {
      const existing = get().messages[item.conversationId]?.find(m => m.id === `temp_${item.tempId}`);
      if (existing) sendingBatch.push({ ...existing, status: 'SENDING', error: false });
    }
    if (sendingBatch.length > 0) {
      set(state => {
        const convUpdates = new Map<string, Message[]>();
        for (const m of sendingBatch) {
          const list = convUpdates.get(m.conversationId) || [...(state.messages[m.conversationId] || [])];
          const idx = list.findIndex(x => x.id === m.id);
          if (idx !== -1) { list[idx] = m; convUpdates.set(m.conversationId, list); }
        }
        return { messages: { ...state.messages, ...Object.fromEntries(convUpdates) } };
      });
      shadowVault.upsertMessages(sendingBatch).catch(captureAndLog);
    }

    for (const item of queue) {
      const { tempId, conversationId, data, attempt } = item;
      
      if (attempt > 5) {
        console.warn(`[Queue] Dropping message ${tempId} after too many retries.`);
        await removeFromQueue(tempId);
        get().updateMessage(conversationId, `temp_${tempId}`, { error: true, status: 'FAILED' });
        continue;
      }

      // PENGATURAN PAYLOAD DENGAN FALLBACK AMAN
      // queue item 'data' is basically the original payload mixed into a Message object
      const payloadData = data as Partial<Message> & { 
          sessionId?: string; 
          pushPayloads?: Record<string, string> 
      };

      // [OPAQUE MAILBOX FIX] Populate targetRecipients for ALL conversations
      // so offline-queued messages get forwarded to the right participants.
      let targetRecipients: string[] | undefined;
      const myUserId = useAuthStore.getState().user?.id;
      const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
      if (conv?.participants && conv.participants.length > 0) {
          // [P2 NORMALIZATION] (was p.userId||p.id). Self is not relayed.
          targetRecipients = conv.participants
            .map(getParticipantUserId)
            .filter((id) => id !== myUserId);
      } else if (conv?.isGroup) {
          // Group with empty participants: fallback to cache (Opaque Mailbox)
          const { getCachedGroupParticipants } = await import('@lib/keychainDb');
          const cachedUserIds = await getCachedGroupParticipants(conversationId);
          if (cachedUserIds && cachedUserIds.length > 0) {
              targetRecipients = cachedUserIds;
          }
      }

      const sendPayload: MessageSendPayload = {
          conversationId: asConversationId(conversationId),
          content: payloadData.content || "",
          tempId: tempId,
          sessionId: payloadData.sessionId ?? undefined,
          expiresAt: payloadData.expiresAt ?? undefined,
          pushPayloads: payloadData.pushPayloads ?? undefined,
          repliedToId: payloadData.repliedToId ?? undefined,
          isViewOnce: payloadData.isViewOnce ?? false,
          targetRecipients,
          // [T1] Grup dengan metadata v2: kirim pseudonym (server menyimpan
          // verbatim). [docs/28 Tier 4] tanpa pseudonym server menyimpan userId
          // TER-SEAL (bukan mentah) — peta dihidrasi dulu agar tidak terjadi.
          senderPseudonym: await ensureMyPseudonym(conversationId),
          // [T3b TOKEN-FIRST] Sama seperti jalur live — piggyback token target
          // agar penerima offline baru tetap terdaftar (token-keyed row).
          targetDeliveryTokens: conv?.isGroup ? buildTargetDeliveryTokens(conv) : undefined
      };

      await new Promise<void>((resolve) => {
        const timeoutId = setTimeout(() => {
          console.error(`[Queue] Timeout waiting for ACK for message ${tempId}`);
          updateQueueAttempt(tempId, attempt + 1).then(() => resolve());
        }, 5000);

        sendConversationMessage(conversationId, sendPayload, async (err: unknown, res: { ok: boolean, msg?: RawServerMessage, error?: string }) => {
          clearTimeout(timeoutId);
          if (!err && res && res.ok && res.msg) {
            await removeFromQueue(tempId);

            // 1. Pindah Kunci Dekripsi
            const msgId = res.msg.id;
            import('@utils/crypto').then(async ({ retrieveMessageKeySecurely, storeMessageKeySecurely, deleteMessageKeySecurely }) => {
                const mk = await retrieveMessageKeySecurely(`temp_${tempId}`);
                if (mk) {
                    await storeMessageKeySecurely(msgId, mk);
                    await deleteMessageKeySecurely(`temp_${tempId}`);
                }
            }).catch(captureAndLog);

            // Tentukan status silent berdasarkan payload asli
            const silentPayload = parseSilent(payloadData.content);
            const isReactionPayload = !!parseReaction(payloadData.content);
            const isEditPayload = !!parseEdit(payloadData.content);
            
            const isCallInit = silentPayload?.type === 'CALL_INIT';
            const isGhostSync = silentPayload?.type === 'GHOST_SYNC';
            const isUnsend = silentPayload?.type === 'UNSEND';
            const isReactionRemove = silentPayload?.type === 'reaction_remove';
            const isSystemKeyRequest = silentPayload?.type === 'SYSTEM_KEY_REQUEST' || (typeof payloadData.content === 'string' && payloadData.content.includes('SYSTEM_KEY_REQUEST')) || (typeof payloadData.content === 'string' && payloadData.content.includes('GROUP_KEY_DISTRIBUTION'));

            const shouldBeSilent = payloadData.isSilent || isCallInit || isGhostSync || isUnsend || isReactionRemove || isEditPayload || isReactionPayload || isSystemKeyRequest;

            // 2. Tangani Reaksi (Tanpa Bubble)
            if (isReactionPayload) {
                const reactionData = parseReaction(payloadData.content);
                if (reactionData) {
                    const tempReactionId = `temp_react_${tempId}`;
                    get().replaceOptimisticReaction(conversationId, reactionData.targetMessageId, tempReactionId, {
                        id: res.msg.id, 
                        emoji: reactionData.emoji,
                        userId: useAuthStore.getState().user!.id,
                        isMessage: true
                    });
                }
                resolve();
                return;
            }

            // 3. Tangani Pesan Siluman (Keluarkan dari antrean layar)
            if (shouldBeSilent) {
                resolve();
                return;
            }

            // The sender has persisted this message too. Without this ack the
            // erasure floor stalls in a conversation where only the other side
            // acknowledges (docs/44 §44.22).
            notePayloadAcked(conversationId, res.msg.seq);

            // 4. Proses Pesan Normal
            const existingMsg = get().messages[conversationId]?.find(m => m.id === `temp_${tempId}` || m.tempId === tempId || m.id === res.msg!.id);
            
            let realFileUrl = existingMsg?.fileUrl;
            let realFileKey = existingMsg?.fileKey;
            try {
                if (payloadData.content && typeof payloadData.content === 'string' && payloadData.content.startsWith('{')) {
                    const meta = JSON.parse(payloadData.content) as { type?: string, url?: string, key?: string, name?: string, size?: number, mimeType?: string, text?: string, storyAuthorId?: string, isReply?: boolean, storyText?: string, hasMedia?: boolean };
                    if (meta.type === 'file' && meta.url) {
                        realFileUrl = meta.url;
                        realFileKey = meta.key;
                    }
                }
            } catch {}

            let finalContent = existingMsg !== undefined ? existingMsg.content : res.msg!.content;
            
            if (finalContent && typeof finalContent === 'string' && finalContent.trim().startsWith('{') && finalContent.includes('"ciphertext"')) {
                 finalContent = "🔒 You sent this message (Encrypted)";
                 import('@utils/crypto').then(async ({ retrieveMessageKeySecurely }) => {
                     try {
                         const mk = await retrieveMessageKeySecurely(msgId);
                         if (mk) {
                             const { worker_crypto_secretbox_xchacha20poly1305_open_easy } = await import('@lib/crypto-worker-proxy');
                             const sodium = await import('@lib/sodiumInitializer').then(m => m.getSodium());
                             
                             const parsed = JSON.parse(String(res.msg!.content)) as { ciphertext?: string };
                             const ciphertext = parsed.ciphertext;
                             if (ciphertext) {
                                 const combined = sodium.from_base64(ciphertext, sodium.base64_variants.URLSAFE_NO_PADDING);
                                 const nonce = combined.slice(0, 24);
                                 const encrypted = combined.slice(24);
                                 const decryptedBytes = await worker_crypto_secretbox_xchacha20poly1305_open_easy(encrypted, nonce, mk);
                                 const plainText = sodium.to_string(decryptedBytes);
                                 get().updateMessage(conversationId, res.msg!.id, { content: plainText });
                             }
                         }
                     } catch (e) {
                         console.error("Async self-decrypt failed in offline queue callback:", e);
                     }
                 }).catch(captureAndLog);
            }            const updatedMsg: Partial<Message> = {
                ...res.msg,
                id: asMessageId(res.msg.id),
                conversationId: asConversationId(res.msg.conversationId),
                senderId: asUserId(res.msg.senderId),
                sender: res.msg.sender ? { ...res.msg.sender, id: asUserId(res.msg.sender.id) } : undefined,
                repliedToId: res.msg.repliedToId ? asMessageId(res.msg.repliedToId) : undefined,
                tempId: typeof res.msg.tempId === 'number' ? res.msg.tempId : undefined,
                content: finalContent,
                repliedTo: existingMsg?.repliedTo,
                isBlindAttachment: existingMsg?.isBlindAttachment,
                // [docs/28 Tier 2 — B2] pertahankan waktu kirim presisi bubble ini.
                sentAt: existingMsg?.sentAt,
                fileUrl: realFileUrl,
                fileKey: realFileKey,
                fileName: existingMsg?.fileName,
                fileType: existingMsg?.fileType,
                fileSize: existingMsg?.fileSize,
                duration: existingMsg?.duration,
                status: 'SENT' as const
            };
            
            get().replaceOptimisticMessage(conversationId, tempId, updatedMsg);

          } else {
            console.error(`[Queue] Failed to send queued message ${tempId}:`, res.error);
            await updateQueueAttempt(tempId, attempt + 1);
          }
          resolve(); 
        });
      });

      await new Promise(r => setTimeout(r, 100));
    }
    } finally {
      offlineQueueBusy = false;
      // Item yang masuk selama drain berjalan diproses segera setelahnya.
      // Fire-and-forget + catch: rejection rerun tidak boleh menggantung.
      if (offlineQueueRerunNeeded) {
        offlineQueueRerunNeeded = false;
        get().processOfflineQueue().catch(captureAndLog);
      }
    }
  },

  uploadFile: async (conversationId, file) => {
    const { user, hasRestoredKeys } = useAuthStore.getState();
    if (!user) return;

    if (!hasRestoredKeys) {
      toast.error(i18n.t('errors:you_must_restore_your_keys_from_your_rec', 'You must restore your keys from your recovery phrase before you can send files.'));
      return;
    }
    
    const conversation = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    if (!conversation) {
      toast.error(i18n.t('errors:conversation_not_found', 'Conversation not found.'));
      return;
    }

    const { addActivity, updateActivity, removeActivity } = useDynamicIslandStore.getState();
    const activity: Omit<UploadActivity, 'id'> = { type: 'upload', fileName: file.name, progress: 0 };
    const uploadId = addActivity(activity);
    const tempId = Date.now();
    
    const optimisticMessage: Message = {
      id: asMessageId(`temp_${tempId}`),
      tempId: tempId,
      optimistic: true,
      sender: user,
      senderId: asUserId(user.id),
      createdAt: new Date().toISOString(),
      // [docs/28 Tier 2 — B2] presisi waktu kirim bubble unggahan.
      sentAt: Date.now(),
      conversationId: asConversationId(conversationId),
      reactions: [],
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type,
      fileUrl: URL.createObjectURL(file) 
    };
    get().addOptimisticMessage(conversationId, optimisticMessage);
    useConversationStore.getState().updateConversationLastMessage(conversationId, optimisticMessage);
    
    try {
      updateActivity(uploadId, { progress: 5 });

      // [PRIVACY 2026-12-01] Jalur upload store juga wajib melewati sanitizer;
      // jangan biarkan jalur cadangan mengirim EXIF mentah.
      const { prepareMediaForUpload } = await import('@lib/mediaUpload');
      const prepared = await prepareMediaForUpload(file);
      const fileToProcess = prepared.file;
      if (prepared.warning) {
        toast.error(i18n.t(
          prepared.warning === 'video' ? 'chat:metadata_notice.video' : 'chat:metadata_notice.document',
        ), { duration: 7000 });
      }

      const { encryptedBlob, key: fileKey } = await encryptFile(fileToProcess);
      
      updateActivity(uploadId, { progress: 20 });

      const presignedRes = await api<{ uploadUrl: string, publicUrl: string, key: string }>('/api/uploads/presigned', {
          method: 'POST',
          body: JSON.stringify({
              fileType: 'application/octet-stream',
              folder: 'attachments',
              fileSize: encryptedBlob.size
          })
      });

      updateActivity(uploadId, { progress: 30 });

      await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', presignedRes.uploadUrl, true);
          xhr.setRequestHeader('Content-Type', 'application/octet-stream'); 
          
          xhr.upload.onprogress = (e) => {
              if (e.lengthComputable) {
                  const percentComplete = (e.loaded / e.total) * 60; 
                  updateActivity(uploadId, { progress: 30 + percentComplete });
              }
          };
          
          xhr.onload = () => {
              if (xhr.status === 200) resolve();
              // [2026-10-27] Simpan status HTTP: R2 menolak dengan 413/403, dan
              // tanpa status itu toast hanya bisa bilang "gagal upload" generik.
              else reject(new ApiError(xhr.status, 'Upload failed'));
          };
          
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send(encryptedBlob);
      });

      updateActivity(uploadId, { progress: 95 });

      const metadata = {
          type: 'file',
          url: presignedRes.publicUrl,
          key: fileKey,
          name: fileToProcess.name,
          size: fileToProcess.size,
          mimeType: fileToProcess.type
      };

      await get().sendMessage(conversationId, {
          content: JSON.stringify(metadata),
          fileName: file.name,
          fileType: file.type
      }, tempId);
      
      updateActivity(uploadId, { progress: 100 });
      setTimeout(() => removeActivity(uploadId), 1000);

    } catch (error) {
      removeActivity(uploadId);
      console.error("File upload failed:", error);
      // 413/403 punya kalimat sendiri (api_too_large / api_forbidden); tanpa
      // detail server, pakai kalimat konteks berisi nama berkas.
      reportSandboxLimit(error);
      toast.error(
        formatApiErrorOr(
          error,
          apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)),
          i18n.t('errors:failed_to_upload_file', `Failed to upload ${file.name}.`, { filename: file.name })
        )
      );
      set(state => ({
        messages: {
          ...state.messages,
          [conversationId]: state.messages[conversationId]?.map(m => m.tempId === tempId ? { ...m, error: true } : m) || [],
        },
      }));
    }
  },

  loadMessagesForConversation: async (id) => {
    if (id.startsWith('burner_')) return;

    // ✅ FIX: Mencegah eksekusi ganda (misal karena React StrictMode / useEffect ganda) yang merusak state ratchet
    if (get().isFetchingMore[id]) return;
    
    // Set lock synchronously sebelum await apapun!
    set(state => ({ isFetchingMore: { ...state.isFetchingMore, [id]: true } }));



    // 1. TAMPILKAN DARI LOCAL VAULT (INDEXEDDB) DULU (Instan 0ms!)
    let localWasEmpty = true;
    try {
      const localMessagesRaw = await shadowVault.getMessagesByConversation(id, 50);
      if (localMessagesRaw.length > 0) {
          localWasEmpty = false;
          const localProcessed = processMessagesAndReactions(localMessagesRaw, []);
          const localEnriched = enrichMessagesWithSenderProfile(id, localProcessed);
          set(state => ({
              messages: { ...state.messages, [id]: localEnriched },
              hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true }
          }));
      }
    } catch (e) {
      console.error("[Local Vault] Failed to load messages from IndexedDB:", e);
    }

    // 2. SINKRONISASI BACKGROUND: Cek apakah ada surat tertunda di server.
    // [PAGINATION] Backfill bounded: user yang offline lama di grup aktif bisa
    // punya >250 pesan tertunda. Fetch berulang dengan cursor ?before sampai
    // hasMore=false ATAU batas MAX_BACKFILL_PAGES tercapai — sisanya di-fetch
    // lazy via loadPreviousMessages (server fallback) saat user scroll ke atas.
    try {
      const MAX_BACKFILL_PAGES = 4;   // 4 × 250 = 1000 pesan per sync cycle
      const MERGE_WINDOW = 150;       // selaras MAX_MESSAGES_IN_RAM

      let allFetched: Message[] = [];
      let serverHasMore = false;
      let cursor: string | null = null;

      for (let pageIndex = 0; pageIndex < MAX_BACKFILL_PAGES; pageIndex++) {
        const cursorParam: string = cursor ? `&before=${encodeURIComponent(cursor)}` : '';
        const res = await conversationFetch<{ items: Message[]; hasMore?: boolean; nextCursor?: string | null }>(
          id,
          `/api/messages/${id}?limit=250${cursorParam}`,
        );
        const pageItems = res.items || [];
        allFetched = allFetched.concat(pageItems);
        serverHasMore = res.hasMore === true;
        cursor = res.nextCursor || null;
        if (!serverHasMore || !cursor || pageItems.length === 0) break;
      }
      // Backfill berhenti karena batas halaman (bukan karena habis) → tandai
      // agar scroll-to-top bisa melanjutkan dari server.
      if (serverHasMore && cursor) {
        set(state => ({ serverHasMore: { ...state.serverHasMore, [id]: true } }));
      }

      // Dedupe antar halaman (system messages di-include di setiap halaman).
      const fetchedMessages = allFetched.length > 1
        ? Array.from(new Map(allFetched.map(m => [m.id, m])).values())
        : allFetched;

      if (fetchedMessages.length > 0) {
        const processedMessages: Message[] = [];

        // ✅ FIX: URUTKAN KRONOLOGIS SEBELUM DEKRIPSI (Gunakan ID sebagai tie-breaker untuk stabilitas)
        fetchedMessages.sort((a, b) => {
            // [docs/28 Tier 2 — B1] urutan utama = seq (baris legacy seq=0 →
            // jatuh ke tie-break waktu di bawah).
            const orderDiff = compareMessagesByOrder(a, b);
            if (orderDiff !== 0) return orderDiff;
            
            // Jika di detik yang sama, proses Control Message DULUAN agar kunci terdistribusi sebelum mendekripsi normal message
            const aIsMeta = a.type === 'SYSTEM' && (typeof a.content === 'string' && a.content.includes('"type":"METADATA_UPDATED"'));
            const bIsMeta = b.type === 'SYSTEM' && (typeof b.content === 'string' && b.content.includes('"type":"METADATA_UPDATED"'));
            if (aIsMeta && !bIsMeta) return -1;
            if (!aIsMeta && bIsMeta) return 1;
            const aIsControl = a.type === 'SYSTEM' && (typeof a.content === 'string' && (a.content.includes('GROUP_KEY_DISTRIBUTION') || a.content.includes('"type":"GROUP_KEY"')));
            const bIsControl = b.type === 'SYSTEM' && (typeof b.content === 'string' && (b.content.includes('GROUP_KEY_DISTRIBUTION') || b.content.includes('"type":"GROUP_KEY"')));
            if (aIsControl && !bIsControl) return -1;
            if (!aIsControl && bIsControl) return 1;

            if (a.tempId && b.tempId) {
                const tempA = Number(a.tempId);
                const tempB = Number(b.tempId);
                if (!isNaN(tempA) && !isNaN(tempB) && tempA !== tempB) {
                    return tempA - tempB;
                }
            }

            return a.id.localeCompare(b.id);
        });

        // 1. PROSES SEMUA PESAN DALAM SATU LOOP UNTUK MENJAGA URUTAN KRONOLOGIS STATE KRIPTOGRAFI
        for (const message of fetchedMessages) {
          try {
            // Tangani Pesan Kontrol Langsung
            if (message.type === 'SYSTEM' && message.content && (message.content.includes('GROUP_KEY_DISTRIBUTION') || message.content.includes('"type":"GROUP_KEY"'))) {
                 try {
                    const payload = JSON.parse(message.content || '{}') as SystemMessagePayload;
                    if (payload.type === 'GROUP_KEY_DISTRIBUTION' || payload.type === 'GROUP_KEY') {
                      // [26.9 RBAC] Amplop admin capability token — serahkan ke
                      // storeReceivedSessionKey (hook tryReceiveAdminToken yang
                      // unseal + cache), JANGAN diproses sebagai chain key.
                      if ((payload as { adminToken?: boolean }).adminToken) {
                        try {
                          const { storeReceivedSessionKey } = await import('@utils/crypto');
                          await storeReceivedSessionKey({
                            ...payload,
                            type: 'GROUP_KEY',
                            conversationId: message.conversationId || payload.conversationId || '',
                            senderId: message.senderId || payload.senderId || '',
                            encryptedKey: (payload as { encryptedKey?: string; key?: string }).encryptedKey || (payload as { key?: string }).key || '',
                            senderDeviceKey: (payload as { senderDeviceKey?: string }).senderDeviceKey,
                          });
                        } catch (e) {
                          console.warn('[Offline Sync] Failed to process admin token envelope:', e);
                        }
                        continue;
                      }
                      console.debug('[Offline Sync] Memproses Kunci Distribusi untuk conversation:', message.conversationId || payload.conversationId);

                      const { getMyPqIdentityKeyB64 } = await import('@utils/crypto');
                      const myIdentityKeyB64 = await getMyPqIdentityKeyB64();

                      const myId = useAuthStore.getState().user?.id;
                      const myDistributions = payload.distributions?.filter((d: { targetUserId?: string; userId: string; encryptedKey?: string; key?: string; senderDeviceKey?: string; targetDeviceKey?: string; }) => 
                          (d.targetUserId === myId || d.userId === myId) &&
                          (!d.targetDeviceKey || d.targetDeviceKey === myIdentityKeyB64)
                      ) || [];
                      let success = false;

                      if (myDistributions.length > 0) {
                          for (const dist of myDistributions) {
                              const extractedKey = dist.encryptedKey || dist.key;
                              if (!extractedKey) continue;
                              try {
                                  const { storeReceivedSessionKey } = await import('@utils/crypto');
                                  const senderIdToUse = message.senderId || payload.senderId || "";
                                  await storeReceivedSessionKey({
                                      ...payload,
                                      type: 'GROUP_KEY',
                                      conversationId: message.conversationId || payload.conversationId || "",
                                      senderId: senderIdToUse,
                                      encryptedKey: extractedKey,
                                      senderDeviceKey: dist.senderDeviceKey || payload.senderDeviceKey,
                                      senderSigningKeyV2: (dist as { senderSigningKeyV2?: string }).senderSigningKeyV2 || (payload as { senderSigningKeyV2?: string }).senderSigningKeyV2
                                  });
                                  success = true;
                                  break; // Kunci valid untuk device ini
                              } catch {
                                  // Abaikan jika device salah
                              }
                          }
                    } else if (payload.encryptedKey || payload.key) {
                        // [T2 FIX #11 2026-09-29] Filter target SEBELUM unseal —
                        // envelope fulfilled_key disimpan sebagai SATU baris SYSTEM
                        // per pasangan (requester, device). Tanpa filter, SETIAP
                        // member mencoba membuka envelope yang dienkripsi untuk
                        // device lain → pq_box_seal_open gagal ("ciphertext cannot
                        // be decrypted using that key") → di-retry tiap sync +
                        // spam emitGroupKeyRequest ke pengirim (terlihat di log
                        // 2-browser 2026-09-29).
                        // CATATAN: `targetDeviceKey` di envelope persist adalah
                        // Device ID (dari bundle.deviceId), BUKAN identityKey.
                        // [AUDIT 2026-10-20] Device ID lokal bisa STALE (DB test
                        // di-wipe / clear site data → Device.id baru) sehingga
                        // envelope sah untuk perangkat ini ikut terbuang. Karena
                        // itu server juga menyegel `targetIdentityKey` (identity
                        // key X25519 perangkat); identitas itu stabil lintas
                        // re-register, jadi cocokkan keduanya.
                        const targetKey = (payload as { targetDeviceKey?: string }).targetDeviceKey;
                        const targetIdentityKey = (payload as { targetIdentityKey?: string }).targetIdentityKey;
                        const myDeviceId = localStorage.getItem('deviceId');
                        let myIdentityKeyB64: string | null = null;
                        if (targetKey || targetIdentityKey) {
                            try {
                                const { getMyPqIdentityKeyB64 } = await import('@utils/crypto');
                                myIdentityKeyB64 = await getMyPqIdentityKeyB64();
                            } catch {
                                myIdentityKeyB64 = null;
                            }
                        }
                        const addressedToMe =
                            !targetKey
                            || (myDeviceId !== null && targetKey === myDeviceId)
                            || (targetIdentityKey !== undefined && myIdentityKeyB64 !== null && targetIdentityKey === myIdentityKeyB64)
                            || (myIdentityKeyB64 !== null && targetKey === myIdentityKeyB64);
                        if (!addressedToMe) {
                            console.debug(`[Offline Sync] Skip GROUP_KEY envelope untuk device lain (${String(targetKey).slice(0, 8)}…)`);
                            continue;
                        }
                        try {
                            // [T2] Pesan kontrol pairwise disimpan di virtual conv `<group>:pw:<peer>` —
                            // normalisasi ke conversation grup asli sebelum store.
                            const finalConvId = (message.conversationId || payload.conversationId || "").replace(/:pw:[A-Za-z0-9_-]+$/, '');
                            const finalSenderId = message.senderId || payload.senderId || "";
                            const finalEncKey = (payload.encryptedKey || payload.key || "");
                            const { storeReceivedSessionKey } = await import('@utils/crypto');
                            await storeReceivedSessionKey({
                                ...payload,
                                type: 'GROUP_KEY',
                                conversationId: finalConvId,
                                senderId: finalSenderId,
                                encryptedKey: finalEncKey,
                                senderDeviceKey: payload.senderDeviceKey,
                                // [PQ v4 Fase 1.5] Kunci verifikasi ML-DSA pengirim.
                                senderSigningKeyV2: (payload as { senderSigningKeyV2?: string }).senderSigningKeyV2,
                            });
                            success = true;
                        } catch(e) {
                            console.warn(`[Offline Sync] Gagal decrypt key for conv ${message.conversationId || payload.conversationId}: senderId=${payload.senderId}, senderDeviceKey=${payload.senderDeviceKey}, hasDrHeader=${!!payload.drHeader}`, e);
                        }
                    }

                      if (success) {
                          useKeychainStore.getState().keysUpdated();
                          // Beri jeda sebentar untuk memastikan IndexedDB menyelesaikan flush sinkronisasinya
                          await new Promise(r => setTimeout(r, 50));
                      } else {
                          console.warn(`[Offline Sync] Kunci tidak dapat di-unseal. Mungkin dienkripsi untuk device lain.`);
                      }
                    }
                  } catch (e) {
                     console.error("Failed to process control message", e);
                  }
                  continue; // Selesai memproses pesan kontrol, lanjut ke pesan berikutnya
             }

              // Opaque Mailbox: process persisted metadata updates from offline sync
              if (message.type === 'SYSTEM' && message.content && message.content.includes('"type":"METADATA_UPDATED"')) {
                  try {
                      const payload = JSON.parse(message.content);
                      if (payload.encryptedMetadata) {
                          console.debug(`[Offline Sync] Memproses Metadata Update untuk conversation: ${message.conversationId}`);
                          const { useConversationStore } = await import('@store/conversation');
                          await useConversationStore.getState().updateConversation(message.conversationId, {
                              encryptedMetadata: payload.encryptedMetadata
                          });
                      }
                  } catch (e) {
                      console.error("Failed to process metadata update", e);
                  }
                  continue;
              }

             // --- DEKRIPSI NORMAL MESSAGES (termasuk PROTOCOL_UPGRADE_REQ yg masih terenkripsi) ---
            
            // Cek Local Cache Lebih Dulu
            const localMessage = await shadowVault.getMessage(message.id);
            
            // Gunakan Plaintext Lokal jika sudah terdekripsi dengan baik
            // [INVARIANT 3 — 2026-10-02] Failure lama yang pernah ter-poison ke
            // vault TIDAK dianggap plaintext valid — izinkan dekripsi ulang agar
            // tombstone gagal tertimpa hasil sukses (kunci datang belakangan).
            const isLocalValid = localMessage && localMessage.content && !localMessage.error &&
              !['waiting_for_key', '[Decryption Failed: Key out of sync]', '🔒 Decryption Error', '<Decryption Failed>', '[Message too old to decrypt]'].includes(localMessage.content || '') &&
              !(typeof localMessage.content === 'string' && localMessage.content.includes('Pesan gagal didekripsi'));
            
            if (isLocalValid) {
              processedMessages.push({ ...message, ...localMessage });
              continue;
            }

            // Dekripsi Hanya Pesan Baru
            const decrypted = await decryptMessageObject(message, undefined, 0, { skipRetries: true });
            if (!decrypted) continue;

            // Evaluasi in-line control message setelah didekripsi
            if (await evaluateControlMessage(decrypted, id)) {
                continue; // Jangan masukkan ke UI
            }

            processedMessages.push(decrypted);
          } catch (err) {
            console.error(`[Decrypt] Error decrypting message ${message.id}:`, err);
            // Error Boundary pada Dekripsi
            processedMessages.push({
              ...message,
              content: '<Decryption Failed>',
              error: true
            } as Message);
          }
        }

        // 2. PROSES & GABUNGKAN DATA DI LUAR LOOP
        const existingMessages = get().messages[id] || [];
        const combined = [...existingMessages, ...processedMessages];
        const uniqueMessagesMap = new Map<string, Message>();
        for (const m of combined) {
            const existing = uniqueMessagesMap.get(m.id);
            if (existing) {
                const existingIsValid = (existing.content || existing.fileMeta || existing.fileUrl) && !['waiting_for_key', '[Decryption Failed: Key out of sync]', '🔒 Decryption Error'].includes(existing.content || '');
                const mIsFailure = (!m.content && !m.fileMeta && !m.fileUrl) || ['waiting_for_key', '[Decryption Failed: Key out of sync]', '🔒 Decryption Error'].includes(m.content || '');
                // [BUGFIX 2026-10-18] `reactions` selalu dibawa dari salinan
                // yang punya keadaan itu — salinan server memang TIDAK pernah
                // memuat reaksi (reaksi = pesan sinyal terpisah), jadi menang-nya
                // copy server tidak boleh menghapus reaksi dari ui+vault.
                // `[]` tetap menang (unsend = dibersihkan eksplisit).
                const carryReactions = mIsFailure
                    ? (existing.reactions ?? m.reactions)
                    : (m.reactions ?? existing.reactions);
                if (existingIsValid && mIsFailure) {
                    uniqueMessagesMap.set(m.id, { ...existing, repliedTo: existing.repliedTo || m.repliedTo, reactions: carryReactions });
                } else if (!existingIsValid && !mIsFailure) {
                    uniqueMessagesMap.set(m.id, { ...m, repliedTo: m.repliedTo || existing.repliedTo, reactions: carryReactions });
                } else {
                    uniqueMessagesMap.set(m.id, { ...existing, ...m, repliedTo: m.repliedTo || existing.repliedTo, reactions: carryReactions });
                }
            } else {
                uniqueMessagesMap.set(m.id, m);
            }
        }
        const uniqueMessages = Array.from(uniqueMessagesMap.values());

        const allMessages = processMessagesAndReactions(uniqueMessages, []);

        // Opaque Mailbox: reconstruct 1-1 participants from first valid message's senderId
        reconstructDirectParticipants(id, allMessages);

        const enrichedMessages = enrichMessagesWithSenderProfile(id, allMessages);

        // ✅ 3. AWAIT PENYIMPANAN LOKAL DULU (PENTING!)
        await shadowVault.upsertMessages(enrichedMessages);

        // A decrypt placeholder is a failure; real plaintext is not, even when it
        // starts with `[`. The ack gate and the key-repair filter must agree.
        const isDecryptFailure = (m: (typeof processedMessages)[number]): boolean =>
            m.type !== 'SYSTEM' && String(m.type) !== 'SYSTEM_KEY_REQUEST' &&
            (Boolean(m.error) || m.content === 'waiting_for_key');

        const hasFailedDecryption = processedMessages.some(isDecryptFailure);

        // [docs/44 M] Declare "I persisted up to N" only when the sync reached
        // the end of the server window AND every message decrypted. A capped
        // backfill leaves the deletion floor where it is; a failed decryption
        // holds it below that message, so the ciphertext survives until the key
        // repair of §15.7.1 can read it.
        if (hasFailedDecryption) {
            markPayloadHistoryIncomplete(id);
        } else if (!serverHasMore) {
            markPayloadHistoryComplete(id);
            const highestFetchedSeq = fetchedMessages.reduce((max, m) => {
                const seq = typeof m.seq === 'string' ? Number(m.seq) : m.seq;
                return typeof seq === 'number' && seq > max ? seq : max;
            }, 0);
            if (highestFetchedSeq > 0) notePayloadAcked(id, highestFetchedSeq);
        }

        if (hasFailedDecryption) {
            const now = Date.now();
            const repairKey = `last_repair_history_${id}` as const;
            const lastRepair = window[repairKey as keyof Window] as number | undefined || 0;
            if (now - lastRepair > 15000) {
                window[repairKey as keyof Window] = now as never;
                // [INVARIANT 4 — HEAL TARGETED 2026-10-02] Request per-pengirim
                // (unik) alih-alih satu broadcast — tiap pengirim yang pesannya
                // gagal menerima fulfilled_key dari state-nya sendiri.
                const failedSenderIds = Array.from(new Set(
                    processedMessages
                        .filter(m => isDecryptFailure(m) && m.senderId)
                        .map(m => m.senderId as string)
                ));
                import('@lib/transportClient').then(async (m) => {
                    const { resolvePseudonymToUserId } = await import('@utils/crypto');
                    const targets = new Set<string>();
                    for (const sid of failedSenderIds) {
                        targets.add(resolvePseudonymToUserId(id, sid) ?? sid);
                    }
                    if (targets.size === 0) {
                        m.emitGroupKeyRequest(id);
                    } else {
                        for (const t of targets) {
                            m.emitGroupKeyRequest(id, t);
                        }
                    }
                });
            }
        }

        // ✅ 4. BARU TEMBAK KILL SWITCH SETELAH DATA AMAN
        // [FIX OFFLINE-LOSS] Receipt READ hanya untuk pesan yang BERHASIL didekripsi.
        // Server menghapus ciphertext 1:1 saat READ; receipt prematur untuk pesan
        // 'waiting_for_key'/gagal dekrip menghancurkan satu-satunya salinan yang bisa
        // dipulihkan saat kunci datang belakangan. Gunakan senderId HASIL DEKRIPSI
        // (raw senderId dari server adalah '' untuk 1:1 sealed-sender), bukan raw.
        const isUndecryptable = (m: Message): boolean =>
            !!m.error ||
            !m.content ||
            m.content === 'waiting_for_key' ||
            m.content === '[Requesting key to decrypt...]' ||
            (typeof m.content === 'string' && m.content.startsWith('['));
        const socket = transportClient;
        const { user } = useAuthStore.getState();
        if (socket?.connected && user) {
          // [BUGFIX 2026-10-18] Sync/backfill = pesan TIBA, bukan dibaca: receipt
          // yang dikirim `DELIVERED`. Dulu jalur ini mengirim READ untuk SEMUA
          // percakapan (doSyncMessages memanggil loadMessagesForConversation
          // untuk setiap conversation saat connect) → pengirim melihat centang
          // biru padahal penerimanya belum pernah membuka chat itu. READ sekarang
          // hanya dari ChatWindow/MessageItem saat bubble benar-benar terlihat.
          const receiptable = processedMessages.filter(
            (m) => !isUndecryptable(m) && m.senderId && m.senderId !== user.id
          );
          const receiptIsGroup = useConversationStore.getState().conversations
            .find((conversation) => conversation.id === id)?.isGroup === true;
          const sendReceiptBatch = () => {
            void sendDeliveryReceipts(
              id,
              receiptIsGroup,
              receiptable.map((m) => ({
                id: m.id,
                senderId: m.senderId as string,
                sessionId: m.sessionId ?? null,
              })),
              'DELIVERED',
              (m) => {
                const sender = m.senderId as string;
                return resolvePseudonymToUserId(id, sender) ?? sender;
              },
            ).catch((error: unknown) => console.warn('[Receipt] batch DELIVERED gagal:', error));
          };
          // [26.10.5] Ephemeral receipts (grup Maximum / burner): kirim via
          // jitter acak 0-45s agar waktu-tiba tidak berkorelasi dengan
          // waktu-buka. Receipt tetap pseudonym-scoped (T3a).
          if (receiptable.length > 0 && isEphemeralReceipts(id)) {
            scheduleEphemeralReceipt(id, RECEIPT_JITTER_MAX_MS, sendReceiptBatch);
          } else if (receiptable.length > 0) {
            sendReceiptBatch();
          }
          // [docs/44 A] Catch up on batches stored while this client was offline.
          void import('@lib/deliveryReceipts')
            .then((module) => module.syncReceipts(id, receiptIsGroup))
            .catch(() => {});
        }

        // 5. UPDATE UI
        // [PAGINATION] Backfill bisa jauh melebihi window RAM (4×250). Simpan
        // SEMUA ke vault lokal, tampilkan hanya window terbaru di RAM — pesan
        // lebih lama tetap bisa di-scroll dari IndexedDB oleh loadPreviousMessages.
        if (enrichedMessages.length > MERGE_WINDOW) {
          await shadowVault.upsertMessages(enrichedMessages.slice(0, enrichedMessages.length - MERGE_WINDOW));
        }
        const ramWindow = enrichedMessages.length > MERGE_WINDOW
          ? enrichedMessages.slice(enrichedMessages.length - MERGE_WINDOW)
          : enrichedMessages;
        const visibleRamMessages = ramWindow.filter(
          m => m.type !== 'SYSTEM' && String(m.type) !== 'SYSTEM_KEY_REQUEST'
        );
        set(state => {
          return {
            messages: { ...state.messages, [id]: visibleRamMessages },
            hasMore: { ...state.hasMore, [id]: ramWindow.length >= 50 },
            // Cursor server habis → scroll-to-top cukup baca vault lokal.
            serverHasMore: { ...state.serverHasMore, [id]: state.serverHasMore[id] === true },
            hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true }
          };
        });
      } else {
         // Jika server kosong, jangan sentuh state.messages agar UI tidak hilang
         // (Cukup tandai hasLoadedHistory)
         set(state => ({ hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true } }));
      }
    } catch (error) {
      console.error(`Failed to sync pending messages for ${id}`, error);
      // ✅ FIX: Jika server sync gagal dan local vault kosong, tandai sebagai loaded
      // agar UI tidak stuck loading selamanya
      if (localWasEmpty) {
        set(state => ({ hasLoadedHistory: { ...state.hasLoadedHistory, [id]: true } }));
      }
    } finally {
      set(state => ({ isFetchingMore: { ...state.isFetchingMore, [id]: false } }));
    }
  },

  loadPreviousMessages: async (conversationId) => {
    if (conversationId.startsWith('burner_')) return;

    const { isFetchingMore, hasMore, messages } = get();
    if (isFetchingMore[conversationId] || !hasMore[conversationId]) return;
    
    const currentMessages = messages[conversationId] || [];
    const oldestMessage = currentMessages[0];
    if (!oldestMessage) return;
    
    set(state => ({ isFetchingMore: { ...state.isFetchingMore, [conversationId]: true } }));
    
    try {
      // PAGINATION LOKAL: ambil dari Shadow Vault (IndexedDB) dulu — pesan lama
      // yang sudah pernah didekripsi tersimpan di sana.
      const localMessages = await shadowVault.getMessagesByConversation(conversationId, 50, oldestMessage.createdAt);

      // [PAGINATION] VAULT HABIS + SERVER MASIH PUNYA STOK → fallback fetch
      // server dengan cursor ?before. Kasus ini terjadi saat backfill reconnect
      // berhenti di MAX_BACKFILL_PAGES (riwayat > 1000 pesan) atau user ganti
      // device — pesan lebih lama ada di server tapi belum pernah tersimpan
      // lokal. Tanpa fallback ini, scroll-to-top macet selamanya.
      if (localMessages.length === 0 && get().serverHasMore[conversationId]) {
        // [docs/28 Tier 2 — B1 / docs/40 §40.13 poin 2] Kursor = `seq` pesan
        // TERTUA yang sudah dimiliki (fallback createdAt untuk baris legacy).
        // Pesan hasil impor arsip riwayat ikut membawa `seq`, jadi halaman
        // berikutnya menyambung tepat di bawah riwayat itu — tidak ada duplikat
        // dan tidak ada lompatan.
        // Tidak ada kursor sah = tidak ada request; `finally` tetap mereset flag.
        const before = olderPageCursor(oldestMessage);
        if (!before) return;
        const res = await conversationFetch<{ items: Message[]; hasMore?: boolean; nextCursor?: string | null }>(
          conversationId,
          `/api/messages/${conversationId}?limit=50&before=${encodeURIComponent(before)}`,
        );
        const fetched = res.items || [];
        // serverHasMore untuk conversation ini ikuti halaman terakhir.
        set(state => ({ serverHasMore: { ...state.serverHasMore, [conversationId]: res.hasMore === true } }));

        if (fetched.length > 0) {
          // Oldest→newest sebelum dekripsi (alasan urutan: control message/key
          // distribution harus terproses sebelum pesan yang bergantung padanya).
          // [docs/28 Tier 2 — B1] urut utama = seq, fallback createdAt.
          fetched.sort(compareMessagesByOrder);
          const processed: Message[] = [];
          for (const message of fetched) {
            // Pesan kontrol diserap (kunci/metadata), tidak masuk UI.
            if (message.type === 'SYSTEM' && message.content && (message.content.includes('GROUP_KEY_DISTRIBUTION') || message.content.includes('"type":"GROUP_KEY"') || message.content.includes('"type":"METADATA_UPDATED"'))) {
              try {
                const payload = JSON.parse(message.content || '{}') as SystemMessagePayload;
                if (payload.type === 'GROUP_KEY_DISTRIBUTION' || payload.type === 'GROUP_KEY') {
                  const { getMyPqIdentityKeyB64, storeReceivedSessionKey } = await import('@utils/crypto');
                  const myIdentityKeyB64 = await getMyPqIdentityKeyB64();
                  const myId = useAuthStore.getState().user?.id;
                  const myDistributions = payload.distributions?.filter((d: { targetUserId?: string; userId: string; encryptedKey?: string; key?: string; senderDeviceKey?: string; targetDeviceKey?: string; }) =>
                      (d.targetUserId === myId || d.userId === myId) &&
                      (!d.targetDeviceKey || d.targetDeviceKey === myIdentityKeyB64)
                  ) || [];
                  for (const dist of myDistributions) {
                    const extractedKey = dist.encryptedKey || dist.key;
                    if (!extractedKey) continue;
                    try {
                      await storeReceivedSessionKey({
                          ...payload,
                          type: 'GROUP_KEY',
                          conversationId: message.conversationId || payload.conversationId || "",
                          senderId: message.senderId || payload.senderId || "",
                          encryptedKey: extractedKey,
                          senderDeviceKey: dist.senderDeviceKey || payload.senderDeviceKey
                      });
                      useKeychainStore.getState().keysUpdated();
                      break;
                    } catch { /* device lain, coba dist berikutnya */ }
                  }
                } else if (payload.encryptedKey || payload.key) {
                  try {
                    const { storeReceivedSessionKey } = await import('@utils/crypto');
                    await storeReceivedSessionKey({
                        ...payload,
                        type: 'GROUP_KEY',
                        conversationId: message.conversationId || payload.conversationId || "",
                        senderId: message.senderId || payload.senderId || "",
                        encryptedKey: (payload.encryptedKey || payload.key || ""),
                    });
                    useKeychainStore.getState().keysUpdated();
                  } catch (e) {
                    console.warn('[Scroll Pagination] Gagal decrypt key:', e);
                  }
                } else if (payload.encryptedMetadata) {
                  const { useConversationStore } = await import('@store/conversation');
                  await useConversationStore.getState().updateConversation(String(message.conversationId || conversationId), {
                      encryptedMetadata: String(payload.encryptedMetadata)
                  });
                }
              } catch (e) {
                console.error('[Scroll Pagination] Gagal memproses pesan kontrol:', e);
              }
              continue;
            }

            // Cek vault lokal dulu (pesan mungkin sudah pernah didekripsi).
            const localMessage = await shadowVault.getMessage(message.id);
            // [INVARIANT 3 — 2026-10-02] Failure lama yang pernah ter-poison ke
            // vault TIDAK dianggap plaintext valid — izinkan dekripsi ulang agar
            // tombstone gagal tertimpa hasil sukses (kunci datang belakangan).
            const isLocalValid = localMessage && localMessage.content && !localMessage.error &&
              !['waiting_for_key', '[Decryption Failed: Key out of sync]', '🔒 Decryption Error', '<Decryption Failed>', '[Message too old to decrypt]'].includes(localMessage.content || '') &&
              !(typeof localMessage.content === 'string' && localMessage.content.includes('Pesan gagal didekripsi'));
            if (isLocalValid) {
              processed.push({ ...message, ...localMessage });
              continue;
            }

            const decrypted = await decryptMessageObject(message, undefined, 0, { skipRetries: true });
            if (!decrypted) continue;
            if (await evaluateControlMessage(decrypted, conversationId)) continue;
            processed.push(decrypted);
          }

          if (processed.length > 0) {
            await shadowVault.upsertMessages(processed);
            set(state => {
              const existingMessages = state.messages[conversationId] || [];
              const combined = [...processed, ...existingMessages];
              const uniqueMessages = Array.from(new Map(combined.map(m => [m.id, m])).values());
              const allMessages = processMessagesAndReactions(uniqueMessages, []);
              const enrichedMessages = enrichMessagesWithSenderProfile(conversationId, allMessages);
              const MAX_MESSAGES_IN_RAM = 150;
              const prunedMessages = enrichedMessages.length > MAX_MESSAGES_IN_RAM
                ? enrichedMessages.slice(enrichedMessages.length - MAX_MESSAGES_IN_RAM)
                : enrichedMessages;
              return {
                messages: { ...state.messages, [conversationId]: prunedMessages },
                hasMore: { ...state.hasMore, [conversationId]: true }, // server masih punya / baru sebagian terload
              };
            });
          }
        }
        return; // Selesai (baik fetch sukses maupun kosong) — jangan lanjut ke path lokal di bawah.
      }

      // Opaque Mailbox: reconstruct 1-1 participants from first valid message's senderId
      reconstructDirectParticipants(conversationId, localMessages);

      set(state => {
        const existingMessages = state.messages[conversationId] || [];
        
        // Gabungkan dan filter
        const combined = [...localMessages, ...existingMessages];
        const uniqueMessages = Array.from(new Map(combined.map(m => [m.id, m])).values());

        const allMessages = processMessagesAndReactions(uniqueMessages, []);
        const enrichedMessages = enrichMessagesWithSenderProfile(conversationId, allMessages);

        const MAX_MESSAGES_IN_RAM = 150;
        let prunedMessages = enrichedMessages;
        
        if (enrichedMessages.length > MAX_MESSAGES_IN_RAM) {
           prunedMessages = enrichedMessages.slice(enrichedMessages.length - MAX_MESSAGES_IN_RAM);
        }

        return { 
            messages: { ...state.messages, [conversationId]: prunedMessages },
            // Jika IndexedDB mengembalikan kurang dari 50, berarti sudah sampai ujung (habis).
            // [PAGINATION] Kecuali server masih punya stok → biarkan hasMore true agar
            // scroll berikutnya mencoba fallback server lagi.
            hasMore: { ...state.hasMore, [conversationId]: localMessages.length === 50 || !!state.serverHasMore[conversationId] } 
        };
      });
    } catch (error) {
      console.error("Failed to load previous messages from Local Vault", error);
    } finally {
      set(state => ({ isFetchingMore: { ...state.isFetchingMore, [conversationId]: false } }));
    }
  },

  loadMessageContext: async (messageId: string) => {
    try {
      // 1. Cari pesan target langsung di dalam IndexedDB (Local Vault)
      const targetMessage = await shadowVault.getMessage(messageId);
      
      if (!targetMessage || !targetMessage.conversationId) {
        console.warn(`[Local Vault] Pesan ${messageId} tidak ditemukan di database lokal.`);
        return;
      }

      const convoId = targetMessage.conversationId;

      // 2. Ambil pesan di sekitarnya dari IndexedDB.
      // (Bisa memuat ulang 50-100 pesan terakhir atau membuat fungsi khusus di shadowVault
      // untuk mengambil pesan berdasarkan rentang waktu targetMessage.createdAt)
      // Untuk amannya, kita muat porsi yang mencukupi dari memori lokal:
      const localMessages = await shadowVault.getMessagesByConversation(convoId, 100);

      // Opaque Mailbox: reconstruct 1-1 participants from first valid message's senderId
      reconstructDirectParticipants(convoId, localMessages);

      // 3. Proses dan tampilkan ke UI secara instan
      set(state => {
        const existingMessages = state.messages[convoId] || [];
        
        // Gabungkan pesan yang sedang tampil dengan pesan konteks yang baru ditarik dari IndexedDB
        const combined = [...existingMessages, ...localMessages];
        
        // Hilangkan duplikasi
        const uniqueMessages = Array.from(new Map(combined.map(m => [m.id, m])).values());
        
        const finalMessages = processMessagesAndReactions(uniqueMessages, []);
        const enrichedMessages = enrichMessagesWithSenderProfile(convoId, finalMessages);

        return {
          messages: { ...state.messages, [convoId]: enrichedMessages },
          hasMore: { ...state.hasMore, [convoId]: true } 
        };
      });

    } catch (error) {
      console.error(`Failed to load context for message ${messageId} from Local Vault`, error);
    }
  },

  addOptimisticMessage: (conversationId, message) => {
    shadowVault.upsertMessages([message]); 
    set(state => {
      const currentMessages = state.messages[conversationId] || [];
      if (currentMessages.some(m => m.id === message.id || (m.tempId && message.tempId && m.tempId === message.tempId))) {
        return state;
      }
      return { messages: { ...state.messages, [conversationId]: [...currentMessages, message] } };
    })
  },
  
  addIncomingMessage: async (conversationId, message) => {
      while (get().isFetchingMore[conversationId]) {
          await new Promise(resolve => setTimeout(resolve, 100));
      }

      const previousLock = incomingMessageLocks.get(conversationId) || Promise.resolve();
      const { promise: currentLock, resolve: release } = Promise.withResolvers<void>();
      incomingMessageLocks.set(conversationId, currentLock);

      try {
          await previousLock;
          return await get().doAddIncomingMessage(conversationId, message);
      } finally {
          release();
          if (incomingMessageLocks.get(conversationId) === currentLock) {
              incomingMessageLocks.delete(conversationId);
          }
      }
  },

  doAddIncomingMessage: async (conversationId, message) => {
      const currentUser = useAuthStore.getState().user;

      // 0. DEDUP: pesan dengan id yang sama mungkin datang dua kali (race antara
      // live event `message:new` dan REST sync saat reconnect). Skip kalau sudah ada di state.
      if (!message.tempId) {
          const existing = get().messages[conversationId]?.find(m => m.id === message.id);
          if (existing) return existing;
      }

      // 1. PENCEGAHAN GHOST MESSAGE (Bypass UI/Storage untuk Pesan Kontrol)
      if (typeof message.content === 'string' && (message.content.includes('SYSTEM_KEY_REQUEST') || message.content.includes('GROUP_KEY_DISTRIBUTION') || message.content.includes('"type":"GROUP_KEY"'))) {
          // Hanya tangkap payload kontrol, jangan simpan / kembalikan objek pesannya ke UI
          try {
              const decryptedControl = await decryptMessageObject(message);
              // Tetap proses secara internal, misal evaluateControlMessage
              if (decryptedControl) {
                  await evaluateControlMessage(decryptedControl, conversationId);
              }
          } catch (e) {
              console.warn(`[Control Message] Failed to process ${message.type} silently.`, e);
          }
          return null; 
      }

      // 1. ALWAYS decrypt to ensure cryptographic integrity
      let decrypted = await decryptMessageObject(message);
      if (!decrypted) return null;
      const decryptedMsg = decrypted;

      // Opaque Mailbox: reconstruct conversation participants if empty,
      // so the peer's name is resolvable and outbound messages have valid targetRecipients
      reconstructDirectParticipants(conversationId, [decryptedMsg]);

      // [CONTACT STORE LIVE 2026-10-09] Peer 1:1 yang mengirim pesan otomatis
      // menjadi kontak TANPA reload (picker grup/story membaca store ini).
      // SenderId grup bisa pseudonym → sengaja hanya untuk percakapan 1:1.
      void (async () => {
          try {
              const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
              if (!conv || conv.isGroup) return;
              const { noteDirectMessageContact } = await import('@lib/contactStore');
              const senderEp = decryptedMsg.sender?.encryptedProfile ?? null;
              await noteDirectMessageContact({
                  conversationId,
                  senderId: decryptedMsg.senderId,
                  encryptedProfile: senderEp,
              });
              // [BUGFIX 2026-10-18] Snapshot participant 1:1 juga wajib disegarkan.
              // Contact store saja tidak cukup: daftar chat & story tray membaca
              // participant (yang menang atas fallback kontak), jadi tanpa ini
              // avatar/nama baru hanya terlihat di bubble & modal info.
              if (senderEp) {
                  const currentUser = useAuthStore.getState().user;
                  if (decryptedMsg.senderId !== currentUser?.id) {
                      const peer = conv.participants.find(p => getParticipantUserId(p) === String(decryptedMsg.senderId));
                      if (peer && peer.encryptedProfile !== senderEp) {
                          useConversationStore.getState().updateParticipantDetails({
                              id: asUserId(String(decryptedMsg.senderId)),
                              encryptedProfile: senderEp,
                          });
                      }
                  }
              }
          } catch (e) {
              console.warn('[ContactStore] Gagal mencatat kontak dari pesan masuk:', e);
          }
      })();

      // Opaque Mailbox: reconstruct group participants from encrypted metadata if empty
      if (currentUser) {
          const groupConv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
          if (groupConv?.isGroup && groupConv.participants.length === 0) {
              useConversationStore.getState().addOrUpdateConversation(groupConv);
          }
      }

      if (currentUser && decrypted.senderId === currentUser.id && message.tempId) {
          const optimistic = get().messages[conversationId]?.find(m => m.tempId && String(m.tempId) === String(message.tempId));
          if (optimistic) {
              // 2. Do NOT copy optimistic.content. Only merge the receipt state.
              decrypted = {
                  ...decrypted,
                  id: message.id,
                  tempId: message.tempId,
                  createdAt: message.createdAt,
                  receipt: message.receipt ?? optimistic.receipt
              };
          }
      }

      if (decrypted.content === 'waiting_for_key' || decrypted.error) {
          const existing = await shadowVault.getMessage(decrypted.id);
          if (existing && !existing.isDeletedLocal && existing.content && !existing.content.startsWith('[') && existing.content !== 'waiting_for_key') {
              console.warn(`[Shield] Prevented overwriting valid local message ${decrypted.id} with failure.`);
              return existing;
          }

          console.debug(`[Ratchet] Decryption failed for ${message.id}. Retrying once in 500ms...`);
          await new Promise(r => setTimeout(r, 500));
          const retriedDecrypted = await decryptMessageObject(message);
          if (!retriedDecrypted) return null;
          decrypted = retriedDecrypted;
      }

      if (decrypted.repliedToId && !decrypted.repliedTo) {
          try {
              const repliedMessage = await shadowVault.getMessage(decrypted.repliedToId);
              if (repliedMessage) {
                  decrypted.repliedTo = repliedMessage;
              }
          } catch (e) {
              console.error('[Vault] Failed to fetch replied message locally', e);
          }
      }

      if (await evaluateControlMessage(decrypted, conversationId)) {
          return null;
      }

      // --- HYBRID OPPORTUNISTIC PCS TRIGGER ---
      // Jika menerima pesan asli (bukan silent/system) dari orang lain di chat 1-on-1, 
      // tandai bahwa kunci kita saat ini sudah "opportunistically expired".
      const conversation = (await import('@store/conversation')).useConversationStore.getState().conversations.find(c => c.id === conversationId);
      const isGroup = conversation?.isGroup ?? false;

      if (!isGroup && currentUser && decrypted.senderId !== currentUser.id && !decrypted.isSilent && decrypted.type !== 'SYSTEM') {
          try {
              const { getGroupSenderState, saveGroupSenderState } = await import('@lib/keychainDb');
              const senderState = await getGroupSenderState(conversationId);
              if (senderState) {
                  await saveGroupSenderState({
                      ...senderState,
                      requiresImmediateRotation: true
                  });
              }
          } catch (e) {
              console.warn('[PCS] Failed to mark opportunistic rotation:', e);
          }
      }

      if (
          decrypted.type !== 'SYSTEM' && 
          String(decrypted.type) !== 'SYSTEM_KEY_REQUEST' && 
          (decrypted.error || decrypted.content === 'waiting_for_key' || decrypted.content?.startsWith('['))
      ) {
          const existing = await shadowVault.getMessage(decrypted.id);
          if (existing && !existing.isDeletedLocal && existing.content && !existing.content.startsWith('[')) {
              console.warn(`[Shield] Prevented overwriting valid local message ${decrypted.id} with failure.`);
              return existing;
          }
          
          set(state => ({
              pendingDecryptions: [...state.pendingDecryptions, decrypted]
          }));
          
          // ✅ FIX: Auto-Heal Terpadu untuk semua jenis Chat (Per-Device)
          // Tidak perlu lagi mengecek isGroup, langsung minta GroupKeyRequest (Sender Key)
          const now = Date.now();
          const repairKey = `last_repair_${conversationId}` as const;
          const failCountKey = `fail_count_${conversationId}`;
          const lastRepair = (window[repairKey as keyof Window] as number) || 0;
          const currentFailCount = parseInt(sessionStorage.getItem(failCountKey) || '0', 10);

          const isTooOld = decrypted.content === '[Message too old to decrypt]';

          if (!isTooOld && now - lastRepair > 15000) { // Limit permintaan perbaikan agar tidak spam (15 detik)
              window[repairKey as keyof Window] = now as never;
              const newFailCount = currentFailCount + 1;
              sessionStorage.setItem(failCountKey, newFailCount.toString());

              if (newFailCount > 3) {
                  console.error(`[Auto-Heal] Kritis! Dekripsi gagal >3x untuk percakapan ${conversationId}. Memicu PROTOCOL_RESET penuh...`);
                  sessionStorage.setItem(failCountKey, '0');

                  // Force a hard rotation of keys and trigger an upgrade/reset
                  get().sendMessage(conversationId, {
                      content: JSON.stringify({ type: "PROTOCOL_RESET" }),
                      isSilent: true
                  });
              } else {
                  // [INVARIANT 4 — HEAL TARGETED 2026-10-02] Pola libsignal
                  // DecryptionErrorMessage: minta ulang HANYA ke pengirim pesan
                  // yang gagal (bukan broadcast ke seluruh grup). senderId =
                  // pseudonym → resolve via metadata; pseudonym tak ada di peta
                  // → broadcast (pengirim tak diketahui).
                  const failedSenderId = decrypted.senderId;
                  const { emitGroupKeyRequest } = await import('@lib/transportClient');
                  if (failedSenderId) {
                      const { resolvePseudonymToUserId } = await import('@utils/crypto');
                      const targetUserId = resolvePseudonymToUserId(conversationId, failedSenderId);
                      if (targetUserId) {
                          console.warn(`[Auto-Heal] Kunci tidak sinkron (Gagal ${newFailCount}x). Request ter-target ke pengirim ${targetUserId.slice(0, 8)}…`);
                          emitGroupKeyRequest(conversationId, targetUserId);
                      } else {
                          console.warn(`[Auto-Heal] Kunci tidak sinkron (Gagal ${newFailCount}x). Pseudonym tak ada di peta — fallback broadcast.`);
                          emitGroupKeyRequest(conversationId);
                      }
                  } else {
                      console.warn(`[Auto-Heal] Kunci tidak sinkron (Gagal ${newFailCount}x). Pengirim tak dikenal — fallback broadcast.`);
                      emitGroupKeyRequest(conversationId);
                  }
              }
          }
          } else {
          // Reset fail count on successful decryption
          sessionStorage.setItem(`fail_count_${conversationId}`, '0');
          }

          const reactionPayload = parseReaction(decrypted.content);
      const editPayload = parseEdit(decrypted.content);
      const silentPayload = parseSilent(decrypted.content);

      const cleanUpOptimisticBubble = () => {
          if (message.tempId && currentUser && message.senderId === currentUser.id) {
              const tempIdStr = `temp_${message.tempId}`;
              const tempIdDashStr = `temp-${message.tempId}`;
              
              // Hapus bubble instruksi dari layar seketika
              set(state => ({
                  messages: {
                      ...state.messages,
                      [conversationId]: (state.messages[conversationId] || []).filter(m => 
                          m.id !== tempIdStr && m.id !== tempIdDashStr
                      )
                  }
              }));
              
              // Hapus nisan sementaranya dari IndexedDB
              import('@lib/shadowVaultDb').then(({ shadowVault }) => {
                  shadowVault.deleteMessage(tempIdStr).catch(() => {});
                  shadowVault.deleteMessage(tempIdDashStr).catch(() => {});
              });
          }
      };

      if (silentPayload) {
          decrypted.isSilent = true;

          if (silentPayload.type === 'STORY_KEY' && silentPayload.key && silentPayload.storyId) {
             cleanUpOptimisticBubble(); // ✅ Bersihkan
             saveStoryKey(silentPayload.storyId, silentPayload.key).catch(e => console.error("Failed to save story key live", e));
             return null; 
          }

          if (silentPayload.type === 'CALL_INIT' && silentPayload.key) {
             cleanUpOptimisticBubble(); // ✅ Bersihkan
             import('@store/callStore').then(m => {
                m.useCallStore.getState().setCallKey(silentPayload.key!);
             });
             return decrypted; 
          }
          
          if (silentPayload.type === 'GHOST_SYNC') {
              cleanUpOptimisticBubble(); // ✅ Bersihkan
              console.debug(`[Ghost Sync] Received sync from ${decrypted.senderId}. Settle ratchet state silently.`);
              return decrypted; 
          }

          // [PROFILE KEY DISTRIBUTION 2026-10-05] Fallback distribusi kunci
          // profil (kanal utama = roster metadata v3): simpan kunci pengirim
          // keyed userId kanonik (bukan pseudonym wire) — UI grup membaca key
          // polos ini. Kanal utama unggul; sini hanya menutup yang bolong.
          if (silentPayload.type === 'PROFILE_SYNC' && silentPayload.profileKey) {
              cleanUpOptimisticBubble();
              try {
                  const { resolveCanonicalProfileIdentity } = await import('@lib/messagePipeline');
                  const canonicalId = await resolveCanonicalProfileIdentity(
                      String(conversationId),
                      String(decrypted.senderId || '')
                  );
                  const { saveProfileKey } = await import('@lib/keychainDb');
                  const existing = await import('@lib/keychainDb').then(m => m.getProfileKey(canonicalId));
                  if (!existing) {
                      await saveProfileKey(canonicalId, String(silentPayload.profileKey));
                      console.debug(`[ProfileSync] Kunci profil ${canonicalId} tersimpan (fallback silent)`);
                  }
              } catch (e) {
                  console.warn('[ProfileSync] Gagal menyimpan kunci profil:', e);
              }
              return decrypted;
          }

          // [T4] COVER traffic (doc 26.10): drop setelah dekripsi — tidak ada
          // bubble, tidak persist ke vault, tidak update preview. Pesan ini
          // sengaja MENGITUNG sender-key chain (N tak lagi = jumlah pesan
          // nyata); skipped-key machinery menangani gap yang dihasilkan.
          if (silentPayload.type === 'COVER') {
              cleanUpOptimisticBubble();
              return null;
          }

          // [T2] GROUP_KEY distribution via pairwise session (doc 26.2) —
          // unseal inner envelope + store receiver state. conversationId grup
          // asli ada di payload (bukan virtual :pw: conversation).
          if (silentPayload.type === 'GROUP_KEY' && silentPayload.groupKey) {
              cleanUpOptimisticBubble(); // ✅ Bersihkan
              try {
                  const gk = silentPayload.groupKey;
                  const { getMyPqIdentityKeyB64, storeReceivedSessionKey } = await import('@utils/crypto');
                  const myIdentityKeyB64 = await getMyPqIdentityKeyB64();
                  // Abaikan paket yang ditujukan untuk perangkat lain.
                  if (gk.targetDeviceKey && gk.targetDeviceKey !== myIdentityKeyB64) {
                      return null;
                  }
                  const realConvId = String(conversationId).replace(/:pw:[A-Za-z0-9_-]+$/, '');
                  await storeReceivedSessionKey({
                      conversationId: realConvId as ConversationId,
                      encryptedKey: gk.key,
                      type: 'GROUP_KEY',
                      senderId: (gk.senderId || decrypted.senderId || '') as UserId,
                      senderDeviceKey: gk.senderDeviceKey,
                  });
                  console.debug(`[T2] Pairwise GROUP_KEY stored for conv=${realConvId}`);
              } catch (e) {
                  console.warn('[T2] Failed to process pairwise GROUP_KEY:', e);
              }
              return null;
          }

          if (silentPayload.type === 'UNSEND' && silentPayload.targetMessageId) {
              cleanUpOptimisticBubble(); // ✅ Bersihkan Bubble Hantu Hapus Pesan
              const targetId = asMessageId(silentPayload.targetMessageId);
              // Pastikan hanya pengirim yang bisa menghapus pesannya sendiri
              const currentMessages = get().messages[conversationId] || [];
              const target = currentMessages.find(m => m.id === targetId);
              
              if (target && target.senderId === decrypted.senderId) {
                  get().removeMessage(conversationId, targetId);
              } else if (!target) {
                  // Jika pesan belum di-load di memori, inject nisannya langsung ke DB
                  import('@lib/shadowVaultDb').then(m => m.shadowVault.upsertMessages([{ 
                      id: targetId, 
                      conversationId: asConversationId(conversationId), 
                      isDeletedLocal: true, 
                      content: null, 
                      createdAt: decrypted.createdAt, 
                      senderId: asUserId(decrypted.senderId) 
                  } as Message]));
              }
              return null;
          }

          if (silentPayload.type === 'reaction_remove' && silentPayload.targetMessageId && silentPayload.emoji) {
              cleanUpOptimisticBubble(); // ✅ Bersihkan
              set(state => {
                  const currentMessages = state.messages[conversationId] || [];
                  const updatedMessages = currentMessages.map(m => {
                      if (m.id === silentPayload.targetMessageId) {
                          const newReactions = m.reactions?.filter(r => r.userId !== decrypted.senderId || r.emoji !== silentPayload.emoji) || [];
                          const updatedMsg = { ...m, reactions: newReactions };
                          shadowVault.upsertMessages([updatedMsg]).catch(captureAndLog);
                          return updatedMsg;
                      }
                      return m;
                  });
                  return { messages: { ...state.messages, [conversationId]: updatedMessages } };
              });
              return null;
          }

          decrypted.content = silentPayload.text || '';
      }
      
      if (reactionPayload) {
          cleanUpOptimisticBubble(); // ✅ Bersihkan Bubble Hantu Reaksi
          const reaction = {
              id: decrypted.id,
              messageId: reactionPayload.targetMessageId,
              emoji: reactionPayload.emoji,
              userId: decrypted.senderId,
              createdAt: decrypted.createdAt,
              user: decrypted.sender,
              isMessage: true
          };
          
          if (message.tempId && currentUser && message.senderId === currentUser.id) {
              const optimisticId = `temp_react_${message.tempId}`;
              get().replaceOptimisticReaction(conversationId, reaction.messageId, optimisticId, reaction);
          } else {
              get().addLocalReaction(conversationId, reaction.messageId, reaction);
          }
          import('@lib/shadowVaultDb').then(({ shadowVault }) => {
              const targetId = String(reaction.messageId);
              shadowVault.getMessage(targetId).then(targetMsg => {
                  if (targetMsg) {
                      const existingReactions = targetMsg.reactions || [];
                      // Timpa reaksi dari user yang sama jika ada, lalu tambahkan reaksi baru
                      const updatedReactions = [...existingReactions.filter(r => r.userId !== reaction.userId), reaction];
                      shadowVault.upsertMessages([{ ...targetMsg, reactions: updatedReactions }]);
                  }
              }).catch(captureAndLog);
          });
      } else if (editPayload) {
          cleanUpOptimisticBubble(); // ✅ Bersihkan Bubble Hantu Edit Pesan
          set(state => {
              const currentMessages = state.messages[conversationId] || [];
              const updatedMessages = currentMessages.map(m => 
                  m.id === editPayload.targetMessageId ? { ...m, content: editPayload.text, isEdited: true } : m
              );
              const editedMsg = updatedMessages.find(m => m.id === editPayload.targetMessageId);
              if (editedMsg) {
                  shadowVault.upsertMessages([editedMsg]);
                  
                  import('@store/conversation').then(m => {
                      const conv = m.useConversationStore.getState().conversations.find(c => c.id === conversationId);
                      if (conv?.lastMessage?.id === editPayload.targetMessageId) {
                          m.useConversationStore.getState().updateConversationLastMessage(conversationId, editedMsg);
                      }
                  }).catch(captureAndLog);
              }
              
              return { messages: { ...state.messages, [conversationId]: updatedMessages } };
          });
      } else {
          // ==========================================
          // PESAN NORMAL (BUKAN SILENT, REAKSI, EDIT)
          // ==========================================
          const [enriched] = enrichMessagesWithSenderProfile(conversationId, [decrypted]);
          if (!enriched) return decrypted;
          const finalDecrypted = enriched;

          // JIKA PESAN DARI DIRI SENDIRI (SINKRONISASI / OPTIMISTIC UI)
          if (message.tempId && currentUser && message.senderId === currentUser.id) {
              get().replaceOptimisticMessage(conversationId, message.tempId, finalDecrypted);
          } else {
              // ✅ 1. AWAIT PENYIMPANAN LOKAL DULU (DI LUAR SET)
              const currentMessagesBeforeSave = get().messages[conversationId] || [];
              if (!currentMessagesBeforeSave.some(m => m.id === message.id)) {
                  await shadowVault.upsertMessages([finalDecrypted]);
              }
              // ✅ 2. TEMBAK KILL SWITCH SETELAH AMAN DI LOKAL
              // [FIX OFFLINE-LOSS] Jangan receipt pesan yang gagal didekripsi —
              // server hanya menyingkat TTL 1:1 setelah READ, dan pendingDecryptions
              // (in-memory) hilang saat reload. Tunggu reDecrypt sukses; pesan yang
              // belum terbaca tetap aman di server untuk catch-up berikutnya.
              const socket = transportClient;
              const isLiveReadSafe = !finalDecrypted.error && !!finalDecrypted.content
                  && finalDecrypted.content !== 'waiting_for_key'
                  && !(typeof finalDecrypted.content === 'string' && finalDecrypted.content.startsWith('['));
              // [docs/44 M] Only a row this device actually read may be declared.
              // A failed decryption leaves the server copy alone, so the key
              // repair can still fetch it.
              if (isLiveReadSafe) notePayloadAcked(conversationId, finalDecrypted.seq);
              if (socket?.connected && currentUser && finalDecrypted.senderId !== currentUser.id && !finalDecrypted.isSilent && isLiveReadSafe) {
                  // [BUGFIX 2026-10-18] Pesan yang baru TIBA = `DELIVERED`, bukan
                  // READ. Menandai READ di sini membuat centang biru muncul di
                  // pengirim hanya karena penerimanya online — walau percakapan
                  // ini tidak sedang dibuka/di-render. READ dikirim oleh
                  // ChatWindow + IntersectionObserver saat bubble terlihat.
                  // [docs/44 A] One sealed DELIVERED batch per send; the real
                  // sender id is resolved from a group pseudonym when needed.
                  const liveIsGroup = useConversationStore.getState().conversations
                      .find((c) => c.id === conversationId)?.isGroup === true;
                  const sendLiveReceipt = () => {
                      void sendDeliveryReceipts(
                          conversationId,
                          liveIsGroup,
                          [{ id: finalDecrypted.id, senderId: finalDecrypted.senderId, sessionId: finalDecrypted.sessionId ?? null }],
                          'DELIVERED',
                          (m) => {
                              const sender = m.senderId as string;
                              return resolvePseudonymToUserId(conversationId, sender) ?? sender;
                          },
                      ).catch((error: unknown) => console.warn('[Receipt] live DELIVERED gagal:', error));
                  };
                  // [26.10.5] Ephemeral receipts (grup Maximum / burner): jitter acak
                  // 0-45s — receipt tetap terkirim, waktunya tidak bisa dikorelasikan.
                  if (isEphemeralReceipts(conversationId)) {
                      scheduleEphemeralReceipt(conversationId, RECEIPT_JITTER_MAX_MS, sendLiveReceipt);
                  } else {
                      sendLiveReceipt();
                  }
              }

              // ✅ 3. UPDATE STATE UI ZUSTAND (Synchronous)
              set(state => {
                const currentMessages = state.messages[conversationId] || [];
                if (currentMessages.some(m => m.id === message.id)) return state;
                return { messages: { ...state.messages, [conversationId]: [...currentMessages, finalDecrypted] } };
              });
              
              // --- Logika Notifikasi Dynamic Island ---
              const isViewingChat = window.location.pathname.includes(`/chat/${finalDecrypted.conversationId}`);
              if (!isViewingChat && !finalDecrypted.isSilent && finalDecrypted.senderId !== currentUser?.id) {
                  import('@store/dynamicIsland').then(({ default: useDynamicIslandStore }) => {
            const sender = finalDecrypted.sender;
            // [T2 FIX #12 2026-09-29] decryptedProfile diakses TANPA optional
            // chaining di cast sebelumnya → TypeError "can't access property
            // decryptedProfile, sender is undefined" membunuh handler
            // message:new untuk pesan berikutnya (log B 2026-09-29).
            const senderName = sender?.name || (sender as (typeof sender & { decryptedProfile?: { name?: string } }) | undefined)?.decryptedProfile?.name || 'Someone'; 
                      let snippet = finalDecrypted.content || 'New secure message';
                      if (finalDecrypted.fileUrl || finalDecrypted.isBlindAttachment) snippet = 'Sent an attachment 📎';
                      if (finalDecrypted.content && finalDecrypted.content.startsWith('🔒')) snippet = 'System message';

                      useDynamicIslandStore.getState().addActivity({
                          type: 'notification',
                          sender: sender || { name: senderName },
                          message: snippet,
                          link: `/chat/${finalDecrypted.conversationId}`
                      } as Parameters<ReturnType<typeof useDynamicIslandStore.getState>['addActivity']>[0], 4000);                  
                  }).catch(captureAndLog);
              }

              // --- Logika Update Preview Chat List ---
              if (!finalDecrypted.isSilent) {
                  import('@store/conversation').then(m => {
                      m.useConversationStore.getState().updateConversationLastMessage(conversationId, finalDecrypted);
                  }).catch(captureAndLog);
              }
          }
      }
      
      return decrypted;
  },

  replaceOptimisticMessage: async (conversationId, tempId, newMessage) => {
    // Tangkap kedua jenis Typo ID
    const tempIdStr = `temp_${tempId}`;
    const tempIdDashStr = `temp-${tempId}`;

    const existingTombstone = await shadowVault.getMessage(tempIdStr) || await shadowVault.getMessage(tempIdDashStr);
    
    if (existingTombstone && existingTombstone.isDeletedLocal) {
        await shadowVault.deleteMessage(tempIdStr);
        await shadowVault.deleteMessage(tempIdDashStr);
        await shadowVault.upsertMessages([{ ...newMessage, id: newMessage.id!, conversationId, isDeletedLocal: true, content: null, fileUrl: undefined } as Message]);
        
        set(state => ({
            messages: {
                ...state.messages,
                [conversationId]: (state.messages[conversationId] || []).filter(m => 
                    String(m.tempId) !== String(tempId) && 
                    m.id !== tempIdStr && 
                    m.id !== tempIdDashStr &&
                    m.id !== newMessage.id
                )
            }
        }));
        return; 
    }

    // === BASMI HANTU DARI INDEXEDDB ===
    await shadowVault.deleteMessage(tempIdStr);
    await shadowVault.deleteMessage(tempIdDashStr);

    set(state => {
      const currentMessages = state.messages[conversationId] || [];
      
      const oldMsg = currentMessages.find(m => 
          (tempId && String(m.tempId) === String(tempId)) || 
          m.id === tempIdStr || 
          m.id === tempIdDashStr ||
          m.id === newMessage.id
      );
      
      const filteredMessages = currentMessages.filter(m => 
          String(m.tempId) !== String(tempId) && 
          m.id !== tempIdStr && 
          m.id !== tempIdDashStr && 
          m.id !== newMessage.id
      );
      
      const newMsgIdStr = newMessage.id ? String(newMessage.id) : '';
      // ✅ FIX: Use composite key for pendingReceipts lookup
      const pendingKey = newMsgIdStr ? `${newMessage.conversationId}:${newMsgIdStr}` : '';
      const pending = pendingKey ? pendingReceipts[pendingKey] : undefined;

      // [docs/44 A] A receipt that arrived before this row had its real id wins
      // over an older state carried by the new copy.
      const finalReceipt = pending ?? newMessage.receipt ?? oldMsg?.receipt;

      if (pending && pendingKey) {
          delete pendingReceipts[pendingKey];
      }

      const finalMessage: Message = {
        ...oldMsg,
        ...(newMessage as Message), 
        // === FIX CENTANG BIRU HILANG ===
        receipt: finalReceipt,
        content: newMessage.content !== undefined ? newMessage.content : oldMsg?.content,
        fileUrl: newMessage.fileUrl !== undefined ? newMessage.fileUrl : oldMsg?.fileUrl,
        fileKey: newMessage.fileKey !== undefined ? newMessage.fileKey : oldMsg?.fileKey,
        fileName: newMessage.fileName !== undefined ? newMessage.fileName : oldMsg?.fileName,
        fileType: newMessage.fileType !== undefined ? newMessage.fileType : oldMsg?.fileType,
        fileSize: newMessage.fileSize !== undefined ? newMessage.fileSize : oldMsg?.fileSize,
        duration: newMessage.duration !== undefined ? newMessage.duration : oldMsg?.duration,
        isBlindAttachment: newMessage.isBlindAttachment !== undefined ? newMessage.isBlindAttachment : oldMsg?.isBlindAttachment,
        repliedTo: newMessage.repliedTo !== undefined ? newMessage.repliedTo : oldMsg?.repliedTo,
        tempId: oldMsg?.tempId || tempId, 
        optimistic: false
      };

      // Simpan pembaruan utuh ke IndexedDB
      shadowVault.upsertMessages([finalMessage]); 

      const newMessages = [...filteredMessages, finalMessage]
          // [docs/28 Tier 2 — B1] urutan sama dengan daftar pesan (seq-aware).
          .sort(compareMessagesByOrder)
          .filter(m => m.type !== 'SYSTEM' && String(m.type) !== 'SYSTEM_KEY_REQUEST');

      return {
        messages: {
            ...state.messages,
            [conversationId]: newMessages
        }
      };
    })
  },

  removeMessage: (conversationId, messageId) => {
    const messages = get().messages[conversationId] || [];
    const messageToRemove = messages.find(m => m.id === messageId);

    if (messageToRemove) {
        if (messageToRemove.fileUrl?.startsWith('blob:')) {
          URL.revokeObjectURL(messageToRemove.fileUrl);
        }
        shadowVault.upsertMessages([{ ...messageToRemove, content: null, fileUrl: undefined, isDeletedLocal: true }]).catch(captureAndLog);
    } else {
        shadowVault.upsertMessages([{ id: messageId, conversationId, isDeletedLocal: true, createdAt: new Date().toISOString(), senderId: 'unknown' } as Message]).catch(captureAndLog);
    }

    import('@utils/crypto').then(m => m.deleteMessageKeySecurely(messageId)).catch(captureAndLog);

    const updatedMessages = messages.map(m => {
        if (m.id === messageId) {
            return { ...m, content: null, fileUrl: undefined, isDeletedLocal: true, reactions: [] };
        }
        if (m.reactions && m.reactions.some(r => r.id === messageId)) {
            return {
                ...m,
                reactions: m.reactions.filter(r => r.id !== messageId)
            };
        }
        return m;
    });

    set(state => ({
      messages: {
          ...state.messages,
          [conversationId]: updatedMessages,
      }
    }));

    // [2026-10-18] Kalau pesan yang dihapus adalah preview daftar chat, teksnya
    // dulu tetap terpampang (preview hanya diperbarui saat ada pesan berikutnya)
    // — daftar chat menampilkan pesan yang sudah tidak ada. Hitung ulang ke pesan
    // terlihat berikutnya, atau `null` bila riwayatnya habis.
    void (async () => {
      try {
        const m = await import('@store/conversation');
        const conv = m.useConversationStore.getState().conversations.find(c => c.id === conversationId);
        if (conv?.lastMessage?.id !== messageId) return;
        const { pickPreviewLastMessage } = await import('@utils/messagePreview');
        const fallback = pickPreviewLastMessage(updatedMessages.filter(msg => msg.id !== messageId));
        m.useConversationStore.getState().forceConversationLastMessage(conversationId, fallback);
      } catch (e) {
        captureAndLog(e);
      }
    })();
  },

  updateMessage: (conversationId, messageId, updates) => {
    set(state => {
      let updatedMessages = (state.messages[conversationId] || []).map(m => m.id === messageId ? { ...m, ...updates } : m);
      const updatedMsg = updatedMessages.find(m => m.id === messageId);

      if (updatedMsg) {
        let messageForPreview = updatedMsg;
        if (updatedMsg.isViewOnce && updatedMsg.isViewed) {
            import('@utils/crypto').then(m => m.deleteMessageKeySecurely(messageId)).catch(captureAndLog);
            const tombstone = { ...updatedMsg, content: null, fileUrl: undefined, isDeletedLocal: true };
            shadowVault.upsertMessages([tombstone]).catch(captureAndLog);
            updatedMessages = updatedMessages.map(m => m.id === messageId ? tombstone : m);
            messageForPreview = tombstone;
        } else {
            shadowVault.upsertMessages([updatedMsg]); 
        }

        import('@store/conversation').then(async (m) => {
            const conv = m.useConversationStore.getState().conversations.find(c => c.id === conversationId);
            if (conv?.lastMessage?.id !== messageId) return;

            // [2026-10-18] Pesan yang menjadi preview bisa berubah menjadi
            // "tidak terlihat" (view-once dibuka, dihapus/unsend). Dulu jalur ini
            // menuliskan nisan ke `lastMessage` → daftar chat menampilkan
            // "belum ada pesan" padahal masih ada riwayat. Sekarang preview
            // dihitung ulang dari pesan terlihat TERBARU yang tersisa.
            const { isPreviewableMessage, pickPreviewLastMessage } = await import('@utils/messagePreview');
            if (isPreviewableMessage(messageForPreview)) {
                m.useConversationStore.getState().updateConversationLastMessage(conversationId, messageForPreview);
                return;
            }

            const remaining = updatedMessages.filter(msg => msg.id !== messageId);
            const fallback = pickPreviewLastMessage(remaining);
            m.useConversationStore.getState().forceConversationLastMessage(conversationId, fallback);
        }).catch(captureAndLog);
      }
      return { messages: { ...state.messages, [conversationId]: updatedMessages } };
    })
  },
  
  addLocalReaction: (conversationId, messageId, reaction: { id: string; emoji: string; userId: string; isMessage?: boolean }) => set(state => ({
    messages: {
      ...state.messages,
      [conversationId]: (state.messages[conversationId] || []).map(m => {
        if (m.id === messageId) {
          const newReactions = [...(m.reactions || [])];
          if (!newReactions.some(r => r.id === reaction.id)) {
            newReactions.push({ ...reaction, userId: asUserId(reaction.userId) });
            }
            const updated = { ...m, reactions: newReactions };
            persistReactionsToVault(updated);
            return updated;
            }
            return m;
            })
            }
            })),

            removeLocalReaction: (conversationId, messageId, reactionId) => set(state => ({
              messages: {
                ...state.messages,
                [conversationId]: (state.messages[conversationId] || []).map(m => {
                  if (m.id !== messageId) return m;
                  const updated = { ...m, reactions: (m.reactions || []).filter(r => r.id !== reactionId) };
                  persistReactionsToVault(updated);
                  return updated;
                })
              }
            })),

            replaceOptimisticReaction: (conversationId, messageId, tempId, finalReaction) => set(state => ({
            messages: {
            ...state.messages,
            [conversationId]: (state.messages[conversationId] || []).map(m => {
            if (m.id === messageId) {
            const updated = {
            ...m,
            reactions: (m.reactions || []).map(r => r.id === tempId ? { ...finalReaction, userId: asUserId(finalReaction.userId) } : r),
            };
            persistReactionsToVault(updated);
            return updated;
            }
            return m;
            })
            }
            })),
            
            updateSenderDetails: (user) => set(state => {
            const newMessages = { ...state.messages };
            for (const convoId in newMessages) {
            const list = newMessages[convoId];
            if (list) {
              newMessages[convoId] = list.map(m => m.sender?.id === user.id ? { ...m, sender: { ...(m.sender || { id: user.id }), ...user } } : m) as Message[];
            }
            }
            return { messages: newMessages };
            }),

            // [docs/44 A + §44.13 item 3] Aggregate receipts: one state per
            // message, never a per-member list. A batch from another member only
            // moves messages I sent; my own READ marks that I acknowledged it.
            applyReceivedReceipts: (conversationId, messageIds, status) => {
            const meId = useAuthStore.getState().user?.id;
            let changed: Message[] = [];
            set(state => {
              const result = applyReceiptToMessages(state.messages[conversationId], {
                conversationId, messageIds, receipt: status, meId, onlyMine: true,
              });
              if (!result) return state;
              changed = result.changed;
              return { messages: { ...state.messages, [conversationId]: result.messages } };
            });
            persistReceiptRows(changed);
            // A batch can arrive before the optimistic row got its real id.
            const known = new Set<string>((get().messages[conversationId] ?? []).map(m => String(m.id)));
            for (const id of messageIds) {
              if (!known.has(id)) pendingReceipts[conversationId + ":" + id] = status;
            }
            },

            markMessagesReadByMe: (conversationId, messageIds) => {
            let changed: Message[] = [];
            set(state => {
              const result = applyReceiptToMessages(state.messages[conversationId], {
                conversationId, messageIds, receipt: "READ", meId: undefined, onlyMine: false,
              });
              if (!result) return state;
              changed = result.changed;
              return { messages: { ...state.messages, [conversationId]: result.messages } };
            });
            persistReceiptRows(changed);
            },

            clearMessagesForConversation: (conversationId, opts) => {
            // [BUGFIX 2026-10-18] Kick (`preserveVault`) tidak boleh menyentuh
            // vault/kunci: pesan tetap disimpan dan kunci era lama dipakai lagi
            // untuk membaca riwayat setelah anggota di-add kembali.
            if (!opts?.preserveVault) {
                shadowVault.deleteConversationMessages(conversationId).catch(captureAndLog);
                import('@utils/crypto').then(m => m.deleteConversationKeychain(conversationId)).catch(captureAndLog);
            }

            set(state => {
            const newMessages = { ...state.messages };
            delete newMessages[conversationId];
            return { messages: newMessages };
            });
            },

            retrySendMessage: (message: Message) => {
            const { conversationId, tempId, preview, fileUrl, fileName, fileType, fileSize, repliedToId } = message;
            set(state => ({
            messages: { ...state.messages, [conversationId]: state.messages[conversationId]?.filter(m => m.tempId !== tempId) || [] },
            }));
            get().sendMessage(conversationId, { content: preview, fileUrl, fileName, fileType, fileSize, repliedToId }, tempId);
            },

            resendPendingMessages: () => {
            const state = get();
            Object.entries(state.messages).forEach(([_conversationId, messages]) => {
            messages
            .filter(m => m.optimistic && !m.error)
            .forEach(m => {
            get().retrySendMessage(m);
            });
            });
            },

    addSystemMessage: async (conversationId, content) => {
        const systemMessage: Message = {
            id: asMessageId(`system_${Date.now()}_${Math.random().toString(36).substring(7)}`),
            type: 'SYSTEM',
            conversationId: asConversationId(conversationId),
            content,
            createdAt: new Date().toISOString(),
            senderId: asUserId('system'),
            reactions: []
        };

        // Persistent save
        const { shadowVault } = await import('@lib/shadowVaultDb');
        await shadowVault.upsertMessages([systemMessage]);

        set(state => ({
            messages: {
                ...state.messages,
                [conversationId]: [...(state.messages[conversationId] || []), systemMessage]
            }
        }));
    },
            
  reDecryptPendingMessages: async (conversationId: string) => {
    // Process without delay as we are called strictly after key is stored
    const state = get();
    const conversationMessages = state.messages[conversationId] || [];

    const mainPending = conversationMessages.filter(
      m => m.content === 'waiting_for_key' || m.content === '[Requesting key to decrypt...]' || m.content === '<Decryption Failed>' || (m.content && m.content.includes('[Decryption Failed'))
    );

    const queuePending = state.pendingDecryptions.filter(m => m.conversationId === conversationId);

    const pendingMessages = [...mainPending, ...queuePending];

    if (pendingMessages.length === 0) {
      return;
    }

    const reDecryptedMessages: Message[] = [];
    for (const msg of pendingMessages) {
        try {
            const decrypted = await decryptMessageObject(msg);
            if (decrypted) {
                const [enriched] = enrichMessagesWithSenderProfile(conversationId, [decrypted]);
                if (enriched) reDecryptedMessages.push(enriched);
            }
        } catch (e) {
            console.error(`[Re-Decrypt] Failed for msg ${msg.id}:`, e);
            reDecryptedMessages.push(msg);
        }
    }

    const processedIds = new Set(reDecryptedMessages.map(m => m.id));
    set(state => ({
        pendingDecryptions: state.pendingDecryptions.filter(m => m.conversationId !== conversationId || !processedIds.has(m.id))
    }));

    const messageMap = new Map(conversationMessages.map(m => [m.id, m]));
    reDecryptedMessages.forEach(m => {
        if (m.content !== 'waiting_for_key' && m.content !== '[Requesting key to decrypt...]' && m.content !== '<Decryption Failed>' && !(m.content && m.content.includes('[Decryption Failed'))) {
             const payload = parseReaction(m.content);
             if (payload) {
                 get().addLocalReaction(conversationId, payload.targetMessageId, {
                     id: m.id,
                     
                     emoji: payload.emoji,
                     userId: m.senderId,
                     isMessage: true
                 });
                 messageMap.delete(m.id);
                 return;
             }
             messageMap.set(m.id, m);
        } else {
             messageMap.set(m.id, m);
        }
    });
    
    // [docs/28 Tier 2 — B1] urutan seq-aware (pending di akhir, legacy di bawah).
    const newMessagesForConvo = Array.from(messageMap.values()).sort(compareMessagesByOrder);

    set({
      messages: {
        ...state.messages,
        [conversationId]: newMessagesForConvo,
      },
    });

    // [INVARIANT 3 — PERSIST-BEFORE-RENDER 2026-10-02] Hasil re-decrypt yang
    // SUKSES wajib masuk Shadow Vault — dulu hanya update Zustand, sehingga
    // bubble yang terlihat "sudah berhasil" hilang dekripsinya setelah reload
    // (vault masih menyimpan plaintext gagal/lama).
    const persisted = reDecryptedMessages.filter(m =>
      m.content !== 'waiting_for_key' &&
      m.content !== '[Requesting key to decrypt...]' &&
      m.content !== '<Decryption Failed>' &&
      !(m.content && m.content.includes('[Decryption Failed')) &&
      !m.error
    );
    if (persisted.length > 0) {
      shadowVault.upsertMessages(persisted).catch(captureAndLog);
    }
  },

  failPendingMessages: (conversationId: string, reason: string) => {
    set(state => {
      const conversationMessages = state.messages[conversationId];
      if (!conversationMessages) return state;

      const newMessages = conversationMessages.map(m => {
        if (m.content === 'waiting_for_key' || m.content === '[Requesting group key...]' || m.content === '[Requesting key to decrypt...]') {
          return { ...m, content: reason };
        }
        return m;
      });

      return {
        messages: {
          ...state.messages,
          [conversationId]: newMessages,
        },
      };
    });
  },
}));