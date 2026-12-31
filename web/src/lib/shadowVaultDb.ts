// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConversationRecord, DecryptedMessageRecord, PqDrSessionRecord } from './storage/types'
import { deleteAppRow, getAppRow, listAppRows, putAppRow } from './storage/appStorage'
import type { Message, Conversation } from '@store/conversation'
import { getSodium } from '@lib/sodiumInitializer'
import { asMessageId, asConversationId, asUserId } from '@nyx/shared'
import type { StoryId } from '@nyx/shared'
import {
  isExpiredMessageRows,
  openLocalFlag,
  openLocalFlags,
  openLocalNumber,
  openLocalNumbers,
  openLocalTexts,
  sealLocalFlag,
  sealLocalFlags,
  sealLocalNumber,
  sealLocalNumbers,
  sealLocalTexts
} from './localAtRest'
import {
  mirrorDeleteConversation,
  mirrorDeleteMessage,
  mirrorMessageRows,
  readAllSqliteMessages,
  readSqliteMessage,
  readSqliteMessages,
  readSqliteMessagesByIds
} from './storage/sqliteMessages'
import * as sqliteMessagesModule from './storage/sqliteMessages'
import {
  deleteGroupStates,
  deletePqDrSessionRow,
  deletePqDrSessionRows,
  deleteRatchetSession,
  getPqDrSessionRow,
  listPqDrSessionRows,
  putPqDrSessionRow
} from './keychainDb'
import { ensureOrderFields, hasIndexableOrder, orderBucketOf } from './localOrderKey'
import { createLogger } from './logger'

const logger = createLogger('lib/shadowVaultDb')

async function writeMessageRows(rows: DecryptedMessageRecord[]): Promise<void> {
  if (rows.length === 0) return
  await mirrorMessageRows(rows)
}

async function deleteMessageRow(id: string): Promise<void> {
  await mirrorDeleteMessage(id)
}

async function deleteConversationMessageRows(conversationId: string): Promise<void> {
  await mirrorDeleteConversation(conversationId)
}

let messageUpsertChain: Promise<unknown> = Promise.resolve()

let vaultKeyCache: { key: Uint8Array; privateKeyRef: Uint8Array } | null = null

const getVaultKey = async () => {
  const { privateKey } = await (
    await import('@store/auth')
  ).useAuthStore
    .getState()
    .getPqEncryptionKeyPair()
  if (!privateKey) {
    vaultKeyCache = null
    throw new Error('Vault locked: Identity key not found in memory.')
  }
  if (vaultKeyCache && vaultKeyCache.privateKeyRef === privateKey) {
    return vaultKeyCache.key
  }
  const sodium = await getSodium()
  const key = sodium.crypto_generichash(32, privateKey, null)
  vaultKeyCache = { key, privateKeyRef: privateKey }
  return key
}

export const encryptVaultText = async (text: string): Promise<string> => {
  const key = await getVaultKey()
  const sodium = await getSodium()
  const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING)
  const { workerXChaChaSeal } = await import('@lib/crypto-worker-proxy')
  return workerXChaChaSeal(keyB64, text)
}

export const decryptVaultText = async (encryptedBase64: string): Promise<string | null> => {
  try {
    const key = await getVaultKey()
    const sodium = await getSodium()
    const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING)
    const { workerXChaChaOpen } = await import('@lib/crypto-worker-proxy')
    return await workerXChaChaOpen(keyB64, encryptedBase64)
  } catch (_e) {
    return null
  }
}

async function encryptVaultTexts(texts: string[]): Promise<string[]> {
  if (texts.length === 0) return []
  const key = await getVaultKey()
  const sodium = await getSodium()
  const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING)
  const proxy = await import('@lib/crypto-worker-proxy')
  let sealMany: ((key: string, plaintexts: string[]) => Promise<string[]>) | undefined
  try {
    const candidate = proxy.workerXChaChaSealMany
    if (typeof candidate === 'function') sealMany = candidate.bind(proxy)
  } catch {}
  if (sealMany) return await sealMany(keyB64, texts)
  return await Promise.all(texts.map((text) => proxy.workerXChaChaSeal(keyB64, text)))
}

export async function decryptVaultTexts(
  encrypted: (string | null | undefined)[]
): Promise<(string | null)[]> {
  const out: (string | null)[] = encrypted.map(() => null)
  const indexes: number[] = []
  const payloads: string[] = []
  encrypted.forEach((value, index) => {
    if (typeof value === 'string' && value.length > 0) {
      indexes.push(index)
      payloads.push(value)
    }
  })
  if (payloads.length === 0) return out
  try {
    const key = await getVaultKey()
    const sodium = await getSodium()
    const keyB64 = sodium.to_base64(key, sodium.base64_variants.URLSAFE_NO_PADDING)
    const proxy = await import('@lib/crypto-worker-proxy')
    let openMany: ((key: string, sealed: string[]) => Promise<(string | null)[]>) | undefined
    try {
      const candidate = proxy.workerXChaChaOpenMany
      if (typeof candidate === 'function') openMany = candidate.bind(proxy)
    } catch {}
    const plains: (string | null)[] = openMany
      ? await openMany(keyB64, payloads)
      : await Promise.all(
          payloads.map((payload) => proxy.workerXChaChaOpen(keyB64, payload).catch(() => null))
        )
    plains.forEach((plain, i) => {
      out[indexes[i]!] = plain
    })
    return out
  } catch {
    return out
  }
}

