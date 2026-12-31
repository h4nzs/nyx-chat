// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  asMessageId,
  asUserId,
  getParticipantUserId,
  isGroupRole,
  type GroupRole,
  type Message
} from '@nyx/shared'
import i18n from '../i18n'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import { useProfileStore } from '@store/profile'
import { getGroupMembers, resolvePseudonymToUserId } from './groupPseudonyms'
import {
  canSenderAddMembers,
  canSenderEditGroupInfo,
  getGroupRole,
  isGroupAdminSender
} from './groupPermissions'

export type GroupSystemEventInput =
  | { kind: 'title_changed'; title: string }
  | { kind: 'description_changed' }
  | { kind: 'avatar_changed' }
  | { kind: 'member_added'; userIds: string[] }
  | { kind: 'member_removed'; userId: string }
  | { kind: 'member_left'; successorId?: string }
  | { kind: 'role_changed'; userId: string; role: GroupRole }
  | { kind: 'permissions_changed' }

export type GroupSystemEvent = GroupSystemEventInput & { id: string; at: number }

function parseEventBase(
  value: unknown
): { id: string; at: number; kind: string; raw: Record<string, unknown> } | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(raw.id)) return null
  if (typeof raw.at !== 'number' || !Number.isFinite(raw.at) || raw.at <= 0 || raw.at > 8.64e15) {
    return null
  }
  if (typeof raw.kind !== 'string') return null
  return { id: raw.id, at: raw.at, kind: raw.kind, raw }
}

export function parseGroupSystemEvent(value: unknown): GroupSystemEvent | null {
  const base = parseEventBase(value)
  if (!base) return null
  const { id, at, kind, raw } = base
  switch (kind) {
    case 'title_changed': {
      if (typeof raw.title !== 'string' || raw.title.length > 256) return null
      return { id, at, kind, title: raw.title }
    }
    case 'description_changed':
      return { id, at, kind }
    case 'avatar_changed':
      return { id, at, kind }
    case 'member_added': {
      if (!Array.isArray(raw.userIds) || raw.userIds.length === 0 || raw.userIds.length > 50) {
        return null
      }
      const userIds = raw.userIds.filter(
        (uid): uid is string => typeof uid === 'string' && uid.length > 0 && uid.length <= 64
      )
      if (userIds.length !== raw.userIds.length) return null
      return { id, at, kind, userIds }
    }
    case 'member_removed': {
      if (typeof raw.userId !== 'string' || raw.userId.length === 0 || raw.userId.length > 64) {
        return null
      }
      return { id, at, kind, userId: raw.userId }
    }
    case 'member_left': {
      if (
        raw.successorId !== undefined &&
        (typeof raw.successorId !== 'string' ||
          raw.successorId.length === 0 ||
          raw.successorId.length > 64)
      ) {
        return null
      }
      return {
        id,
        at,
        kind,
        successorId: typeof raw.successorId === 'string' ? raw.successorId : undefined
      }
    }
    case 'role_changed': {
      if (typeof raw.userId !== 'string' || raw.userId.length === 0 || raw.userId.length > 64) {
        return null
      }
      if (!isGroupRole(raw.role)) return null
      return { id, at, kind, userId: raw.userId, role: raw.role }
    }
    case 'permissions_changed':
      return { id, at, kind }
    default:
      return null
  }
}

export function parseGroupSystemPayload(
  content: string | null | undefined
): GroupSystemEvent | null {
  if (!content) return null
  const trimmed = content.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown; event?: unknown }
    if (parsed?.type !== 'group_system') return null
    return parseGroupSystemEvent(parsed.event)
  } catch {
    return null
  }
}

function resolveDisplayName(conversationId: string, userId: string, fallback?: string): string {
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  const participant = conv?.participants?.find(
    (p) => String(getParticipantUserId(p)) === userId || String(p.id) === userId
  )
  const participantName = participant?.name
  if (participantName && participantName !== 'Unknown' && participantName !== 'Encrypted User') {
    return participantName
  }
  const cachedProfile = useProfileStore.getState().profiles[userId]?.name
  if (cachedProfile && cachedProfile !== 'Unknown' && cachedProfile !== 'Encrypted User') {
    return cachedProfile
  }
  if (fallback && fallback !== 'Unknown' && fallback !== 'Encrypted User') return fallback
  return i18n.t('chat:group_system.someone', 'Someone')
}

