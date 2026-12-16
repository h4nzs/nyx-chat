// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type {
  ConversationRecord,
  DecryptedMessageRecord,
  PqDrSessionRecord,
  ProfileCacheRecord,
} from './storage/types';
import {
  deleteAppRow,
  getAppRow,
  listAppRows,
  putAppRow,
  putAppRows,
} from './storage/appStorage';
import type { Message, Conversation } from '@store/conversation';
import { getSodium } from '@lib/sodiumInitializer';
import { asMessageId, asConversationId, asUserId } from '@nyx/shared';
import type { StoryId } from '@nyx/shared';
import {
  isExpiredMessageRow,
  openLocalFlag,
  openLocalNumber,
  openLocalText,
  readLocalExpiresAt,
  sealLocalFlag,
  sealLocalNumber,
  sealLocalText,
} from './localAtRest';
import {
  mirrorDeleteConversation,
  mirrorDeleteMessage,
  mirrorDeleteMessages,
  mirrorMessageRows,
  readAllSqliteMessages,
  readSqliteMessage,
  readSqliteMessages,
  readSqliteMessagesByIds,
} from './storage/sqliteMessages';
import {
  AT_REST_PREFIX,
  deleteGroupStates,
  deletePqDrSessionRow,
  deletePqDrSessionRows,
  deleteRatchetSession,
  getPqDrSessionRow,
  listPqDrSessionRows,
  putPqDrSessionRow,
} from './keychainDb';
import {
  ensureOrderFields,
  hasIndexableOrder,
  openOrderInstant,
} from './localOrderKey';

async function writeMessageRows(rows: DecryptedMessageRecord[]): Promise<void> {
  if (rows.length === 0) return;
  await mirrorMessageRows(rows);
}

async function deleteMessageRow(id: string): Promise<void> {
  await mirrorDeleteMessage(id);
}

async function deleteConversationMessageRows(conversationId: string): Promise<void> {
  await mirrorDeleteConversation(conversationId);
}

let vaultKeyCache: { key: Uint8Array; privateKeyRef: Uint8Array } | null = null;

const getVaultKey = async () => {
  const { privateKey } = await (await import('@store/auth')).useAuthStore.getState().getPqEncryptionKeyPair();
  if (!privateKey) {
    vaultKeyCache = null;
    throw new Error("Vault locked: Identity key not found in memory.");
  }
  if (vaultKeyCache && vaultKeyCache.privateKeyRef === privateKey) {
    return vaultKeyCache.key;
  }
  const sodium = await getSodium();
  const key = sodium.crypto_generichash(32, privateKey, null);
  vaultKeyCache = { key, privateKeyRef: privateKey };
  return key;
};

export const encryptVaultText = async (text: string): Promise<string> => {
  const key = await getVaultKey();
  const sodium = await getSodium();
  const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING);
  const { workerXChaChaSeal } = await import('@lib/crypto-worker-proxy');
  return workerXChaChaSeal(keyB64, text);
};

export const decryptVaultText = async (encryptedBase64: string): Promise<string | null> => {
  try {
    const key = await getVaultKey();
    const sodium = await getSodium();
    const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING);
    const { workerXChaChaOpen } = await import('@lib/crypto-worker-proxy');
    return await workerXChaChaOpen(keyB64, encryptedBase64);
  } catch (_e) {
    return null;
  }
};

class NyxShadowVaultProxy {
  async savePqDrSession(record: Omit<PqDrSessionRecord, 'id'> & { id?: string }): Promise<void> {
    try {
      const encryptedState = await encryptVaultText(JSON.stringify(record.state));
      const id = record.id || `${record.conversationId}_${record.peerDeviceId || 'unknown'}`;
      await putPqDrSessionRow({
        ...record,
        id,
        lastActivity: typeof record.lastActivity === 'number'
          ? (await sealLocalNumber(record.lastActivity)) ?? record.lastActivity
          : record.lastActivity,
        state: encryptedState as unknown as PqDrSessionRecord['state'] 
      });
    } catch (e) {
      console.error("Failed to save PQ-DR session:", e);
    }
  }