let expirySweepStarted = false

function scheduleExpirySweep(): void {
  if (expirySweepStarted) return
  expirySweepStarted = true
  queueMicrotask(async () => {
    try {
      let sweep: (() => Promise<number>) | undefined
      try {
        const candidate = sqliteMessagesModule.cleanupExpiredSqliteMessages
        if (typeof candidate === 'function') sweep = candidate.bind(sqliteMessagesModule)
      } catch {}
      if (sweep) await sweep()
    } catch (e) {
      logger.error('Failed to clean expired messages:', e)
    }
  })
}

class NyxShadowVaultProxy {
  async savePqDrSession(record: Omit<PqDrSessionRecord, 'id'> & { id?: string }): Promise<void> {
    try {
      const encryptedState = await encryptVaultText(JSON.stringify(record.state))
      const id = record.id || `${record.conversationId}_${record.peerDeviceId || 'unknown'}`
      await putPqDrSessionRow({
        ...record,
        id,
        lastActivity:
          typeof record.lastActivity === 'number'
            ? ((await sealLocalNumber(record.lastActivity)) ?? record.lastActivity)
            : record.lastActivity,
        state: encryptedState as unknown as PqDrSessionRecord['state']
      })
    } catch (e) {
      logger.error('Failed to save PQ-DR session:', e)
    }
  }

  async getPqDrSession(
    conversationId: string,
    peerDeviceId?: string
  ): Promise<PqDrSessionRecord | undefined> {
    try {
      if (peerDeviceId) {
        const id = `${conversationId}_${peerDeviceId}`
        const record = await getPqDrSessionRow(id)
        if (!record) return undefined
        return this.decryptPqDrSession(record)
      }

      const records = await listPqDrSessionRows(conversationId)
      if (records.length === 0) return undefined

      const instants = await Promise.all(records.map((r) => openLocalNumber(r.lastActivity)))
      const newest = records
        .map((record, i) => ({ record, at: instants[i] ?? 0 }))
        .sort((a, b) => b.at - a.at)[0]
      return newest ? this.decryptPqDrSession(newest.record) : undefined
    } catch (e) {
      logger.error('Failed to get PQ-DR session:', e)
      return undefined
    }
  }

  private async decryptPqDrSession(
    record: PqDrSessionRecord
  ): Promise<PqDrSessionRecord | undefined> {
    if (typeof record.state === 'string') {
      const decryptedStateStr = await decryptVaultText(record.state)
      if (decryptedStateStr) {
        return {
          ...record,
          lastActivity: (await openLocalNumber(record.lastActivity)) ?? 0,
          state: JSON.parse(decryptedStateStr)
        }
      }
    }
    return undefined
  }

  async hasPqDrSession(conversationId: string): Promise<boolean> {
    try {
      return (await listPqDrSessionRows(conversationId)).length > 0
    } catch (e) {
      logger.error('Failed to check PQ-DR session:', e)
      return false
    }
  }

  async deletePqDrSession(conversationId: string, peerDeviceId?: string): Promise<void> {
    try {
      if (peerDeviceId) {
        await deletePqDrSessionRow(`${conversationId}_${peerDeviceId}`)
      } else {
        await deletePqDrSessionRows(conversationId)
      }
    } catch (e) {
      logger.error('Failed to delete PQ-DR session:', e)
    }
  }

  async exportDatabase(): Promise<string> {
    try {
      const messages = await readAllSqliteMessages()
      return JSON.stringify({ messages })
    } catch (e) {
      logger.error('Export DB failed:', e)
      return '{}'
    }
  }

  async importDatabase(jsonString: string): Promise<void> {
    try {
      const data = JSON.parse(jsonString)
      if (data.messages && Array.isArray(data.messages)) {
        const normalized: DecryptedMessageRecord[] = []
        for (const row of data.messages as DecryptedMessageRecord[]) {
          normalized.push(await ensureOrderFields(row))
        }
        await writeMessageRows(normalized)
        logger.info(`[ShadowVault] Successfully imported ${normalized.length} messages.`)
      }
    } catch (e) {
      logger.error('Import DB failed:', e)
    }
  }

  async normalizeOrderIndex(): Promise<number> {
    const rows = await readAllSqliteMessages()
    const updates: DecryptedMessageRecord[] = []
    for (const row of rows) {
      if (hasIndexableOrder(row) && row.createdAtSealed) continue
      const normalized = await ensureOrderFields(row)
      if (
        (normalized.orderBucketMs ?? null) !== (row.orderBucketMs ?? null) ||
        (normalized.createdAtSealed ?? null) !== (row.createdAtSealed ?? null) ||
        (normalized.createdAt ?? null) !== (row.createdAt ?? null)
      ) {
        updates.push(normalized)
      }
    }
    await writeMessageRows(updates)
    return updates.length
  }