export function groupSystemNoticeText(
  event: GroupSystemEvent,
  actorId: string,
  conversationId: string,
  actorFallbackName?: string
): string {
  const meId = useAuthStore.getState().user?.id
  const actor =
    meId && actorId === String(meId)
      ? i18n.t('chat:group_system.you', 'You')
      : resolveDisplayName(conversationId, actorId, actorFallbackName)

  switch (event.kind) {
    case 'title_changed':
      return i18n.t('chat:group_system.title_changed', {
        actor,
        title: event.title,
        defaultValue: '{{actor}} changed the group name to {{title}}.'
      })
    case 'description_changed':
      return i18n.t('chat:group_system.description_changed', {
        actor,
        defaultValue: '{{actor}} changed the group description.'
      })
    case 'avatar_changed':
      return i18n.t('chat:group_system.avatar_changed', {
        actor,
        defaultValue: '{{actor}} changed the group photo.'
      })
    case 'member_added': {
      const names = event.userIds.map((uid) =>
        meId && uid === String(meId)
          ? i18n.t('chat:group_system.you', 'You')
          : resolveDisplayName(conversationId, uid)
      )
      return i18n.t('chat:group_system.member_added', {
        actor,
        targets: names.join(', '),
        defaultValue: '{{actor}} added {{targets}}.'
      })
    }
    case 'member_removed': {
      const target =
        meId && event.userId === String(meId)
          ? i18n.t('chat:group_system.you', 'You')
          : resolveDisplayName(conversationId, event.userId)
      return i18n.t('chat:group_system.member_removed', {
        actor,
        target,
        defaultValue: '{{actor}} removed {{target}}.'
      })
    }
    case 'member_left': {
      if (event.successorId) {
        const target =
          meId && event.successorId === String(meId)
            ? i18n.t('chat:group_system.you', 'You')
            : resolveDisplayName(conversationId, event.successorId)
        return i18n.t('chat:group_system.member_left_owner', {
          actor,
          target,
          defaultValue: '{{actor}} left the group. {{target}} is now the group owner.'
        })
      }
      return i18n.t('chat:group_system.member_left', {
        actor,
        defaultValue: '{{actor}} left the group.'
      })
    }
    case 'role_changed': {
      const target =
        meId && event.userId === String(meId)
          ? i18n.t('chat:group_system.you', 'You')
          : resolveDisplayName(conversationId, event.userId)
      const key =
        event.role === 'OWNER'
          ? 'role_owner'
          : event.role === 'ADMIN'
            ? 'role_admin'
            : 'role_member'
      return i18n.t(`chat:group_system.${key}`, {
        actor,
        target,
        defaultValue:
          event.role === 'OWNER'
            ? '{{actor}} made {{target}} the group owner.'
            : event.role === 'ADMIN'
              ? '{{actor}} made {{target}} an admin.'
              : '{{actor}} removed admin rights from {{target}}.'
      })
    }
    case 'permissions_changed':
      return i18n.t('chat:group_system.permissions_changed', {
        actor,
        defaultValue: '{{actor}} changed group permissions.'
      })
  }
}

function isKnownMember(conversationId: string, userId: string): boolean {
  if (getGroupMembers(conversationId)?.some((m) => m.userId === userId)) return true
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  return (
    conv?.participants?.some(
      (p) => String(getParticipantUserId(p)) === userId || String(p.id) === userId
    ) === true
  )
}

export function isAuthorizedGroupSystemEvent(
  conversationId: string,
  senderId: string,
  event: GroupSystemEvent
): boolean {
  const resolved = resolvePseudonymToUserId(conversationId, senderId)
  const realId = resolved ?? senderId
  switch (event.kind) {
    case 'member_left':
      return !!resolved || isKnownMember(conversationId, realId)
    case 'title_changed':
    case 'description_changed':
    case 'avatar_changed':
      return canSenderEditGroupInfo(conversationId, senderId)
    case 'member_added':
      return canSenderAddMembers(conversationId, senderId)
    case 'member_removed':
    case 'permissions_changed':
      return isGroupAdminSender(conversationId, senderId)
    case 'role_changed':
      if (!isGroupAdminSender(conversationId, senderId)) return false
      if (event.role === 'OWNER') return getGroupRole(conversationId, realId) === 'OWNER'
      return true
  }
}

function newEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

export async function addIncomingGroupSystemNotice(
  conversationId: string,
  senderId: string,
  event: GroupSystemEvent,
  senderName?: string
): Promise<Message | null> {
  const resolved = resolvePseudonymToUserId(conversationId, senderId)
  const realSenderId = resolved ?? senderId
  if (!isAuthorizedGroupSystemEvent(conversationId, senderId, event)) return null
  const content = groupSystemNoticeText(event, realSenderId, conversationId, senderName)
  const message: Message = {
    id: asMessageId(`group_notice_${event.id}`),
    type: 'SYSTEM',
    isGroupNotice: true,
    conversationId: conversationId as Message['conversationId'],
    content,
    createdAt: new Date(event.at).toISOString(),
    senderId: asUserId('system'),
    reactions: []
  }
  const { useMessageStore } = await import('@store/message')
  await useMessageStore.getState().addGroupSystemNotice(conversationId, event.id, content, {
    createdAt: message.createdAt
  })
  return message
}

export async function sendGroupSystemNotice(
  conversationId: string,
  input: GroupSystemEventInput
): Promise<void> {
  const meId = useAuthStore.getState().user?.id
  if (!meId) return
  const conv = useConversationStore.getState().conversations.find((c) => c.id === conversationId)
  if (!conv?.isGroup) return
  const event = { ...input, id: newEventId(), at: Date.now() } as GroupSystemEvent
  const content = groupSystemNoticeText(event, meId, conversationId)
  const { useMessageStore } = await import('@store/message')
  await useMessageStore.getState().addGroupSystemNotice(conversationId, event.id, content)
  await useMessageStore
    .getState()
    .sendMessage(
      conversationId,
      { content: JSON.stringify({ type: 'group_system', event }) },
      undefined,
      { control: true }
    )
}