  async getPqDrSession(conversationId: string, peerDeviceId?: string): Promise<PqDrSessionRecord | undefined> {
    try {
      if (peerDeviceId) {
          const id = `${conversationId}_${peerDeviceId}`;
          const record = await getPqDrSessionRow(id);
          if (!record) return undefined;
          return this.decryptPqDrSession(record);
      }

      const records = await listPqDrSessionRows(conversationId);
      if (records.length === 0) return undefined;

      const instants = await Promise.all(records.map((r) => openLocalNumber(r.lastActivity)));
      const newest = records
        .map((record, i) => ({ record, at: instants[i] ?? 0 }))
        .sort((a, b) => b.at - a.at)[0];
      return newest ? this.decryptPqDrSession(newest.record) : undefined;
    } catch (e) {
      console.error("Failed to get PQ-DR session:", e);
      return undefined;
    }
  }

  private async decryptPqDrSession(record: PqDrSessionRecord): Promise<PqDrSessionRecord | undefined> {
      if (typeof record.state === 'string') {
        const decryptedStateStr = await decryptVaultText(record.state);
        if (decryptedStateStr) {
          return {
            ...record,
            lastActivity: (await openLocalNumber(record.lastActivity)) ?? 0,
            state: JSON.parse(decryptedStateStr)
          };
        }
      }
      return undefined;
  }

  async hasPqDrSession(conversationId: string): Promise<boolean> {
    try {
      return (await listPqDrSessionRows(conversationId)).length > 0;
    } catch (e) {
      console.error("Failed to check PQ-DR session:", e);
      return false;
    }
  }

  async deletePqDrSession(conversationId: string, peerDeviceId?: string): Promise<void> {
    try {
      if (peerDeviceId) {
         await deletePqDrSessionRow(`${conversationId}_${peerDeviceId}`);
      } else {
         await deletePqDrSessionRows(conversationId);
      }
    } catch (e) {
      console.error("Failed to delete PQ-DR session:", e);
    }
  }

  async exportDatabase(): Promise<string> {
    try {
      const messages = await readAllSqliteMessages();
      return JSON.stringify({ messages });
    } catch (e) {
      console.error("Export DB failed:", e);
      return "{}";
    }
  }

  async importDatabase(jsonString: string): Promise<void> {
    try {
      const data = JSON.parse(jsonString);
      if (data.messages && Array.isArray(data.messages)) {
        const normalized: DecryptedMessageRecord[] = [];
        for (const row of data.messages as DecryptedMessageRecord[]) {
          normalized.push(await ensureOrderFields(row));
        }
        await writeMessageRows(normalized);
        console.log(`[ShadowVault] Successfully imported ${normalized.length} messages.`);
      }
    } catch (e) {
      console.error("Import DB failed:", e);
    }
  }

  private static isSealed(value: unknown): boolean {
    return typeof value === 'string' && value.startsWith(AT_REST_PREFIX);
  }

  async migrateAtRestSealing(): Promise<number> {
    let updated = 0;
    try {
      const rows = await readAllSqliteMessages();
      const sealedRows: DecryptedMessageRecord[] = [];
      for (const row of rows) {
        const sealed = await this.sealLegacyStructFields(row);
        if (sealed) sealedRows.push(sealed);
      }
      await writeMessageRows(sealedRows);
      updated += sealedRows.length;

      const convs = await listAppRows<ConversationRecord>('conversations');
      const sealedConvs: typeof convs = [];
      for (const conv of convs) {
        if (typeof conv.isGroup !== 'boolean') continue;
        const sealed = await sealLocalFlag(conv.isGroup);
        if (!sealed) continue;
        sealedConvs.push({ ...conv, isGroup: sealed });
      }
      if (sealedConvs.length > 0) await putAppRows('conversations', sealedConvs);
      updated += sealedConvs.length;

      const profiles = await listAppRows<ProfileCacheRecord>('profileCache');
      const sealedProfiles = [];
      for (const profile of profiles) {
        if (typeof profile.updatedAt !== 'number') continue;
        const sealed = await sealLocalNumber(profile.updatedAt);
        if (!sealed) continue;
        sealedProfiles.push({ ...profile, updatedAt: sealed });
      }
      if (sealedProfiles.length > 0) await putAppRows('profileCache', sealedProfiles);
      updated += sealedProfiles.length;

      const sessions = await listPqDrSessionRows();
      let sealedSessionCount = 0;
      for (const session of sessions) {
        if (typeof session.lastActivity !== 'number') continue;
        const sealed = await sealLocalNumber(session.lastActivity);
        if (!sealed) continue;
        await putPqDrSessionRow({ ...session, lastActivity: sealed });
        sealedSessionCount += 1;
      }
      updated += sealedSessionCount;
    } catch (e) {
      if (e instanceof Error && e.name === 'AtRestSealUnavailableError') {
        console.debug('[ShadowVault] At-rest sealing skipped: vault locked');
      } else {
        console.error('[ShadowVault] At-rest sealing migration failed:', e);
      }
    }
    return updated;
  }