  async upsertMessages(messages: Message[]) {
    const run = messageUpsertChain.then(() => this.persistMessageRows(messages))
    messageUpsertChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async persistMessageRows(messages: Message[]) {
    const validMessages = messages.filter((m) => {
      if (
        (m as Record<string, unknown>).type === 'GROUP_KEY' ||
        (m as Record<string, unknown>).type === 'KEY_SYNC'
      )
        return false

      const hasContent =
        m.content &&
        m.content !== 'waiting_for_key' &&
        !m.content.startsWith('[') &&
        !m.content.startsWith('{')
      const isFile = !!(m.fileUrl || m.isBlindAttachment)
      const isTombstone = !!m.isDeletedLocal

      if (m.error) return false
      if (
        hasContent &&
        typeof m.content === 'string' &&
        m.content.includes('Failed to decrypt message')
      )
        return false

      return hasContent || isFile || isTombstone || m.isViewOnce === true || !!m.poll
    })

    if (validMessages.length === 0) return

    try {
      const ids = validMessages.map((m) => String(m.id))
      const existingRows = await readSqliteMessagesByIds(ids)
      const existingById = new Map(existingRows.map((row) => [String(row.id), row]))

      type VaultField =
        | 'content'
        | 'repliedTo'
        | 'senderName'
        | 'senderUsername'
        | 'senderAvatarUrl'
        | 'fileMeta'
      type TextField =
        | 'poll'
        | 'repliedToId'
        | 'receipt'
        | 'reactions'
        | 'senderId'
        | 'viewOnceState'
      type FlagField =
        | 'autoDelete'
        | 'isViewOnce'
        | 'isDeletedLocal'
        | 'isTimerNotice'
        | 'isGroupNotice'
        | 'isSilent'
      type NumberField = 'expiresAt' | 'expireTimer' | 'sentAt' | 'seq' | 'orderInstant'
      interface WritePlan {
        m: Message
        existing?: DecryptedMessageRecord
        createdAtRaw: string | Date | null | undefined
        orderInstant: number | null
        vaultIndex: Partial<Record<VaultField, number>>
        textIndex: Partial<Record<TextField, number>>
        flagIndex: Partial<Record<FlagField, number>>
        numberIndex: Partial<Record<NumberField, number>>
      }

      const plans: WritePlan[] = validMessages.map((m) => ({
        m,
        existing: existingById.get(String(m.id)),
        createdAtRaw: m.sentAt ? new Date(m.sentAt).toISOString() : m.createdAt,
        orderInstant: null,
        vaultIndex: {},
        textIndex: {},
        flagIndex: {},
        numberIndex: {}
      }))

      const expiryPlans: WritePlan[] = []
      const expiryRaws: (string | number | null)[] = []
      for (const plan of plans) {
        if (plan.m.autoDelete === true && plan.existing?.expiresAt != null) {
          expiryPlans.push(plan)
          expiryRaws.push(plan.existing.expiresAt)
        }
      }
      const currentExpiries = await openLocalNumbers(expiryRaws)
      const currentExpiryByPlan = new Map<WritePlan, number | null>()
      expiryPlans.forEach((plan, index) => {
        currentExpiryByPlan.set(plan, currentExpiries[index] ?? null)
      })

      const vaultPlain: string[] = []
      const textPlain: string[] = []
      const flagPlain: boolean[] = []
      const numberPlain: number[] = []
      const addVault = (plan: WritePlan, field: VaultField, value: string) => {
        plan.vaultIndex[field] = vaultPlain.length
        vaultPlain.push(value)
      }
      const addText = (plan: WritePlan, field: TextField, value: string) => {
        plan.textIndex[field] = textPlain.length
        textPlain.push(value)
      }
      const addFlag = (plan: WritePlan, field: FlagField, value: boolean) => {
        plan.flagIndex[field] = flagPlain.length
        flagPlain.push(value)
      }
      const addNumber = (plan: WritePlan, field: NumberField, value: number) => {
        plan.numberIndex[field] = numberPlain.length
        numberPlain.push(value)
      }

      for (const plan of plans) {
        const { m, existing } = plan
        if (m.content && !m.isDeletedLocal) addVault(plan, 'content', m.content)
        if (m.repliedTo) addVault(plan, 'repliedTo', JSON.stringify(m.repliedTo))
        if (m.receipt === 'DELIVERED' || m.receipt === 'READ') {
          addText(plan, 'receipt', JSON.stringify(m.receipt))
        }
        if (typeof m.autoDelete === 'boolean') addFlag(plan, 'autoDelete', m.autoDelete)
        if (Array.isArray(m.reactions)) {
          addText(plan, 'reactions', JSON.stringify(m.reactions))
        }
        if (m.poll) addText(plan, 'poll', JSON.stringify(m.poll))

        const mSender = m.sender as
          | { name?: string; username?: string; avatarUrl?: string }
          | undefined
        const hasValidName =
          mSender?.name && mSender.name !== 'Unknown' && mSender.name !== 'Encrypted User'
        if (hasValidName) {
          addVault(plan, 'senderName', String(mSender.name))
          if (mSender.username) addVault(plan, 'senderUsername', mSender.username)
          if (mSender.avatarUrl) addVault(plan, 'senderAvatarUrl', mSender.avatarUrl)
        } else if (!existing?.senderName && mSender?.avatarUrl) {
          addVault(plan, 'senderAvatarUrl', mSender.avatarUrl)
        }

        const isErasedViewOnce =
          m.isViewOnce === true &&
          (m.isViewed === true ||
            m.viewOnceState === 'opened' ||
            m.viewOnceState === 'expired' ||
            m.viewOnceState === 'invalid' ||
            m.isDeletedLocal === true)
        if (!isErasedViewOnce && (m.fileUrl || m.isBlindAttachment || m.fileKeyToken)) {
          addVault(
            plan,
            'fileMeta',
            JSON.stringify({
              fileUrl: m.fileUrl,
              fileKey: m.fileKey,
              fileKeyToken: m.fileKeyToken,
              fileName: m.fileName,
              fileType: m.fileType,
              fileSize: m.fileSize,
              duration: m.duration,
              isBlindAttachment: m.isBlindAttachment
            })
          )
        }

        const viewOnceState =
          m.isViewOnce === true &&
          (m.viewOnceState === 'opened' ||
            m.viewOnceState === 'expired' ||
            m.viewOnceState === 'invalid')
            ? m.viewOnceState
            : m.isViewOnce === true && m.isViewed === true
              ? 'opened'
              : undefined
        if (viewOnceState) addText(plan, 'viewOnceState', viewOnceState)

        if (typeof m.expireTimer === 'number' && Number.isFinite(m.expireTimer)) {
          addNumber(plan, 'expireTimer', m.expireTimer)
        }

        if (m.autoDelete === true) {
          const ms = m.expiresAt ? Date.parse(m.expiresAt) : Number.NaN
          if (Number.isFinite(ms)) {
            const current = currentExpiryByPlan.get(plan) ?? null
            if (current !== ms) addNumber(plan, 'expiresAt', ms)
          }
        }

        const legacy = plan.createdAtRaw
        let instant: number | null = null
        if (legacy !== null && legacy !== undefined && legacy !== '') {
          const ms = legacy instanceof Date ? legacy.getTime() : Date.parse(legacy)
          if (Number.isFinite(ms)) instant = ms
        }
        plan.orderInstant = instant
        if (instant !== null) addNumber(plan, 'orderInstant', instant)

        if (m.repliedToId) addText(plan, 'repliedToId', m.repliedToId)
        if (typeof m.senderId === 'string' && m.senderId.length > 0) {
          addText(plan, 'senderId', m.senderId)
        }
        if (typeof m.isViewOnce === 'boolean') addFlag(plan, 'isViewOnce', m.isViewOnce)
        if (typeof m.isDeletedLocal === 'boolean') addFlag(plan, 'isDeletedLocal', m.isDeletedLocal)
        if (typeof m.isTimerNotice === 'boolean') {
          addFlag(plan, 'isTimerNotice', m.isTimerNotice)
        }
        if (typeof m.isGroupNotice === 'boolean') {
          addFlag(plan, 'isGroupNotice', m.isGroupNotice)
        }
        if (typeof m.isSilent === 'boolean') addFlag(plan, 'isSilent', m.isSilent)
        if (m.sentAt) addNumber(plan, 'sentAt', m.sentAt)
        if (typeof m.seq === 'number' && m.seq > 0) addNumber(plan, 'seq', m.seq)
      }

      const [vaultSealed, textSealed, flagSealed, numberSealed] = await Promise.all([
        encryptVaultTexts(vaultPlain),
        sealLocalTexts(textPlain),
        sealLocalFlags(flagPlain),
        sealLocalNumbers(numberPlain)
      ])

      const records: DecryptedMessageRecord[] = plans.map((plan) => {
        const { m, existing } = plan
        const vault = (field: VaultField): string | undefined => {
          const index = plan.vaultIndex[field]
          return index === undefined ? undefined : vaultSealed[index]
        }
        const text = (field: TextField): string | null | undefined => {
          const index = plan.textIndex[field]
          return index === undefined ? undefined : textSealed[index]
        }
        const flag = (field: FlagField): string | null | undefined => {
          const index = plan.flagIndex[field]
          return index === undefined ? undefined : flagSealed[index]
        }
        const number = (field: NumberField): string | null | undefined => {
          const index = plan.numberIndex[field]
          return index === undefined ? undefined : numberSealed[index]
        }

        const encryptedContent =
          plan.vaultIndex.content !== undefined ? (vault('content') ?? null) : null
        const encryptedRepliedTo = m.repliedTo
          ? vault('repliedTo')
          : existing?.repliedTo || undefined
        const encryptedReceipt =
          plan.textIndex.receipt !== undefined
            ? (text('receipt') ?? undefined)
            : (existing?.receipt ?? undefined)
        const autoDeleteRaw: boolean | string | undefined =
          plan.flagIndex.autoDelete !== undefined
            ? (flag('autoDelete') ?? m.autoDelete)
            : existing?.autoDelete
        const encryptedReactions =
          plan.textIndex.reactions !== undefined
            ? (text('reactions') ?? undefined)
            : (existing?.reactions ?? undefined)
        const encryptedPoll =
          plan.textIndex.poll !== undefined
            ? (text('poll') ?? undefined)
            : (existing?.poll ?? undefined)

        const mSender = m.sender as
          | { name?: string; username?: string; avatarUrl?: string }
          | undefined
        const hasValidName =
          mSender?.name && mSender.name !== 'Unknown' && mSender.name !== 'Encrypted User'
        let encryptedSenderName: string | undefined = undefined
        let encryptedSenderUsername: string | undefined = undefined
        let encryptedSenderAvatarUrl: string | undefined = undefined
        if (hasValidName) {
          encryptedSenderName = vault('senderName') || undefined
          encryptedSenderUsername = vault('senderUsername')
          encryptedSenderAvatarUrl = vault('senderAvatarUrl')
        } else if (existing?.senderName) {
          encryptedSenderName = existing.senderName
          encryptedSenderUsername = existing.senderUsername
          encryptedSenderAvatarUrl = existing.senderAvatarUrl
        } else if (mSender?.avatarUrl) {
          encryptedSenderAvatarUrl = vault('senderAvatarUrl')
        }
        const encryptedFileMeta = vault('fileMeta')

        const expiresAtMsSealed = number('expiresAt')
        const expireTimerSealed = number('expireTimer')
        let expiresAtRaw: string | number | null = existing?.expiresAt ?? null
        if (m.autoDelete === true && plan.numberIndex.expiresAt !== undefined) {
          const ms = numberPlain[plan.numberIndex.expiresAt]!
          expiresAtRaw = expiresAtMsSealed ?? ms
        } else if (m.autoDelete !== true && !existing) {
          expiresAtRaw = null
        }

        const createdAtSealed = number('orderInstant')
        const erasedViewOnce =
          m.isViewOnce === true &&
          (m.isViewed === true ||
            m.viewOnceState === 'opened' ||
            m.viewOnceState === 'expired' ||
            m.viewOnceState === 'invalid' ||
            m.isDeletedLocal === true)
        const record: DecryptedMessageRecord = {
          id: m.id,
          conversationId: m.conversationId,
          content: encryptedContent,
          repliedToId: m.repliedToId
            ? (text('repliedToId') ?? m.repliedToId)
            : existing?.repliedToId,
          repliedTo: encryptedRepliedTo,
          reactions: encryptedReactions,
          poll: encryptedPoll,
          receipt: encryptedReceipt,
          autoDelete: autoDeleteRaw,
          createdAt: plan.createdAtRaw ?? existing?.createdAt ?? null,
          senderId: text('senderId') ?? m.senderId,
          senderName: encryptedSenderName,
          senderUsername: encryptedSenderUsername,
          senderAvatarUrl: encryptedSenderAvatarUrl,
          isViewOnce: flag('isViewOnce') ?? m.isViewOnce,
          viewOnceState: text('viewOnceState') ?? existing?.viewOnceState,
          isDeletedLocal: flag('isDeletedLocal') ?? m.isDeletedLocal,
          isTimerNotice: flag('isTimerNotice') ?? m.isTimerNotice,
          isGroupNotice: flag('isGroupNotice') ?? m.isGroupNotice,
          isSilent: flag('isSilent') ?? m.isSilent,
          fileMeta: erasedViewOnce ? undefined : encryptedFileMeta || existing?.fileMeta,
          expiresAt: expiresAtRaw,
          expireTimer:
            plan.numberIndex.expireTimer !== undefined
              ? (expireTimerSealed ?? undefined)
              : existing?.expireTimer,
          sentAt: m.sentAt ? (number('sentAt') ?? m.sentAt) : existing?.sentAt,
          seq:
            typeof m.seq === 'number' && m.seq > 0 ? (number('seq') ?? undefined) : existing?.seq,
          orderBucketMs: plan.orderInstant !== null ? orderBucketOf(plan.orderInstant) : null
        }
        if (createdAtSealed) {
          record.createdAtSealed = createdAtSealed
          record.createdAt = null
        }
        return record
      })
      await writeMessageRows(records)
    } catch (err) {
      logger.error('Iron Vault Encryption Error:', err)
      throw err
    }
  }

  async savePendingVaultBatch(conversationId: string, messages: Message[]): Promise<string> {
    const id = `${conversationId}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`
    const payload = await encryptVaultText(JSON.stringify(messages))
    await putAppRow('vaultRetryBatches', id, { id, conversationId, payload })
    return id
  }

  async listPendingVaultBatches(): Promise<
    Array<{ id: string; conversationId: string; messages: Message[] }>
  > {
    const rows = await listAppRows<{ id: string; conversationId: string; payload: string }>(
      'vaultRetryBatches'
    )
    const batches: Array<{ id: string; conversationId: string; messages: Message[] }> = []
    for (const row of rows) {
      const plain = await decryptVaultText(row.payload)
      if (!plain) continue
      try {
        const messages = JSON.parse(plain) as Message[]
        if (Array.isArray(messages)) {
          batches.push({ id: row.id, conversationId: row.conversationId, messages })
        }
      } catch (err) {
        logger.error('Failed to parse pending vault batch:', err)
      }
    }
    return batches
  }

  async deletePendingVaultBatch(id: string): Promise<void> {
    await deleteAppRow('vaultRetryBatches', id)
  }

  async deletePendingVaultBatchesForConversation(conversationId: string): Promise<void> {
    const rows = await listAppRows<{ id: string; conversationId: string }>('vaultRetryBatches')
    for (const row of rows) {
      if (row.conversationId === conversationId) await deleteAppRow('vaultRetryBatches', row.id)
    }
  }

  async getMessagesByConversation(
    conversationId: string,
    limit: number = 50,
    beforeDate?: string
  ): Promise<Message[]> {
    try {
      scheduleExpirySweep()
      const rows = await readSqliteMessages(conversationId, limit, beforeDate)
      return this.parseRecordsToMessages(rows)
    } catch (e: unknown) {
      logger.error('Vault Query Error:', e)
      return []
    }
  }

  async getLatestPreviewMessage(
    conversationId: string,
    scanLimit: number = 30
  ): Promise<Message | null> {
    try {
      scheduleExpirySweep()
      const rows = await readSqliteMessages(conversationId, scanLimit)
      const { isPreviewableMessage } = await import('@utils/messagePreview')
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const [message] = await this.decodeMessageRecords([rows[index]!])
        if (message && isPreviewableMessage(message)) return message
      }
      return null
    } catch (e) {
      logger.error('Vault Preview Error:', e)
      return null
    }
  }

