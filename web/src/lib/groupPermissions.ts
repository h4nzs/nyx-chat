// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  DEFAULT_GROUP_PERMISSIONS,
  getParticipantUserId,
  parseGroupMembers,
  parseGroupPermissions,
  roleAtLeast,
  type GroupPermissions,
  type GroupRole
} from '@nyx/shared'
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import {
  getGroupMembers,
  getMyAdminToken,
  isGroupAdminUserId,
  resolvePseudonymToUserId
} from './groupPseudonyms'

function findGroup(conversationId: string) {
  return useConversationStore.getState().conversations.find((c) => c.id === conversationId)
}

export function getGroupRole(conversationId: string, userId: string): GroupRole | undefined {
  const conv = findGroup(conversationId)
  if (!conv?.isGroup) return undefined
  const member = getGroupMembers(conversationId)?.find((m) => m.userId === userId)
  if (member) return member.role
  const participant = conv.participants?.find(
    (p) => String(getParticipantUserId(p)) === userId || String(p.id) === userId
  )
  const role = String(participant?.role ?? '').toUpperCase()
  if (role === 'OWNER' || role === 'ADMIN' || role === 'MEMBER') return role
  return undefined
}

export function getGroupPermissions(conversationId: string): GroupPermissions {
  const conv = findGroup(conversationId)
  if (!conv?.isGroup) return { ...DEFAULT_GROUP_PERMISSIONS }
  return parseGroupPermissions(
    (conv.decryptedMetadata as { permissions?: unknown } | undefined)?.permissions
  )
}

function canUserByPermission(
  conversationId: string,
  userId: string,
  permission: keyof GroupPermissions
): boolean {
  const conv = findGroup(conversationId)
  if (!conv) return false
  if (!conv.isGroup) return true
  if (!userId) return false
  if (getGroupPermissions(conversationId)[permission] === 'everyone') return true
  return isGroupAdminUserId(conversationId, userId)
}

export function canUserSendMessages(conversationId: string, userId: string): boolean {
  return canUserByPermission(conversationId, userId, 'sendMessages')
}

export function canUserEditGroupInfo(conversationId: string, userId: string): boolean {
  return canUserByPermission(conversationId, userId, 'editGroupInfo')
}

export function canUserAddMembers(conversationId: string, userId: string): boolean {
  return canUserByPermission(conversationId, userId, 'addMembers')
}

export function canUserChangePermissions(conversationId: string, userId: string): boolean {
  const conv = findGroup(conversationId)
  if (!conv?.isGroup || !userId) return false
  return isGroupAdminUserId(conversationId, userId)
}

function resolveSender(conversationId: string, senderId: string): string {
  return resolvePseudonymToUserId(conversationId, senderId) ?? senderId
}

export function canSenderSendMessages(conversationId: string, senderId: string): boolean {
  return canUserSendMessages(conversationId, resolveSender(conversationId, senderId))
}

export function canSenderEditGroupInfo(conversationId: string, senderId: string): boolean {
  return canUserEditGroupInfo(conversationId, resolveSender(conversationId, senderId))
}

export function canSenderAddMembers(conversationId: string, senderId: string): boolean {
  return canUserAddMembers(conversationId, resolveSender(conversationId, senderId))
}

export function isGroupAdminSender(conversationId: string, senderId: string): boolean {
  return isGroupAdminUserId(conversationId, resolveSender(conversationId, senderId))
}

interface GroupMetadataShape {
  v?: number
  title?: unknown
  description?: unknown
  avatarUrl?: unknown
  avatarKey?: unknown
  avatarType?: unknown
  members?: unknown
  participants?: unknown
  permissions?: unknown
  authSecret?: unknown
  generation?: unknown
  pseudonymMap?: unknown
  deliveryTokenMap?: unknown
}

function samePermissions(a: GroupPermissions, b: GroupPermissions): boolean {
  return (
    a.sendMessages === b.sendMessages &&
    a.editGroupInfo === b.editGroupInfo &&
    a.addMembers === b.addMembers
  )
}

