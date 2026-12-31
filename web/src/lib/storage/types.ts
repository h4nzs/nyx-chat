// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { ConversationId, MessageId, UserId } from '@nyx/shared'
import type { GroupRatchetState } from '../../types/crypto-common'
import type { BurnerDoubleRatchetState } from '../../workers/crypto.worker'

export interface KvItem {
  key: string
  value: unknown
}

export interface KvStore {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(item: KvItem): Promise<void>
  delete(key: string): Promise<void>
  deleteByPrefix(prefix: string): Promise<void>
  clear(): Promise<void>
  keys(): Promise<string[]>
}

export interface KeyStore {
  get(key: string): Promise<Uint8Array | undefined>
  put(key: string, value: Uint8Array): Promise<void>
  delete(key: string): Promise<void>
  keys(prefix?: string): Promise<string[]>
  clear(): Promise<void>
}

export interface MessageRow {
  id: string
  conversationId: string
  orderBucketMs?: number | null
  [key: string]: unknown
}

export interface MessageSearchEntry {
  messageId: string
  conversationId: string
  fingerprint: string
  content: string
}

export interface MessageSearchStore {
  listFingerprints(
    conversationId: string
  ): Promise<Array<{ messageId: string; fingerprint: string }>>
  put(entry: MessageSearchEntry): Promise<void>
  delete(messageId: string): Promise<void>
  query(conversationId: string, query: string, limit: number): Promise<string[]>
}

export interface MessageStore {
  get(id: string): Promise<MessageRow | undefined>
  put(row: MessageRow): Promise<void>
  bulkPut(rows: MessageRow[]): Promise<void>
  delete(id: string): Promise<void>
  clear(): Promise<void>
  listByConversation(
    conversationId: string,
    options?: { limit?: number; beforeOrderBucketMs?: number }
  ): Promise<MessageRow[]>
  listAll(): Promise<MessageRow[]>
  getMany(ids: string[]): Promise<MessageRow[]>
  deleteByConversation(conversationId: string): Promise<void>
}

export function normalizeMessageRow(row: MessageRow): MessageRow {
  const bucket =
    typeof row.orderBucketMs === 'number' && Number.isFinite(row.orderBucketMs)
      ? row.orderBucketMs
      : null
  return { ...row, orderBucketMs: bucket }
}

export type SqlValue = string | number | null | Uint8Array

export interface SqlStatement {
  sql: string
  params?: SqlValue[]
}

export interface SqlDriver {
  exec(sql: string): Promise<void>
  all<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>
  run(sql: string, params?: SqlValue[]): Promise<void>
  batch(statements: SqlStatement[]): Promise<void>
  close?(): Promise<void>
}

export interface DecryptedMessageRecord {
  id: MessageId
  conversationId: ConversationId
  content: string | null
  repliedToId?: string | null
  repliedTo?: string
  reactions?: string | null
  poll?: string | null
  receipt?: string | null
  autoDelete?: boolean | string
  createdAt: string | Date | null
  createdAtSealed?: string | null
  orderBucketMs?: number | null
  status?: 'sending' | 'sent' | 'delivered' | 'read' | 'failed'
  senderId: string
  senderName?: string
  senderUsername?: string
  senderAvatarUrl?: string
  isViewOnce?: boolean | string
  viewOnceState?: string
  isDeletedLocal?: boolean | string
  isTimerNotice?: boolean | string
  isGroupNotice?: boolean | string
  isSilent?: boolean | string
  fileMeta?: string
  expiresAt?: string | number | null
  expireTimer?: number | string
  sentAt?: number | string
  seq?: number | string
}

export interface PqDrSessionRecord {
  id: string
  conversationId: string
  state: BurnerDoubleRatchetState
  peerDeviceId: string | null
  version: number
  negotiationStatus: 'INITIATED' | 'ESTABLISHED' | 'FAILED'
  lastActivity: number | string
}

export interface ConversationRecord {
  id: ConversationId
  isGroup: boolean | string
  encryptedMetadata: string | null
  decryptedMetadata: string | null
  participants: string
  isPinned?: boolean
  isArchived?: boolean
  expireTimer?: number | string | null
}

export interface ProfileCacheRecord {
  id: UserId
  name: string
  avatarUrl: string | null
  avatarKey?: string | null
  avatarType?: string | null
  description: string | null
  encryptedHash: string
  updatedAt: number | string
}

export interface ContactRow {
  userId: UserId
  data: string
  updatedAt: number | string
}

export interface KtMonitoringRecord {
  searchKeyHex: string
  searchKey: string | null
  treeHead: string | null
  monitoringData: string | null
  distinguishedTreeHead: string | null
  keyVersion: string | null
  treeSize: string | null
  updatedAt: string
}

export interface KtConfigRow {
  id: string
  blob: string
}

export interface GroupSenderRow {
  conversationId: ConversationId
  state: GroupRatchetState
}

export interface GroupReceiverRow {
  id: string
  state: GroupRatchetState
}

export interface PreKeyRow {
  keyId: number
  pqPublicKey?: string
  encryptedPrivateKey: Uint8Array
}

export interface IdentityRow {
  userId: UserId
  key: string
}

export interface PendingHeaderRow {
  conversationId: ConversationId
  header: Record<string, unknown>
}