  private async sealLegacyStructFields(
    row: DecryptedMessageRecord
  ): Promise<DecryptedMessageRecord | null> {
    const ordered = await ensureOrderFields(row);
    const next: DecryptedMessageRecord = { ...ordered };
    let changed =
      (ordered.orderBucketMs ?? null) !== (row.orderBucketMs ?? null) ||
      (ordered.createdAtSealed ?? null) !== (row.createdAtSealed ?? null) ||
      (ordered.createdAt ?? null) !== (row.createdAt ?? null);

    if (typeof next.senderId === 'string' && !NyxShadowVaultProxy.isSealed(next.senderId)) {
      const sealed = await sealLocalText(next.senderId);
      if (sealed) {
        next.senderId = sealed;
        changed = true;
      }
    }

    if (
      typeof next.repliedToId === 'string' &&
      next.repliedToId.length > 0 &&
      !NyxShadowVaultProxy.isSealed(next.repliedToId)
    ) {
      const sealed = await sealLocalText(next.repliedToId);
      if (sealed) {
        next.repliedToId = sealed;
        changed = true;
      }
    }

    for (const key of ['isViewOnce', 'isDeletedLocal'] as const) {
      if (typeof next[key] === 'boolean') {
        const sealed = await sealLocalFlag(next[key]);
        if (sealed) {
          next[key] = sealed;
          changed = true;
        }
      }
    }

    if (typeof next.expiresAt === 'number' && Number.isFinite(next.expiresAt)) {
      const sealed = await sealLocalNumber(next.expiresAt);
      if (sealed) {
        next.expiresAt = sealed;
        changed = true;
      }
    } else if (
      typeof next.expiresAt === 'string' &&
      next.expiresAt.length > 0 &&
      !NyxShadowVaultProxy.isSealed(next.expiresAt)
    ) {
      const ms = Date.parse(next.expiresAt);
      if (Number.isFinite(ms)) {
        const sealed = await sealLocalNumber(ms);
        if (sealed) {
          next.expiresAt = sealed;
          changed = true;
        }
      }
    }

    if (typeof next.seq === 'number' && next.seq > 0) {
      const sealed = await sealLocalNumber(next.seq);
      if (sealed) {
        next.seq = sealed;
        changed = true;
      }
    }

    if (typeof next.sentAt === 'number' && Number.isFinite(next.sentAt)) {
      const sealed = await sealLocalNumber(next.sentAt);
      if (sealed) {
        next.sentAt = sealed;
        changed = true;
      }
    }

    return changed ? next : null;
  }

  async normalizeOrderIndex(): Promise<number> {
    const rows = await readAllSqliteMessages();
    const updates: DecryptedMessageRecord[] = [];
    for (const row of rows) {
      if (hasIndexableOrder(row) && row.createdAtSealed) continue;
      const normalized = await ensureOrderFields(row);
      if (
        (normalized.orderBucketMs ?? null) !== (row.orderBucketMs ?? null) ||
        (normalized.createdAtSealed ?? null) !== (row.createdAtSealed ?? null) ||
        (normalized.createdAt ?? null) !== (row.createdAt ?? null)
      ) {
        updates.push(normalized);
      }
    }
    await writeMessageRows(updates);
    return updates.length;
  }

