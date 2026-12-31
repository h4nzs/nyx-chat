// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { SystemMessagePayload } from '@nyx/shared'
import { isSafeAttachmentUrl, isSafeMetadataSize } from '../lib/fileMetadata'

export interface ReactionPayload {
  type: 'reaction'
  targetMessageId: string
  emoji: string
}

export function isReactionPayload(data: unknown): data is ReactionPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return (
    d.type === 'reaction' && typeof d.targetMessageId === 'string' && typeof d.emoji === 'string'
  )
}

export interface EditPayload {
  type: 'edit'
  targetMessageId: string
  text: string
}

export function isEditPayload(data: unknown): data is EditPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return d.type === 'edit' && typeof d.targetMessageId === 'string' && typeof d.text === 'string'
}

export type SilentType =
  | 'CALL_INIT'
  | 'GHOST_SYNC'
  | 'STORY_KEY'
  | 'STORY_DELETE'
  | 'STORY_VIEW'
  | 'STORY_REACTION'
  | 'UNSEND'
  | 'reaction_remove'
  | 'SYSTEM_KEY_REQUEST'
  | 'GROUP_KEY'
  | 'COVER'
  | 'PROFILE_SYNC'
  | 'TIMER'
  | 'poll_vote'
  | 'poll_terminate'
  | 'pin_message'
  | 'unpin_message'
  | 'group_system'

export interface StoryEnvelope {
  id: string
  senderId: string
  encryptedPayload: string
  createdAt: string
  expiresAt: string
  allowsReplies?: boolean
  shareViewReceipts?: boolean
}

export interface SilentPayload {
  type: SilentType
  key?: string
  storyId?: string
  story?: StoryEnvelope
  targetMessageId?: string
  emoji?: string
  optionIndexes?: number[]
  voteCount?: number
  expireTimer?: number | null
  url?: string
  profileKey?: string
  groupKey?: {
    key: string
    senderId?: string
    senderDeviceKey?: string
    targetDeviceId?: string
    targetDeviceKey?: string
  }
}

const SILENT_TYPES: ReadonlySet<string> = new Set<SilentType>([
  'CALL_INIT',
  'GHOST_SYNC',
  'STORY_KEY',
  'STORY_DELETE',
  'STORY_VIEW',
  'STORY_REACTION',
  'UNSEND',
  'reaction_remove',
  'SYSTEM_KEY_REQUEST',
  'GROUP_KEY',
  'COVER',
  'PROFILE_SYNC',
  'TIMER',
  'poll_vote',
  'poll_terminate',
  'pin_message',
  'unpin_message',
  'group_system'
])

export function isSilentPayload(data: unknown): data is SilentPayload {
  if (!isPlainObject(data)) return false
  const d = data
  if (typeof d.type !== 'string' || !SILENT_TYPES.has(d.type)) return false
  return true
}

export interface FileMetadata {
  type: 'file'
  url?: string
  key?: string
  keyToken?: string
  name?: string
  size?: number
  mimeType?: string
  isBlindAttachment?: boolean
}

export function isFileMetadata(data: unknown): data is FileMetadata {
  if (!isPlainObject(data)) return false
  const d = data
  if (d.type !== 'file') return false
  if (d.url !== undefined && (typeof d.url !== 'string' || !isSafeAttachmentUrl(d.url)))
    return false
  if (d.key !== undefined && (typeof d.key !== 'string' || d.key.length > 512)) return false
  if (d.keyToken !== undefined && (typeof d.keyToken !== 'string' || d.keyToken.length > 1024))
    return false
  if (d.name !== undefined && (typeof d.name !== 'string' || d.name.length > 512)) return false
  if (d.size !== undefined && !isSafeMetadataSize(d.size)) return false
  if (d.mimeType !== undefined && (typeof d.mimeType !== 'string' || d.mimeType.length > 512))
    return false
  if (d.isBlindAttachment !== undefined && typeof d.isBlindAttachment !== 'boolean') return false
  return true
}

export interface StoryReplyPayload {
  type: 'story_reply'
  text?: string
  storyId?: string
  storyAuthorId?: string
  isReply?: boolean
  storyText?: string
  hasMedia?: boolean
}

export function isStoryReplyPayload(data: unknown): data is StoryReplyPayload {
  if (!isPlainObject(data)) return false
  const d = data
  if (d.type !== 'story_reply') return false
  if (d.text !== undefined && (typeof d.text !== 'string' || d.text.length > 4000)) return false
  if (d.storyId !== undefined && (typeof d.storyId !== 'string' || d.storyId.length > 128))
    return false
  if (d.storyAuthorId !== undefined && typeof d.storyAuthorId !== 'string') return false
  if (d.isReply !== undefined && typeof d.isReply !== 'boolean') return false
  if (d.storyText !== undefined && typeof d.storyText !== 'string') return false
  if (d.hasMedia !== undefined && typeof d.hasMedia !== 'boolean') return false
  return true
}