  private async parseRecordsToMessages(records: DecryptedMessageRecord[]): Promise<Message[]> {
    return await this.decodeMessageRecords(records)
  }

  async decodeMessageRecord(r: DecryptedMessageRecord): Promise<Message> {
    const [message] = await this.decodeMessageRecords([r])
    return message!
  }

  private async decodeMessageRecords(records: DecryptedMessageRecord[]): Promise<Message[]> {
    if (records.length === 0) return []
    const flagRaws: unknown[] = []
    const textRaws: unknown[] = []
    const numberRaws: (string | number | null | undefined)[] = []
    for (const r of records) {
      flagRaws.push(
        r.isDeletedLocal,
        r.isViewOnce,
        r.autoDelete,
        r.isTimerNotice,
        r.isGroupNotice,
        r.isSilent
      )
      textRaws.push(
        r.senderId,
        r.repliedToId ?? null,
        r.reactions ?? null,
        r.poll ?? null,
        r.receipt ?? null,
        r.viewOnceState ?? null
      )
      numberRaws.push(
        r.expiresAt ?? null,
        r.expireTimer ?? null,
        r.sentAt ?? null,
        r.seq ?? null,
        r.createdAtSealed ?? null
      )
    }
    const [flags, texts, numbers] = await Promise.all([
      openLocalFlags(flagRaws),
      openLocalTexts(textRaws),
      openLocalNumbers(numberRaws)
    ])

    const vaultRaws: (string | null | undefined)[] = []
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i]!
      const isDeleted = flags[i * 6] === true
      vaultRaws.push(
        isDeleted ? null : r.content,
        r.repliedTo ?? null,
        r.senderName ?? null,
        r.senderUsername ?? null,
        r.senderAvatarUrl ?? null,
        r.fileMeta ?? null
      )
    }
    const vault = await decryptVaultTexts(vaultRaws)

    const messages: Message[] = []
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i]!
      const isDeletedLocal = flags[i * 6] === true
      const isViewOnce = flags[i * 6 + 1] === true
      const autoDelete = flags[i * 6 + 2] === true
      const isTimerNotice = flags[i * 6 + 3] === true
      const isGroupNotice = flags[i * 6 + 4] === true
      const isSilent = flags[i * 6 + 5] === true
      const senderIdText = texts[i * 6] ?? ''
      const repliedToIdText = texts[i * 6 + 1] ?? null
      const rawReactions = texts[i * 6 + 2]
      const rawPoll = texts[i * 6 + 3]
      const rawReceipt = texts[i * 6 + 4]
      const rawViewOnceState = texts[i * 6 + 5]
      const viewOnceState =
        rawViewOnceState === 'opened' ||
        rawViewOnceState === 'expired' ||
        rawViewOnceState === 'invalid'
          ? rawViewOnceState
          : undefined
      const expiresAtMs = numbers[i * 5] ?? null
      const expireTimer = numbers[i * 5 + 1] ?? undefined
      const sentAt = numbers[i * 5 + 2] ?? undefined
      const seq = numbers[i * 5 + 3] ?? undefined
      const sealedInstant = numbers[i * 5 + 4] ?? null

      let instant: number | null = sealedInstant
      if (instant === null) {
        const legacy = r.createdAt
        if (legacy !== null && legacy !== undefined && legacy !== '') {
          const ms = legacy instanceof Date ? legacy.getTime() : Date.parse(legacy)
          if (Number.isFinite(ms)) instant = ms
        }
      }
      if (instant === null) {
        const bucket = r.orderBucketMs
        if (typeof bucket === 'number' && Number.isFinite(bucket)) instant = bucket
      }

      const plainText = vault[i * 6] ?? null
      let decryptedRepliedTo: Message | undefined = undefined
      const rawRepliedTo = vault[i * 6 + 1]
      if (rawRepliedTo) {
        try {
          decryptedRepliedTo = JSON.parse(rawRepliedTo)
        } catch {}
      }
      const decryptedSenderName = vault[i * 6 + 2] || undefined
      const decryptedSenderUsername = vault[i * 6 + 3] || undefined
      const decryptedSenderAvatarUrl = vault[i * 6 + 4] || undefined
      const rawMeta = vault[i * 6 + 5]
      let decryptedFileMeta: Partial<Message> | undefined = undefined
      if (rawMeta) {
        try {
          decryptedFileMeta = JSON.parse(rawMeta)
        } catch {}
      }

      let decryptedReactions: Message['reactions']
      if (rawReactions) {
        try {
          const parsed = JSON.parse(rawReactions)
          if (Array.isArray(parsed)) {
            type StoredReaction = NonNullable<Message['reactions']>[number]
            decryptedReactions = parsed
              .filter(
                (e): e is StoredReaction =>
                  !!e &&
                  typeof e === 'object' &&
                  typeof (e as { emoji?: unknown }).emoji === 'string'
              )
              .map((e) => ({ ...e, userId: asUserId(String(e.userId)) }))
          }
        } catch {}
      }

      let decryptedPoll: Message['poll']
      if (rawPoll) {
        try {
          const parsed: unknown = JSON.parse(rawPoll)
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof (parsed as { question?: unknown }).question === 'string' &&
            Array.isArray((parsed as { options?: unknown }).options) &&
            Array.isArray((parsed as { votes?: unknown }).votes)
          ) {
            decryptedPoll = parsed as Message['poll']
          }
        } catch {}
      }

      let decryptedReceipt: Message['receipt']
      if (rawReceipt) {
        try {
          const parsed: unknown = JSON.parse(rawReceipt)
          if (parsed === 'DELIVERED' || parsed === 'READ') decryptedReceipt = parsed
        } catch {}
      }

      messages.push({
        id: asMessageId(r.id),
        conversationId: asConversationId(r.conversationId),
        content: plainText,
        repliedToId: repliedToIdText ? asMessageId(repliedToIdText) : undefined,
        repliedTo: decryptedRepliedTo,
        reactions: decryptedReactions,
        poll: decryptedPoll,
        receipt: decryptedReceipt,
        autoDelete,
        isTimerNotice,
        isGroupNotice: isGroupNotice || undefined,
        isSilent: isSilent || undefined,
        createdAt: new Date(instant ?? 0).toISOString(),
        senderId: asUserId(senderIdText),
        sender: {
          id: asUserId(senderIdText),
          name: decryptedSenderName || 'Unknown',
          username: decryptedSenderUsername,
          avatarUrl: decryptedSenderAvatarUrl
        },
        status: (() => {
          const raw = r.status?.toUpperCase()
          if (raw === 'SENDING' || raw === 'SENT' || raw === 'FAILED') {
            return raw as 'SENDING' | 'SENT' | 'FAILED'
          }
          return 'SENT'
        })(),
        isViewOnce,
        isViewed: viewOnceState === 'opened',
        viewOnceState,
        isDeletedLocal,
        expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : undefined,
        expireTimer,
        sentAt,
        seq,
        fileUrl: decryptedFileMeta?.fileUrl,
        fileKey: decryptedFileMeta?.fileKey,
        fileKeyToken: decryptedFileMeta?.fileKeyToken,
        fileName: decryptedFileMeta?.fileName,
        fileType: decryptedFileMeta?.fileType,
        fileSize: decryptedFileMeta?.fileSize,
        duration: decryptedFileMeta?.duration,
        isBlindAttachment: decryptedFileMeta?.isBlindAttachment
      })
    }
    return messages
  }

  async getMessagesForExport(): Promise<Message[]> {
    try {
      const rows = await readAllSqliteMessages()
      const expired = await isExpiredMessageRows(rows, Date.now())
      const messages: Message[] = []
      for (const [rowIndex, row] of rows.entries()) {
        if (expired[rowIndex]) continue
        try {
          const msg = await this.decodeMessageRecord(row)
          if (msg.error) continue
          if (msg.content === 'waiting_for_key') continue
          if (msg.isViewOnce) continue
          messages.push({ ...msg, receipt: undefined })
        } catch (e) {
          logger.warn('[ShadowVault] Message row skipped during history export:', e)
        }
      }
      return messages
    } catch (e) {
      logger.error('Failed to read messages for history export', e)
      return []
    }
  }

  async getMessage(id: string): Promise<Message | null> {
    try {
      const sqlite = await readSqliteMessage(id)
      if (!sqlite.available) return null
      return sqlite.row ? await this.decodeMessageRecord(sqlite.row) : null
    } catch (_e) {
      return null
    }
  }

  async deleteMessage(id: string) {
    try {
      await deleteMessageRow(id)
    } catch (e) {
      logger.error('Failed to delete message from vault', e)
    }
  }

  async deleteConversation(id: string) {
    try {
      await this.deleteConversationMessages(id)
      await deleteRatchetSession(id)
      await deleteGroupStates(id)
      await deleteAppRow('conversations', id)
    } catch (e) {
      logger.error('Failed to delete conversation data from vault', e)
    }
  }

  async forgetConversation(id: string) {
    try {
      await deleteAppRow('conversations', id)
    } catch (e) {
      logger.error('Failed to forget conversation record', e)
    }
  }

  async deleteConversationMessages(conversationId: string) {
    try {
      await deleteConversationMessageRows(conversationId)
      await this.deletePendingVaultBatchesForConversation(conversationId)
    } catch (e) {
      logger.error('Failed to delete conversation messages from vault', e)
    }
  }

  async saveConversation(conv: Conversation) {
    try {
      const encryptedParticipants = await encryptVaultText(JSON.stringify(conv.participants || []))
      let encryptedDecryptedMetadata: string | null = null
      if (conv.decryptedMetadata) {
        encryptedDecryptedMetadata = await encryptVaultText(JSON.stringify(conv.decryptedMetadata))
      }
      await putAppRow('conversations', conv.id, {
        id: conv.id,
        isGroup: (await sealLocalFlag(conv.isGroup)) ?? conv.isGroup,
        encryptedMetadata: conv.encryptedMetadata || null,
        decryptedMetadata: encryptedDecryptedMetadata,
        participants: encryptedParticipants,
        expireTimer:
          typeof conv.expireTimer === 'number' && conv.expireTimer > 0
            ? await sealLocalNumber(conv.expireTimer)
            : null
      })
    } catch (e) {
      logger.error('Failed to save conversation to vault', e)
    }
  }

  async getAllConversations(): Promise<Conversation[]> {
    try {
      const records = await listAppRows<ConversationRecord>('conversations')
      const conversations = await Promise.all(
        records.map(async (r) => {
          const decryptedParticipantsStr = await decryptVaultText(r.participants)
          const participants = decryptedParticipantsStr ? JSON.parse(decryptedParticipantsStr) : []
          let decryptedMetadata: Record<string, unknown> | undefined = undefined
          if (r.decryptedMetadata) {
            const decryptedMetaStr = await decryptVaultText(r.decryptedMetadata)
            if (decryptedMetaStr) {
              try {
                decryptedMetadata = JSON.parse(decryptedMetaStr)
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
            expireTimer: (await openLocalNumber(r.expireTimer)) ?? null,
            lastMessage: null
          } as Conversation
        })
      )
      return conversations
    } catch (e) {
      logger.error('Failed to get all conversations from vault', e)
      return []
    }
  }
}

export const shadowVault = new NyxShadowVaultProxy()

export type SaveStoryKeyResult = 'saved' | 'key_mismatch' | 'owner_mismatch'

export async function saveStoryKey(
  storyId: string,
  base64Key: string,
  senderId?: string
): Promise<SaveStoryKeyResult> {
  const { encryptValueAtRest, decryptValueAtRest } = await import('./keychainDb')
  const existing = await getAppRow<{
    storyId: StoryId
    key: string
    senderId?: string
  }>('storyKeys', storyId)
  if (existing) {
    if (senderId && existing.senderId && existing.senderId !== senderId) return 'owner_mismatch'
    const existingKey = await decryptValueAtRest(existing.key)
    if (existingKey !== base64Key) return 'key_mismatch'
    if (senderId && !existing.senderId) {
      await putAppRow('storyKeys', storyId, { ...existing, senderId })
    }
    return 'saved'
  }
  await putAppRow('storyKeys', storyId, {
    storyId: storyId as StoryId,
    key: await encryptValueAtRest(base64Key),
    ...(senderId ? { senderId } : {})
  })
  return 'saved'
}

export async function getStoryKey(storyId: string): Promise<string | null> {
  const { decryptValueAtRest } = await import('./keychainDb')
  const record = await getAppRow<{ storyId: StoryId; key: string }>('storyKeys', storyId)
  if (!record) return null
  return decryptValueAtRest(record.key)
}

export async function deleteStoryKey(storyId: string): Promise<void> {
  await deleteAppRow('storyKeys', storyId)
}
