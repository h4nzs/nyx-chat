// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createWithEqualityFn } from 'zustand/traditional'
import { api } from '@lib/api'
import { generateStoryKey, encryptStoryPayload, decryptStoryPayload } from '@lib/storyCrypto'
import { deleteStoryKey, getStoryKey, saveStoryKey } from '@lib/shadowVaultDb'
import {
  deleteStoryRead,
  deleteStoryRecord,
  isStoryExpired,
  listStoryReads,
  listStoryRecords,
  saveStoryRead,
  saveStoryRecord,
  type StoryAudience,
  type StoryItem,
  type StorySendTarget
} from '@lib/storyStorage'
import {
  buildStoryControlPayload,
  buildStoryKeyControl,
  extractStoryPayload
} from '@lib/storyInbox'
import { validateStoryVideoFile } from '@lib/storyMedia'
import { canUserSendMessages } from '@lib/groupPermissions'
import { deleteCachedBlobUrl } from '@utils/blobCache'
import { useConversationStore } from './conversation'
import { useMessageStore } from './message'
import { encryptFile } from '@utils/crypto'
import { uploadEncryptedObject } from '@lib/r2'
import { prepareMediaForUpload } from '@lib/mediaUpload'
import toast from 'react-hot-toast'
import { useAuthStore } from './auth'
import type { ConversationId, Participant, Story, UserId } from '@nyx/shared'
import { asUserId, getParticipantUserId } from '@nyx/shared'
import i18n from '../i18n'
import { apiErrorTranslator, formatApiOrLocalError } from '@lib/apiErrorText'
import { createLogger } from '../lib/logger'

const logger = createLogger('store/story')

export interface PostStoryInput {
  file: File | null
  text: string
  privacy: StoryAudience
  selectedUserIds: UserId[]
  groupConversationIds?: ConversationId[]
  allowsReplies?: boolean
  shareViewReceipts?: boolean
}

type StoryState = {
  stories: Record<string, StoryItem[]>
  hydrated: boolean
  posting: boolean
  hydrateStories: () => Promise<void>
  pruneExpiredStories: () => Promise<void>
  upsertStory: (story: StoryItem) => Promise<void>
  removeStory: (storyId: string) => Promise<void>
  reset: () => void
  markStoryRead: (storyId: string) => Promise<void>
  deleteStory: (storyId: string) => Promise<void>
  retryStoryDelivery: (storyId: string) => Promise<void>
  sendStoryReaction: (storyId: string, emoji: string) => Promise<boolean>
  postStory: (input: PostStoryInput) => Promise<boolean>
}

interface TargetDescriptor {
  kind: 'user' | 'group'
  id: string
  conversationId: ConversationId
}

function sortStories(list: StoryItem[]): StoryItem[] {
  return [...list].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
}

function findStoryInState(
  stories: Record<string, StoryItem[]>,
  storyId: string
): StoryItem | undefined {
  for (const list of Object.values(stories)) {
    const found = list.find((s) => String(s.id) === storyId)
    if (found) return found
  }
  return undefined
}

async function deleteStoryLocalData(storyId: string): Promise<void> {
  deleteCachedBlobUrl(`story:${storyId}`)
  await Promise.all([
    deleteStoryRecord(storyId).catch(() => {}),
    deleteStoryKey(storyId).catch(() => {}),
    deleteStoryRead(storyId).catch(() => {})
  ])
}

async function decorateStory(
  record: StoryItem,
  reads?: Record<string, number>
): Promise<StoryItem | null> {
  if (isStoryExpired(record)) {
    await deleteStoryLocalData(String(record.id))
    return null
  }
  let decryptedData = record.decryptedData
  if (!decryptedData) {
    const key = await getStoryKey(String(record.id))
    if (!key) return null
    try {
      decryptedData =
        extractStoryPayload(await decryptStoryPayload(record.encryptedPayload, key)) ?? undefined
    } catch (e) {
      logger.warn(`Failed to decrypt story ${record.id}`, e)
      return null
    }
    if (!decryptedData) return null
  }
  return {
    ...record,
    decryptedData,
    views: record.views ?? [],
    replies: record.replies ?? [],
    reactions: record.reactions ?? [],
    targets: record.targets ?? [],
    readAt: record.readAt ?? reads?.[String(record.id)] ?? null
  }
}