  async upsertMessages(messages: Message[]) {
    const validMessages = messages.filter(m => {
      if ((m as Record<string, unknown>).type === 'GROUP_KEY' || (m as Record<string, unknown>).type === 'KEY_SYNC') return false;

      const hasContent = m.content && m.content !== 'waiting_for_key' && !m.content.startsWith('[') && !m.content.startsWith('{');
      const isFile = !!(m.fileUrl || m.isBlindAttachment);
      const isTombstone = !!m.isDeletedLocal;

      if (m.error) return false;
      if (hasContent && typeof m.content === 'string' && m.content.includes('Failed to decrypt message')) return false;

      return hasContent || isFile || isTombstone;
    });

    if (validMessages.length === 0) return;

    try {
      const ids = validMessages.map((m) => String(m.id));
      const existingRows = await readSqliteMessagesByIds(ids);
      const existingById = new Map(existingRows.map((row) => [String(row.id), row]));
      const records: DecryptedMessageRecord[] = [];
      for (const m of validMessages) {
        const existing = existingById.get(String(m.id));
        
        let encryptedContent: string | null = null;
        let encryptedRepliedTo: string | undefined = undefined;
        let encryptedReactions: string | undefined = existing?.reactions ?? undefined;
        let encryptedSenderName: string | undefined = undefined;
        let encryptedSenderUsername: string | undefined = undefined;
        let encryptedSenderAvatarUrl: string | undefined = undefined;
        let encryptedFileMeta: string | undefined = undefined;

        if (m.content && !m.isDeletedLocal) {
            encryptedContent = await encryptVaultText(m.content);
        }
        
        if (m.repliedTo) {
             const repliedToStr = JSON.stringify(m.repliedTo);
             encryptedRepliedTo = await encryptVaultText(repliedToStr);
        } else if (existing?.repliedTo) {
             encryptedRepliedTo = existing.repliedTo;
        }

        let encryptedReceipt: string | undefined = existing?.receipt ?? undefined;
        if (m.receipt === 'DELIVERED' || m.receipt === 'READ') {
            encryptedReceipt = (await sealLocalText(JSON.stringify(m.receipt))) ?? undefined;
        }

        let autoDeleteRaw: boolean | string | undefined = existing?.autoDelete;
        if (typeof m.autoDelete === 'boolean') {
            autoDeleteRaw = (await sealLocalFlag(m.autoDelete)) ?? m.autoDelete;
        }

        if (Array.isArray(m.reactions)) {
            encryptedReactions = (await sealLocalText(JSON.stringify(m.reactions))) ?? undefined;
        }

        const mSender = m.sender as { name?: string; username?: string; avatarUrl?: string } | undefined;
        const hasValidName = mSender?.name && mSender.name !== 'Unknown' && mSender.name !== 'Encrypted User';
        
        if (hasValidName) {
            encryptedSenderName = (await encryptVaultText(String(mSender.name))) || undefined;
            if (mSender.username) {
                encryptedSenderUsername = await encryptVaultText(mSender.username);
            }
            if (mSender.avatarUrl) {
                encryptedSenderAvatarUrl = await encryptVaultText(mSender.avatarUrl);
            }
        } else if (existing?.senderName) {
            encryptedSenderName = existing.senderName;
            encryptedSenderUsername = existing.senderUsername;
            encryptedSenderAvatarUrl = existing.senderAvatarUrl;
        } else if (mSender?.avatarUrl) {
            encryptedSenderAvatarUrl = await encryptVaultText(mSender.avatarUrl);
        }

        if (m.fileUrl || m.isBlindAttachment) {
            encryptedFileMeta = await encryptVaultText(JSON.stringify({
                fileUrl: m.fileUrl,
                fileKey: m.fileKey,
                fileName: m.fileName,
                fileType: m.fileType,
                fileSize: m.fileSize,
                duration: m.duration,
                isBlindAttachment: m.isBlindAttachment
            }));
        }
        
        let expiresAtRaw: string | number | null = existing?.expiresAt ?? null;
        if (m.autoDelete === true) {
          const ms = m.expiresAt ? Date.parse(m.expiresAt) : Number.NaN;
          if (Number.isFinite(ms)) {
            const current = await readLocalExpiresAt(existing?.expiresAt ?? null);
            if (current !== ms) expiresAtRaw = (await sealLocalNumber(ms)) ?? ms;
          }
        } else if (!existing) {
          expiresAtRaw = null;
        }

        records.push(await ensureOrderFields({
          id: m.id,
          conversationId: m.conversationId,
          content: encryptedContent, 
          repliedToId: m.repliedToId
            ? (await sealLocalText(m.repliedToId)) ?? m.repliedToId
            : existing?.repliedToId,
          repliedTo: encryptedRepliedTo,
          reactions: encryptedReactions,
          receipt: encryptedReceipt,
          autoDelete: autoDeleteRaw,
          createdAt: m.sentAt ? new Date(m.sentAt).toISOString() : m.createdAt,
          senderId: (await sealLocalText(m.senderId)) ?? m.senderId,
          senderName: encryptedSenderName,
          senderUsername: encryptedSenderUsername,
          senderAvatarUrl: encryptedSenderAvatarUrl,
          isViewOnce: (await sealLocalFlag(m.isViewOnce)) ?? m.isViewOnce,
          isDeletedLocal: (await sealLocalFlag(m.isDeletedLocal)) ?? m.isDeletedLocal,
          fileMeta: encryptedFileMeta || existing?.fileMeta,
          expiresAt: expiresAtRaw,
          sentAt: m.sentAt
            ? (await sealLocalNumber(m.sentAt)) ?? m.sentAt
            : existing?.sentAt,
          seq: (typeof m.seq === 'number' && m.seq > 0)
            ? (await sealLocalNumber(m.seq)) ?? undefined
            : existing?.seq
        }));
      }
      await writeMessageRows(records);
    } catch (err) {
      console.error("Iron Vault Encryption Error:", err);
    }
  }