function participantIds(input: unknown): Set<string> {
  if (!Array.isArray(input)) return new Set()
  return new Set(input.filter((id): id is string => typeof id === 'string' && id.length > 0))
}

function profileChanged(oldMeta: GroupMetadataShape, newMeta: GroupMetadataShape): boolean {
  return (
    oldMeta.title !== newMeta.title ||
    oldMeta.description !== newMeta.description ||
    oldMeta.avatarUrl !== newMeta.avatarUrl ||
    oldMeta.avatarKey !== newMeta.avatarKey ||
    oldMeta.avatarType !== newMeta.avatarType
  )
}

function routingChanged(oldMeta: GroupMetadataShape, newMeta: GroupMetadataShape): boolean {
  return (
    oldMeta.generation !== newMeta.generation ||
    JSON.stringify(oldMeta.pseudonymMap ?? null) !== JSON.stringify(newMeta.pseudonymMap ?? null) ||
    JSON.stringify(oldMeta.deliveryTokenMap ?? null) !==
      JSON.stringify(newMeta.deliveryTokenMap ?? null)
  )
}

// A member add may append routing entries for the new member only; old entries stay untouched.
function routingMapsOnlyGrew(
  oldMeta: GroupMetadataShape,
  newMeta: GroupMetadataShape,
  addedUserIds: ReadonlySet<string>
): boolean {
  const preserved = (oldMap: unknown, newMap: unknown, keyIsUserId: boolean): boolean => {
    const oldEntries = (isPlainObject(oldMap) ? oldMap : {}) as Record<string, unknown>
    const nextEntries = (isPlainObject(newMap) ? newMap : {}) as Record<string, unknown>
    for (const [key, value] of Object.entries(oldEntries)) {
      if (nextEntries[key] !== value) return false
    }
    for (const [key, value] of Object.entries(nextEntries)) {
      if (key in oldEntries) continue
      if (keyIsUserId) {
        if (!addedUserIds.has(key)) return false
      } else if (typeof value !== 'string' || !addedUserIds.has(value)) {
        return false
      }
    }
    return true
  }
  return (
    preserved(oldMeta.pseudonymMap, newMeta.pseudonymMap, false) &&
    preserved(oldMeta.deliveryTokenMap, newMeta.deliveryTokenMap, true)
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Receivers validate decrypted state changes because the server cannot read the encrypted permissions.
export function isAuthorizedGroupMetadataUpdate(
  oldMeta: unknown,
  newMeta: unknown,
  signerId: string | undefined
): boolean {
  if (!signerId) return true
  const oldData = oldMeta as GroupMetadataShape | undefined
  const newData = newMeta as GroupMetadataShape | undefined
  if (!oldData || !newData) return true
  if (oldData.v !== 3) return true
  if (newData.v !== 3) return false

  const oldMembers = parseGroupMembers(oldData.members)
  if (oldMembers.length === 0) return true
  const newMembers = parseGroupMembers(newData.members)
  const oldById = new Map(oldMembers.map((m) => [m.userId, m]))
  const newById = new Map(newMembers.map((m) => [m.userId, m]))

  const oldRole = oldById.get(signerId)?.role
  const isAdmin = !!oldRole && roleAtLeast(oldRole, 'ADMIN')
  const isOldMember = oldById.has(signerId)
  if (!isAdmin && !isOldMember) return false
  if (oldData.authSecret !== newData.authSecret && !isAdmin) return false

  const oldPermissions = parseGroupPermissions(oldData.permissions)
  const newPermissions = parseGroupPermissions(newData.permissions)
  const permissionsChanged = !samePermissions(oldPermissions, newPermissions)

  const roleChanged = oldMembers.some((member) => {
    const next = newById.get(member.userId)
    return !!next && next.role !== member.role
  })
  const removedMember = oldMembers.some((member) => !newById.has(member.userId))
  const addedMembers = newMembers.filter((member) => !oldById.has(member.userId))
  const addedMember = addedMembers.length > 0

  const oldParticipants = participantIds(oldData.participants)
  const newParticipants = participantIds(newData.participants)
  const addedParticipant = Array.from(newParticipants).some((id) => !oldParticipants.has(id))
  const removedParticipant = Array.from(oldParticipants).some((id) => !newParticipants.has(id))
  const memberAdded = addedMember || addedParticipant
  const canAddMembers = isAdmin || (isOldMember && oldPermissions.addMembers === 'everyone')

  if (permissionsChanged || removedMember || removedParticipant || roleChanged) {
    if (!isAdmin) return false
  }
  if (memberAdded && !isAdmin) {
    if (!canAddMembers) return false
    if (addedMembers.some((member) => member.role !== 'MEMBER')) return false
  }
  if (routingChanged(oldData, newData) && !isAdmin) {
    if (!canAddMembers || !memberAdded) return false
    const addedUserIds = new Set<string>([
      ...addedMembers.map((member) => member.userId),
      ...Array.from(newParticipants).filter((id) => !oldParticipants.has(id))
    ])
    if (!routingMapsOnlyGrew(oldData, newData, addedUserIds)) return false
  }
  if (profileChanged(oldData, newData) && !isAdmin) {
    if (oldPermissions.editGroupInfo !== 'everyone' || !isOldMember) return false
  }
  return true
}

export async function updateGroupPermissions(
  conversationId: string,
  next: Partial<GroupPermissions>
): Promise<GroupPermissions> {
  const meId = useAuthStore.getState().user?.id
  if (!meId || !canUserChangePermissions(conversationId, meId)) {
    throw new Error('ADMIN_REQUIRED')
  }
  const conv = findGroup(conversationId)
  const meta = conv?.decryptedMetadata as
    | ({ v?: number; authSecret?: string; permissions?: unknown } & Record<string, unknown>)
    | undefined
  if (!conv || !meta || meta.v !== 3) throw new Error('GROUP_METADATA_UNAVAILABLE')

  const current = parseGroupPermissions(meta.permissions)
  const permissions = parseGroupPermissions({ ...current, ...next })
  if (samePermissions(current, permissions)) return current

  const normalizedMeta = { ...meta, permissions }
  const { encryptGroupMetadata } = await import('@utils/crypto')
  const encryptedMetadata = await encryptGroupMetadata(
    normalizedMeta as Parameters<typeof encryptGroupMetadata>[0],
    conversationId
  )
  const targets = (conv.participants ?? [])
    .map((p) => getParticipantUserId(p))
    .filter((uid) => uid.length > 0 && uid !== meId)

  const headers: Record<string, string> = {}
  if (typeof meta.authSecret === 'string' && meta.authSecret.length > 0) {
    headers['X-Group-Token'] = meta.authSecret
  }
  const adminToken = getMyAdminToken(conversationId)
  if (adminToken) headers['X-Admin-Token'] = adminToken

  const { api } = await import('@lib/api')
  await api(`/api/conversations/${conversationId}/details`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ encryptedMetadata, targetRecipients: targets })
  })

  useConversationStore.setState((state) => ({
    conversations: state.conversations.map((c) =>
      c.id === conversationId
        ? {
            ...c,
            encryptedMetadata,
            decryptedMetadata: normalizedMeta as typeof c.decryptedMetadata
          }
        : c
    )
  }))
  const updated = findGroup(conversationId)
  if (updated) {
    const { shadowVault } = await import('@lib/shadowVaultDb')
    await shadowVault.saveConversation(updated).catch(() => {})
  }
  const { sendGroupMetadataNotice } = await import('@lib/groupMetadataEvents')
  await sendGroupMetadataNotice(conversationId).catch(() => {})
  const { sendGroupSystemNotice } = await import('@lib/groupSystemMessages')
  await sendGroupSystemNotice(conversationId, { kind: 'permissions_changed' }).catch(() => {})
  return permissions
}