export interface X3dhHeader {
  ciphertext?: string
  x3dh?: {
    initiatorSigningKey: string
    initiatorCiphertexts: string
    otpkId?: number
    handshakeVersion?: number
    initiatorSigningKeyV2?: string
  }
}

export function isX3dhHeader(data: unknown): data is X3dhHeader {
  if (!isPlainObject(data)) return false
  const d = data
  if (d.x3dh !== undefined) {
    if (!d.x3dh || typeof d.x3dh !== 'object') return false
    const x = d.x3dh as Record<string, unknown>
    if (typeof x.initiatorSigningKey !== 'string') return false
    if (typeof x.initiatorCiphertexts !== 'string') return false
    if (x.otpkId !== undefined && typeof x.otpkId !== 'number') return false
    if (x.handshakeVersion !== undefined && typeof x.handshakeVersion !== 'number') return false
    if (x.initiatorSigningKeyV2 !== undefined && typeof x.initiatorSigningKeyV2 !== 'string')
      return false
  }
  return true
}

export function isSystemMessagePayload(data: unknown): data is SystemMessagePayload {
  if (!isPlainObject(data)) return false
  const d = data
  return typeof d.type === 'string'
}

export function hasParticipantsArray(data: unknown): data is { participants: string[] } {
  if (!isPlainObject(data)) return false
  const d = data
  return Array.isArray(d.participants) && d.participants.every((p) => typeof p === 'string')
}

export interface CiphertextWrapper {
  ciphertext?: string
}

export function isCiphertextWrapper(data: unknown): data is CiphertextWrapper {
  if (!isPlainObject(data)) return false
  const d = data
  return d.ciphertext === undefined || typeof d.ciphertext === 'string'
}

export interface DecryptedGroupMetadata {
  title?: string
  description?: string
  avatarUrl?: string
  avatarKey?: string
  avatarType?: string
  participants?: string[]
  authSecret?: string
}

export function isDecryptedGroupMetadata(data: unknown): data is DecryptedGroupMetadata {
  if (!isPlainObject(data)) return false
  const d = data
  if (d.title !== undefined && typeof d.title !== 'string') return false
  if (d.description !== undefined && typeof d.description !== 'string') return false
  if (d.avatarUrl !== undefined && typeof d.avatarUrl !== 'string') return false
  if (d.avatarKey !== undefined && typeof d.avatarKey !== 'string') return false
  if (d.avatarType !== undefined && typeof d.avatarType !== 'string') return false
  if (d.authSecret !== undefined && typeof d.authSecret !== 'string') return false
  if (d.participants !== undefined) {
    if (!Array.isArray(d.participants)) return false
    if (!d.participants.every((p) => typeof p === 'string')) return false
  }
  return true
}

export interface StoryKeyPayload {
  type: 'STORY_KEY'
  storyId?: string
  key?: string
  story?: StoryEnvelope
}

export function isStoryKeyPayload(data: unknown): data is StoryKeyPayload {
  if (!isPlainObject(data)) return false
  const d = data
  if (d.type !== 'STORY_KEY') return false
  if (d.storyId !== undefined && typeof d.storyId !== 'string') return false
  if (d.key !== undefined && typeof d.key !== 'string') return false
  if (d.story !== undefined) {
    if (!isPlainObject(d.story)) return false
    const story = d.story
    if (typeof story.id !== 'string' || typeof story.senderId !== 'string') return false
    if (typeof story.encryptedPayload !== 'string') return false
    if (typeof story.createdAt !== 'string' || typeof story.expiresAt !== 'string') return false
    if (story.allowsReplies !== undefined && typeof story.allowsReplies !== 'boolean') return false
    if (story.shareViewReceipts !== undefined && typeof story.shareViewReceipts !== 'boolean')
      return false
  }
  return true
}

export interface GhostSyncPayload {
  type: 'GHOST_SYNC'
}

export function isGhostSyncPayload(data: unknown): data is GhostSyncPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return d.type === 'GHOST_SYNC'
}

export interface ProfileSyncPayload {
  type: 'PROFILE_SYNC'
  profileKey?: string
}

export function isProfileSyncPayload(data: unknown): data is ProfileSyncPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return d.type === 'PROFILE_SYNC'
}

export interface ProtocolResetPayload {
  type: 'PROTOCOL_RESET'
  conversationId?: string
  senderId?: string
}

export function isProtocolResetPayload(data: unknown): data is ProtocolResetPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return d.type === 'PROTOCOL_RESET'
}

export function isPlainObject(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === 'object' && !Array.isArray(data)
}

export interface LinkPreviewPayload {
  url?: string
  title?: string
  description?: string
  image?: string
}

export function isLinkPreviewPayload(data: unknown): data is LinkPreviewPayload {
  if (!isPlainObject(data)) return false
  const d = data
  return typeof d.url === 'string' || typeof d.title === 'string'
}