  async getMessagesByConversation(conversationId: string, limit: number = 50, beforeDate?: string): Promise<Message[]> {
    try {
      const rows = await readSqliteMessages(conversationId, limit, beforeDate);

      const now = Date.now();
      queueMicrotask(async () => {
        try {
          const expired: string[] = [];
          for (const row of await readAllSqliteMessages()) {
            if (row.conversationId !== conversationId) continue;
            if (await isExpiredMessageRow(row, now)) expired.push(row.id);
          }
          if (expired.length > 0) await mirrorDeleteMessages(expired);
        } catch (e) {
          console.error("Failed to clean expired messages:", e);
        }
      });

      return this.parseRecordsToMessages(rows);
    } catch (e: unknown) {
      console.error("Vault Query Error:", e);
      return [];
    }
  }

  private async parseRecordsToMessages(records: DecryptedMessageRecord[]): Promise<Message[]> {
     const messages: Message[] = [];
      for (const r of records) {
        messages.push(await this.decodeMessageRecord(r));
      }
      return messages;
  }

  async decodeMessageRecord(r: DecryptedMessageRecord): Promise<Message> {
        
        let plainText: string | null = null;
        let decryptedRepliedTo: Message | undefined = undefined;
        let decryptedSenderName: string | undefined = undefined;
        let decryptedSenderUsername: string | undefined = undefined;
        let decryptedSenderAvatarUrl: string | undefined = undefined;
        let decryptedFileMeta: Partial<Message> | undefined = undefined;

        const isDeletedLocal = (await openLocalFlag(r.isDeletedLocal)) === true;
        const isViewOnce = (await openLocalFlag(r.isViewOnce)) === true;
        const autoDelete = (await openLocalFlag(r.autoDelete)) === true;
        const senderIdText = (await openLocalText(r.senderId)) ?? r.senderId;
        const repliedToIdText = r.repliedToId ? await openLocalText(r.repliedToId) : null;
        const expiresAtMs = await readLocalExpiresAt(r.expiresAt);

        if (r.content && !isDeletedLocal) plainText = await decryptVaultText(r.content);
        if (r.repliedTo) {
            const rawRepliedTo = await decryptVaultText(r.repliedTo);
            if (rawRepliedTo) { 
                try { decryptedRepliedTo = JSON.parse(rawRepliedTo); } catch {  }
            }
        }
        if (r.senderName) decryptedSenderName = await decryptVaultText(r.senderName) || undefined;
        if (r.senderUsername) decryptedSenderUsername = await decryptVaultText(r.senderUsername) || undefined;
        if (r.senderAvatarUrl) decryptedSenderAvatarUrl = await decryptVaultText(r.senderAvatarUrl) || undefined;

        if (r.fileMeta) {
            const rawMeta = await decryptVaultText(r.fileMeta);
            if (rawMeta) { 
                try { decryptedFileMeta = JSON.parse(rawMeta); } catch {  }
            }
        }

        let decryptedReactions: Message['reactions'];
        if (r.reactions) {
            const rawReactions = await openLocalText(r.reactions);
            if (rawReactions) {
                try {
                    const parsed = JSON.parse(rawReactions);
                    if (Array.isArray(parsed)) {
                        type StoredReaction = NonNullable<Message['reactions']>[number];
                        decryptedReactions = parsed
                            .filter((e): e is StoredReaction =>
                                !!e && typeof e === 'object' && typeof (e as { emoji?: unknown }).emoji === 'string'
                            )
                            .map((e) => ({ ...e, userId: asUserId(String(e.userId)) }));
                    }
                } catch {  }
            }
        }

        let decryptedReceipt: Message['receipt'];
        if (r.receipt) {
            const rawReceipt = await openLocalText(r.receipt);
            if (rawReceipt) {
                try {
                    const parsed: unknown = JSON.parse(rawReceipt);
                    if (parsed === 'DELIVERED' || parsed === 'READ') decryptedReceipt = parsed;
                } catch {  }
            }
        }

        const msg: Message = {
          id: asMessageId(r.id),
          conversationId: asConversationId(r.conversationId),
          content: plainText,
          repliedToId: repliedToIdText ? asMessageId(repliedToIdText) : undefined,
          repliedTo: decryptedRepliedTo,
          reactions: decryptedReactions,
          receipt: decryptedReceipt,
          autoDelete,
          createdAt: new Date((await openOrderInstant(r)) ?? 0).toISOString(),
          senderId: asUserId(senderIdText),
          sender: {
              id: asUserId(senderIdText),
              name: decryptedSenderName || 'Unknown',
              username: decryptedSenderUsername,
              avatarUrl: decryptedSenderAvatarUrl
          },
          status: (() => {
              const raw = r.status?.toUpperCase();
              if (raw === 'SENDING' || raw === 'SENT' || raw === 'FAILED') {
                  return raw as 'SENDING' | 'SENT' | 'FAILED';
              }
              return 'SENT';
          })(),
          isViewOnce,
          isDeletedLocal,
          expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : undefined,
          sentAt: (await openLocalNumber(r.sentAt)) ?? undefined,
          seq: (await openLocalNumber(r.seq)) ?? undefined,
          fileUrl: decryptedFileMeta?.fileUrl,
          fileKey: decryptedFileMeta?.fileKey,
          fileName: decryptedFileMeta?.fileName,
          fileType: decryptedFileMeta?.fileType,
          fileSize: decryptedFileMeta?.fileSize,
          duration: decryptedFileMeta?.duration,
          isBlindAttachment: decryptedFileMeta?.isBlindAttachment
        };

        return msg;
  }