function findDirectConversationId(senderId: string): ConversationId | null {
  const me = useAuthStore.getState().user?.id
  const conversations = useConversationStore.getState().conversations
  for (const c of conversations) {
    if (c.isGroup) continue
    const other = c.participants.find((p) => getParticipantUserId(p) !== String(me))
    if (other && String(getParticipantUserId(other)) === String(senderId)) return c.id
  }
  return null
}

export function findStoryConversation(story: StoryItem): ConversationId | null {
  if (story.conversationId) return story.conversationId
  return findDirectConversationId(String(story.senderId))
}

async function sendStorySilent(conversationId: ConversationId, content: string): Promise<boolean> {
  try {
    await useMessageStore
      .getState()
      .sendMessage(conversationId, { type: 'SYSTEM', content }, undefined, { control: true })
    return true
  } catch (e) {
    logger.warn('Failed to send story control message', e)
    return false
  }
}

async function sendStoryEnvelopeToTarget(
  story: StoryItem,
  key: string,
  target: StorySendTarget
): Promise<boolean> {
  return await sendStorySilent(target.conversationId, buildStoryKeyControl(story, key))
}

function mediaErrorText(error: string): string {
  const fallbacks: Record<string, string> = {
    video_too_large: 'Video is too large for a story.',
    video_too_long: 'Videos for stories must be 30 seconds or shorter.',
    video_unsupported: 'Only MP4 videos are supported for stories.',
    video_unreadable: 'This video could not be read.',
    media_unsupported: 'Only images and videos can be added to a story.'
  }
  return i18n.t(`modals:create_story.${error}`, fallbacks[error] ?? 'Unsupported media')
}

let hydratePromise: Promise<void> | null = null
let hydrateToken = 0

