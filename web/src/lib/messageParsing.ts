// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * [docs/44] Message content parsing and assembly, split out of
 * `store/message.ts`. These functions are pure over their input (one dynamic
 * vault import aside), so they can be read and changed without the store.
 */

import type { Message } from '@nyx/shared';
import { asMessageId, asUserId, asConversationId } from '@nyx/shared';
import { isReactionPayload, isEditPayload, isSilentPayload, isStoryReplyPayload, type SilentPayload } from '@utils/typeGuards';
import { saveStoryKey } from '@lib/shadowVaultDb';
import { compareMessagesByOrder } from '@utils/messageOrder';

// Robust helper to parse reaction payload
export function parseReaction(content: string | null | undefined): { targetMessageId: string, emoji: string } | null {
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

export function parseEdit(content: string | null | undefined): { targetMessageId: string, text: string } | null {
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

export function parseSilent(content: string | null | undefined): SilentPayload | null {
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
export function processMessagesAndReactions(decryptedItems: Message[], existingMessages: Message[] = []) {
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