  async getMessagesForExport(): Promise<Message[]> {
    try {
      const rows = await readAllSqliteMessages();
      const now = Date.now();
      const messages: Message[] = [];
      for (const row of rows) {
        if (await isExpiredMessageRow(row, now)) continue;
        try {
          const msg = await this.decodeMessageRecord(row);
          if (msg.error) continue;
          if (msg.content === 'waiting_for_key') continue;
          if (msg.isViewOnce) continue;
          messages.push({ ...msg, receipt: undefined });
        } catch (e) {
          console.warn('[ShadowVault] Message row skipped during history export:', e);
        }
      }
      return messages;
    } catch (e) {
      console.error('Failed to read messages for history export', e);
      return [];
    }
  }

  async getMessage(id: string): Promise<Message | null> {
    try {
      const sqlite = await readSqliteMessage(id);
      if (!sqlite.available) return null;
      return sqlite.row ? await this.decodeMessageRecord(sqlite.row) : null;
    } catch (_e) {
      return null;
    }
  }

  async deleteMessage(id: string) {
    try {
      await deleteMessageRow(id);
    } catch (e) {
      console.error("Failed to delete message from vault", e);
    }
  }

  async deleteConversation(id: string) {
    try {
      await this.deleteConversationMessages(id);
      await deleteRatchetSession(id);
      await deleteGroupStates(id);
      await deleteAppRow('conversations', id);
    } catch (e) {
      console.error("Failed to delete conversation data from vault", e);
    }
  }