export const useStoryStore = createWithEqualityFn<StoryState>((set, get) => ({
  stories: {},
  hydrated: false,
  posting: false,

  hydrateStories: async () => {
    if (get().hydrated) return
    if (hydratePromise) return await hydratePromise
    const token = hydrateToken
    hydratePromise = (async () => {
      try {
        const me = useAuthStore.getState().user
        if (!me) return
        const [records, reads] = await Promise.all([listStoryRecords(), listStoryReads()])
        const byUser: Record<string, StoryItem[]> = {}
        for (const record of records) {
          const story = await decorateStory(record, reads)
          if (!story) continue
          const senderKey = String(story.senderId)
          const list = byUser[senderKey] ?? []
          list.push(story)
          byUser[senderKey] = list
        }
        if (token !== hydrateToken) return
        const current = get().stories
        for (const [sender, list] of Object.entries(current)) {
          const merged = new Map(byUser[sender]?.map((s) => [String(s.id), s]) ?? [])
          for (const story of list) {
            if (!isStoryExpired(story)) merged.set(String(story.id), story)
          }
          byUser[sender] = Array.from(merged.values())
        }
        for (const sender of Object.keys(byUser)) {
          byUser[sender] = sortStories(byUser[sender]!)
        }
        if (token !== hydrateToken) return
        set({ stories: byUser, hydrated: true })
      } catch (e) {
        logger.error('Failed to hydrate stories', e)
        if (token === hydrateToken) set({ hydrated: true })
      } finally {
        if (token === hydrateToken) hydratePromise = null
      }
    })()
    return await hydratePromise
  },

  pruneExpiredStories: async () => {
    const now = Date.now()
    const stories = get().stories
    let changed = false
    const next: Record<string, StoryItem[]> = {}
    const expiredIds: string[] = []
    for (const [sender, list] of Object.entries(stories)) {
      const kept = list.filter((story) => {
        if (isStoryExpired(story, now)) {
          expiredIds.push(String(story.id))
          return false
        }
        return true
      })
      if (kept.length !== list.length) changed = true
      if (kept.length > 0) next[sender] = kept
    }
    if (!changed) return
    for (const id of expiredIds) await deleteStoryLocalData(id)
    set({ stories: next })
  },

  upsertStory: async (story) => {
    const me = useAuthStore.getState().user
    const existing = findStoryInState(get().stories, String(story.id))
    const isMine = !!me && String(story.senderId) === String(me.id)
    const merged: StoryItem = {
      ...existing,
      ...story,
      decryptedData: story.decryptedData ?? existing?.decryptedData,
      views: story.views ?? existing?.views ?? [],
      replies: story.replies ?? existing?.replies ?? [],
      reactions: story.reactions ?? existing?.reactions ?? [],
      targets: story.targets ?? existing?.targets ?? [],
      readAt: isMine ? null : (story.readAt ?? existing?.readAt ?? null)
    }
    if (isStoryExpired(merged)) {
      await deleteStoryLocalData(String(merged.id))
      set((state) => {
        const sender = String(merged.senderId)
        const list = (state.stories[sender] ?? []).filter((s) => s.id !== merged.id)
        const next = { ...state.stories }
        if (list.length > 0) next[sender] = list
        else delete next[sender]
        return { stories: next }
      })
      return
    }
    await saveStoryRecord(merged)
    set((state) => {
      const sender = String(merged.senderId)
      const list = state.stories[sender] ?? []
      const updated = sortStories([
        ...list.filter((s) => String(s.id) !== String(merged.id)),
        merged
      ])
      return { stories: { ...state.stories, [sender]: updated } }
    })
  },

  removeStory: async (storyId) => {
    await deleteStoryLocalData(storyId)
    set((state) => {
      const next: Record<string, StoryItem[]> = {}
      for (const [sender, list] of Object.entries(state.stories)) {
        const kept = list.filter((s) => String(s.id) !== storyId)
        if (kept.length > 0) next[sender] = kept
      }
      return { stories: next }
    })
  },

  reset: () => {
    hydrateToken++
    hydratePromise = null
    set({ stories: {}, hydrated: false, posting: false })
  },

  markStoryRead: async (storyId) => {
    const me = useAuthStore.getState().user
    if (!me) return
    const story = findStoryInState(get().stories, storyId)
    if (!story || String(story.senderId) === String(me.id) || story.readAt) return
    const readAt = Date.now()
    await saveStoryRead(storyId, readAt)
    const updated: StoryItem = { ...story, readAt }
    set((state) => {
      const sender = String(story.senderId)
      const list = state.stories[sender] ?? []
      return {
        stories: {
          ...state.stories,
          [sender]: list.map((s) => (String(s.id) === storyId ? updated : s))
        }
      }
    })
    if (isStoryExpired(story) || story.shareViewReceipts === false) return
    const conversationId = findStoryConversation(story)
    if (!conversationId) return
    await sendStorySilent(conversationId, buildStoryControlPayload('STORY_VIEW', String(story.id)))
  },

  deleteStory: async (storyId) => {
    const me = useAuthStore.getState().user
    if (!me) return
    const story = findStoryInState(get().stories, storyId)
    if (!story || String(story.senderId) !== String(me.id)) return
    await api(`/api/stories/${storyId}`, { method: 'DELETE' })
    const targets = story.targets ?? []
    for (const target of targets) {
      await sendStorySilent(
        target.conversationId,
        buildStoryControlPayload('STORY_DELETE', storyId)
      )
    }
    await get().removeStory(storyId)
  },

  retryStoryDelivery: async (storyId) => {
    const me = useAuthStore.getState().user
    if (!me) return
    const story = findStoryInState(get().stories, storyId)
    if (!story || String(story.senderId) !== String(me.id)) return
    const key = await getStoryKey(storyId)
    if (!key) return
    const targets = story.targets ?? []
    const updatedTargets: StorySendTarget[] = []
    for (const target of targets) {
      if (target.status === 'sent') {
        updatedTargets.push(target)
        continue
      }
      const sending: StorySendTarget = { ...target, status: 'sending' }
      updatedTargets.push(sending)
      let delivered = false
      for (let attempt = 0; attempt < 2 && !delivered; attempt++) {
        delivered = await sendStoryEnvelopeToTarget(story, key, target)
        if (!delivered && attempt === 0) await new Promise((r) => setTimeout(r, 800))
      }
      updatedTargets[updatedTargets.length - 1] = {
        ...target,
        status: delivered ? 'sent' : 'failed'
      }
    }
    const updated: StoryItem = { ...story, targets: updatedTargets }
    await get().upsertStory(updated)
    const failed = updatedTargets.filter((t) => t.status === 'failed').length
    if (failed > 0) {
      toast.error(
        i18n.t(
          'common:story_keys_partial_fail',
          `${failed} recipient(s) failed to receive the story. Try posting again if needed.`,
          { count: failed }
        )
      )
    } else {
      toast.success(i18n.t('common:story_delivery_retried', 'Story delivery retried'))
    }
  },

  sendStoryReaction: async (storyId, emoji) => {
    const me = useAuthStore.getState().user
    if (!me) return false
    const story = findStoryInState(get().stories, storyId)
    if (!story || String(story.senderId) === String(me.id)) return false
    const conversationId = findStoryConversation(story)
    if (!conversationId) return false
    return await sendStorySilent(
      conversationId,
      buildStoryControlPayload('STORY_REACTION', storyId, { emoji })
    )
  },

  postStory: async (input) => {
    if (get().posting) return false
    const { file, text, privacy, selectedUserIds } = input
    const groupConversationIds = input.groupConversationIds ?? []
    const allowsReplies = input.allowsReplies !== false
    const shareViewReceipts = input.shareViewReceipts !== false
    if (!file && !text.trim()) {
      toast.error(i18n.t('modals:create_story.error_empty', 'Add text or media to your story'))
      return false
    }
    if (file) {
      const verdict = await validateStoryVideoFile(file)
      if (!verdict.ok) {
        toast.error(mediaErrorText(verdict.error))
        return false
      }
    }
    const me = useAuthStore.getState().user
    if (!me) return false
    const conversations = useConversationStore.getState().conversations
    const userToConvMap = new Map<UserId, ConversationId>()
    conversations.forEach((c) => {
      if (!c.isGroup && c.participants) {
        const otherParticipant = c.participants.find(
          (p: Participant) => getParticipantUserId(p) !== me.id
        )
        if (otherParticipant) {
          const actualUserId = getParticipantUserId(otherParticipant)
          if (actualUserId) {
            userToConvMap.set(asUserId(String(actualUserId)), c.id)
          }
        }
      }
    })
    const blockedSet = new Set(useAuthStore.getState().blockedUserIds.map(String))
    const allContacts = Array.from(userToConvMap.keys()).filter((id) => !blockedSet.has(String(id)))
    let userTargets: UserId[] = []
    if (privacy === 'ALL') {
      userTargets = allContacts
    } else if (privacy === 'EXCLUDE') {
      const excluded = new Set(selectedUserIds.map(String))
      userTargets = allContacts.filter((id) => !excluded.has(String(id)))
    } else {
      const allowed = new Set(selectedUserIds.map(String))
      userTargets = allContacts.filter((id) => allowed.has(String(id)))
    }
    const targets: TargetDescriptor[] = []
    const seenConversations = new Set<string>()
    const addTarget = (descriptor: TargetDescriptor) => {
      if (seenConversations.has(String(descriptor.conversationId))) return
      seenConversations.add(String(descriptor.conversationId))
      targets.push(descriptor)
    }
    for (const targetId of userTargets) {
      const convId = userToConvMap.get(targetId)
      if (convId) addTarget({ kind: 'user', id: String(targetId), conversationId: convId })
    }
    const groupIds = new Set(groupConversationIds.map(String))
    for (const c of conversations) {
      if (
        c.isGroup &&
        groupIds.has(String(c.id)) &&
        canUserSendMessages(String(c.id), String(me.id))
      ) {
        addTarget({ kind: 'group', id: String(c.id), conversationId: c.id })
      }
    }
    if (targets.length === 0) {
      toast.error(
        i18n.t('common:story_no_recipients', 'Choose at least one recipient for your story.')
      )
      return false
    }

    set({ posting: true })
    const toastId = toast.loading(i18n.t('common:posting_story', 'Posting story...'))
    try {
      const storyKey = await generateStoryKey()
      let mediaUrl: string | undefined = undefined
      let mediaObjectKey: string | undefined = undefined
      let mimeType: string | undefined = undefined
      let fileKey: string | undefined = undefined

      if (file) {
        toast.loading(i18n.t('common:story_processing_media', 'Processing media...'), {
          id: toastId
        })
        const prepared = await prepareMediaForUpload(file, { profile: 'story' })
        const fileToProcess = prepared.file
        const { encryptedBlob, key: rawFileKey } = await encryptFile(fileToProcess)
        fileKey = rawFileKey
        mimeType = fileToProcess.type || file.type
        const uploaded = await uploadEncryptedObject({
          blob: encryptedBlob,
          folder: 'stories',
          fileRetention: 86400
        })
        mediaUrl = uploaded.url
        mediaObjectKey = uploaded.key
      }

      toast.loading(i18n.t('common:story_encrypting', 'Encrypting...'), { id: toastId })
      const payload = { text, mediaUrl, mimeType, fileKey }
      const encryptedPayload = await encryptStoryPayload(payload, storyKey)
      const response = await api<Story>('/api/stories', {
        method: 'POST',
        body: JSON.stringify({ encryptedPayload, mediaObjectKey })
      })
      if (isStoryExpired(response)) throw new Error('STORY_EXPIRED')

      const keyResult = await saveStoryKey(String(response.id), storyKey, String(me.id))
      if (keyResult !== 'saved') throw new Error('STORY_KEY_CONFLICT')

      const initialTargets: StorySendTarget[] = targets.map((t) => ({
        key: `${t.kind}:${t.id}`,
        kind: t.kind,
        id: t.id,
        conversationId: t.conversationId,
        status: 'sending'
      }))
      let myStory: StoryItem = {
        ...response,
        senderId: me.id,
        decryptedData: payload,
        allowsReplies,
        shareViewReceipts,
        targets: initialTargets,
        views: [],
        replies: [],
        reactions: [],
        readAt: null
      }
      await get().upsertStory(myStory)

      toast.loading(i18n.t('common:story_distributing_keys', 'Distributing keys securely...'), {
        id: toastId
      })
      const finalTargets: StorySendTarget[] = []
      for (const target of initialTargets) {
        let delivered = false
        for (let attempt = 0; attempt < 2 && !delivered; attempt++) {
          const exists = useConversationStore
            .getState()
            .conversations.some((c) => String(c.id) === String(target.conversationId))
          if (!exists) break
          delivered = await sendStoryEnvelopeToTarget(myStory, storyKey, target)
          if (!delivered && attempt === 0) await new Promise((r) => setTimeout(r, 800))
        }
        finalTargets.push({ ...target, status: delivered ? 'sent' : 'failed' })
        if (!delivered) logger.error(`[Stories] Failed to send story envelope to ${target.key}`)
      }
      myStory = { ...myStory, targets: finalTargets }
      await get().upsertStory(myStory)
      const failedCount = finalTargets.filter((t) => t.status === 'failed').length
      if (failedCount > 0) {
        toast.error(
          i18n.t(
            'common:story_keys_partial_fail',
            `${failedCount} recipient(s) failed to receive the story. Try posting again if needed.`,
            { count: failedCount }
          ),
          { id: toastId }
        )
      } else {
        toast.success(i18n.t('common:posting_success', 'Story posted!'), { id: toastId })
      }
      return true
    } catch (e: unknown) {
      logger.error(e)
      if (e instanceof Error && e.name === 'MediaSanitizationError') {
        toast.error(
          i18n.t(
            'errors:image_sanitization_failed',
            'This image could not be cleaned before sending. Try a different image.'
          ),
          { id: toastId }
        )
        return false
      }
      const msg = formatApiOrLocalError(
        e,
        apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined)),
        i18n.t('errors:api_unknown')
      )
      toast.error(i18n.t('common:posting_error', `Failed to post story: ${msg}`), { id: toastId })
      return false
    } finally {
      set({ posting: false })
    }
  }
}))