  async forgetConversation(id: string) {
    try {
      await deleteAppRow('conversations', id);
    } catch (e) {
      console.error("Failed to forget conversation record", e);
    }
  }

  async deleteConversationMessages(conversationId: string) {
    try {
      await deleteConversationMessageRows(conversationId);
    } catch (e) {
      console.error("Failed to delete conversation messages from vault", e);
    }
  }

  async saveConversation(conv: Conversation) {
    try {
      const encryptedParticipants = await encryptVaultText(JSON.stringify(conv.participants || []));
      let encryptedDecryptedMetadata: string | null = null;
      if (conv.decryptedMetadata) {
        encryptedDecryptedMetadata = await encryptVaultText(JSON.stringify(conv.decryptedMetadata));
      }
      await putAppRow('conversations', conv.id, {
        id: conv.id,
        isGroup: (await sealLocalFlag(conv.isGroup)) ?? conv.isGroup,
        encryptedMetadata: conv.encryptedMetadata || null,
        decryptedMetadata: encryptedDecryptedMetadata,
        participants: encryptedParticipants
      });
    } catch (e) {
      console.error("Failed to save conversation to vault", e);
    }
  }

  async getAllConversations(): Promise<Conversation[]> {
    try {
      const records = await listAppRows<ConversationRecord>('conversations');
      const conversations = await Promise.all(records.map(async r => {
        const decryptedParticipantsStr = await decryptVaultText(r.participants);
        const participants = decryptedParticipantsStr ? JSON.parse(decryptedParticipantsStr) : [];
        let decryptedMetadata: Record<string, unknown> | undefined = undefined;
        if (r.decryptedMetadata) {
          const decryptedMetaStr = await decryptVaultText(r.decryptedMetadata);
          if (decryptedMetaStr) {
            try {
              decryptedMetadata = JSON.parse(decryptedMetaStr);
            } catch {}
          }
        }
        return {
          id: r.id,
          isGroup: (await openLocalFlag(r.isGroup)) === true,
          encryptedMetadata: r.encryptedMetadata,
          decryptedMetadata,
          participants,
          unreadCount: 0,
          encryptionMode: 'SENDER_KEY' as const,
          lastMessage: null,
        } as Conversation;
      }));
      return conversations;
    } catch (e) {
      console.error("Failed to get all conversations from vault", e);
      return [];
    }
  }
}

export const shadowVault = new NyxShadowVaultProxy();

export async function saveStoryKey(storyId: string, base64Key: string): Promise<void> {
  const { encryptValueAtRest } = await import('./keychainDb');
  await putAppRow('storyKeys', storyId, { storyId: storyId as StoryId, key: await encryptValueAtRest(base64Key) });
}

export async function getStoryKey(storyId: string): Promise<string | null> {
  const { decryptValueAtRest } = await import('./keychainDb');
  const record = await getAppRow<{ storyId: StoryId; key: string }>('storyKeys', storyId);
  if (!record) return null;
  return decryptValueAtRest(record.key);
}