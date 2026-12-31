// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import type { Participant } from '@nyx/shared'
import { asUserId, asConversationId, asMessageId } from '@nyx/shared'
import { createWithEqualityFn } from 'zustand/traditional'
import { apiErrorTranslator, formatApiError } from '@lib/apiErrorText'
import { uploadEncryptedObject } from '@lib/r2'
import { reportSandboxLimit } from '@lib/sandboxLimitNotice'
import i18n from '../i18n'
import { ensureGroupSession } from '@utils/crypto'
import { generateTempId as generateTempIdSafe } from '@utils/tempId'
import { emitGroupKeyDistribution } from '@lib/transportClient'
import toast from 'react-hot-toast'
import { useAuthStore } from './auth'
import { useMessageStore, type SendMessageOptions } from './message'
import { useConversationStore } from './conversation'
import type { Message } from './conversation'
import { prepareMediaForUpload } from '@lib/mediaUpload'
import { sanitizeDisplayFilename } from '@lib/fileUtils'
import {
  VIEW_ONCE_RETENTION_SECONDS,
  isViewOnceMediaType,
  redactViewOnceQuote
} from '@lib/viewOnce'
import useDynamicIslandStore, { UploadActivity } from './dynamicIsland'
import { createLogger } from '../lib/logger'
import type { LinkPreview } from '@lib/linkPreview'

const logger = createLogger('store/messageInput')

export type StagedFile = {
  id: string
  file: File
}

type State = {
  replyingTo: Message | null
  isViewOnce: boolean
  stagedFiles: StagedFile[]
  isHD: boolean
  isVoiceAnonymized: boolean
  editingMessage: Message | null

  setReplyingTo: (message: Message | null) => void
  setEditingMessage: (message: Message | null) => void
  sendEdit: (conversationId: string, messageId: string, newText: string) => Promise<void>
  setIsViewOnce: (value: boolean) => void
  setIsHD: (value: boolean) => void
  setIsVoiceAnonymized: (value: boolean) => void
  addStagedFiles: (files: File[]) => void
  updateStagedFile: (id: string, newFile: File) => void
  removeStagedFile: (id: string) => void
  clearStagedFiles: () => void
  sendMessage: (
    conversationId: string,
    data: { content: string; linkPreview?: LinkPreview },
    tempId?: number,
    options?: SendMessageOptions
  ) => Promise<void>
  uploadFile: (conversationId: string, file: File, whisper?: boolean) => Promise<void>
  handleStopRecording: (
    conversationId: string,
    blob: Blob,
    duration: number,
    whisper?: boolean
  ) => Promise<void>
  retrySendMessage: (message: Message) => void
}

const ensureGroupSessionIfNeeded = async (conversationId: string): Promise<boolean> => {
  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  if (!conversation) {
    toast.error(
      i18n.t(
        'errors:internal_error_active_conversation_not_f',
        'Internal error: Active conversation not found.'
      )
    )
    return false
  }

  if (!conversation.isGroup) return true

  if (!conversation.participants || conversation.participants.length === 0) {
    const { getCachedGroupParticipants } = await import('@lib/keychainDb')
    const cachedUserIds = await getCachedGroupParticipants(conversationId)
    if (cachedUserIds && cachedUserIds.length > 0) {
      const currentUser = useAuthStore.getState().user
      const reconstructedParticipants = cachedUserIds.map((id) => ({
        id: asUserId(id),
        name: id === currentUser?.id ? currentUser.name || '' : '',
        role: 'MEMBER' as const
      })) as Participant[]
      await useConversationStore
        .getState()
        .updateConversation(conversationId, { participants: reconstructedParticipants })
    }
  }

  const updatedConversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)

  try {
    const distributionKeys = await ensureGroupSession(
      conversationId,
      updatedConversation?.participants || conversation.participants
    )
    if (distributionKeys && distributionKeys.length > 0) {
      await emitGroupKeyDistribution(
        conversationId,
        distributionKeys as {
          userId: string
          key: string
          targetDeviceId?: string
          senderDeviceKey?: string
        }[]
      )
    }
  } catch (e: unknown) {
    logger.error('Failed to ensure group session.', e)
    toast.error(
      i18n.t('errors:failed_to_establish_secure_session', {
        error: e instanceof Error ? e.message : i18n.t('common:errors.unknown')
      })
    )
    return false
  }

  return true
}

const generateTempId = () => generateTempIdSafe()

const conversationTimerFor = (conversationId: string): number | null =>
  useConversationStore.getState().conversations.find((c) => c.id === conversationId)?.expireTimer ??
  null

export const useMessageInputStore = createWithEqualityFn<State>((set, get) => ({
  replyingTo: null,
  isViewOnce: false,
  stagedFiles: [],
  isHD: false,
  isVoiceAnonymized: false,
  editingMessage: null,

  setReplyingTo: (message) =>
    set(message ? { replyingTo: message, isViewOnce: false } : { replyingTo: message }),
  setEditingMessage: (message) =>
    set(message ? { editingMessage: message, isViewOnce: false } : { editingMessage: message }),
  sendEdit: async (conversationId, messageId, newText) => {
    if (get().editingMessage?.isViewOnce) return
    const target = useMessageStore
      .getState()
      .messages[conversationId]?.find((m) => m.id === messageId)
    if (target?.isViewOnce) return
    const payload = { type: 'edit', targetMessageId: messageId, text: newText }
    const tempId = generateTempId()
    await get().sendMessage(conversationId, { content: JSON.stringify(payload) }, tempId, {
      control: true
    })
    set({ editingMessage: null })
    useMessageStore
      .getState()
      .updateMessage(conversationId, messageId, { content: newText, isEdited: true })
  },
  setIsViewOnce: (value) => set({ isViewOnce: value }),
  setIsHD: (value) => set({ isHD: value }),
  setIsVoiceAnonymized: (value) => set({ isVoiceAnonymized: value }),
  addStagedFiles: (files) =>
    set((state) => ({
      stagedFiles: [
        ...state.stagedFiles,
        ...files.map((f) => ({
          id: Math.random().toString(36).substring(2, 15) + Date.now().toString(36),
          file: f
        }))
      ]
    })),
  updateStagedFile: (id, newFile) =>
    set((state) => ({
      stagedFiles: state.stagedFiles.map((sf) => (sf.id === id ? { ...sf, file: newFile } : sf))
    })),
  removeStagedFile: (id) =>
    set((state) => ({ stagedFiles: state.stagedFiles.filter((sf) => sf.id !== id) })),
  clearStagedFiles: () => set({ stagedFiles: [] }),

  sendMessage: async (conversationId, data, tempId?: number, options: SendMessageOptions = {}) => {
    const { sendMessage: coreSendMessage } = useMessageStore.getState()
    const { replyingTo } = get()
    const quoted = replyingTo ? redactViewOnceQuote(replyingTo) : undefined
    const timerSeconds = conversationTimerFor(conversationId)

    await coreSendMessage(
      conversationId,
      {
        ...data,
        repliedToId: quoted?.id,
        repliedTo: quoted,
        expireTimer: timerSeconds ?? undefined,
        isViewOnce: false
      },
      tempId,
      options
    )

    set({ replyingTo: null, isViewOnce: false })
  },

  uploadFile: async (conversationId, file, whisper = false) => {
    const displayName = sanitizeDisplayFilename(file.name)
    const { addActivity, updateActivity, removeActivity } = useDynamicIslandStore.getState()
    const activity: Omit<UploadActivity, 'id'> = {
      type: 'upload',
      fileName: `Processing ${displayName}...`,
      progress: 0
    }
    const activityId = addActivity(activity)
    const { replyingTo, isViewOnce, isHD } = get()
    const quoted = replyingTo ? redactViewOnceQuote(replyingTo) : undefined
    const fileIsViewOnce = isViewOnce && !replyingTo && isViewOnceMediaType(file.type, file.name)
    const timerSeconds = conversationTimerFor(conversationId)

    const {
      addOptimisticMessage,
      updateMessage,
      sendMessage: coreSendMessage
    } = useMessageStore.getState()
    const me = useAuthStore.getState().user
    const isGuestBurner = !me && conversationId.startsWith('burner_')

    if (!me && !isGuestBurner) {
      removeActivity(activityId)
      toast.error(i18n.t('errors:user_not_authenticated', 'User not authenticated.'))
      return
    }

    if (!isGuestBurner && !(await ensureGroupSessionIfNeeded(conversationId))) {
      removeActivity(activityId)
      return
    }

    const tempId = generateTempId()
    const expiresAt = timerSeconds ? new Date(Date.now() + timerSeconds * 1000).toISOString() : null

    if (!isGuestBurner) {
      const optimisticMessage: Message = {
        id: asMessageId(`temp_${tempId}`),
        tempId,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(me!.id),
        sender: me!,
        createdAt: new Date().toISOString(),
        sentAt: Date.now(),
        optimistic: true,
        autoDelete: timerSeconds ? true : undefined,
        expireTimer: timerSeconds ?? undefined,
        fileUrl: URL.createObjectURL(file),
        fileName: displayName,
        fileType: file.type,
        fileSize: file.size,
        sessionId: conversationId.startsWith('group_') ? null : conversationId,
        expiresAt,
        repliedTo: quoted,
        isViewOnce: fileIsViewOnce,
        isSilent: whisper || undefined
      }
      addOptimisticMessage(conversationId, optimisticMessage)
    }

    set({ replyingTo: null, isViewOnce: false, isHD: false })

    try {
      updateActivity(activityId, { progress: 10, fileName: `Preparing ${displayName}...` })
      const prepared = await prepareMediaForUpload(file, { isHD })
      const fileToProcess = prepared.file
      const fileRetention = timerSeconds ?? (fileIsViewOnce ? VIEW_ONCE_RETENTION_SECONDS : 0)
      const isBurner = conversationId.startsWith('burner_')

      updateActivity(activityId, { progress: 25, fileName: `Encrypting ${fileToProcess.name}...` })

      const { encryptFileViaWorker } = await import('@utils/crypto')
      const encryptRes = await encryptFileViaWorker(fileToProcess)
      const encryptedBlob = encryptRes.encryptedBlob
      const rawFileKey = encryptRes.key

      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { fileKey: rawFileKey })
      }

      updateActivity(activityId, { progress: 30, fileName: `Uploading ${fileToProcess.name}...` })

      if (!fileIsViewOnce) {
        import('@lib/opfsStorage').then((m) => m.saveEncryptedToOPFS(rawFileKey, encryptedBlob))
      }

      const uploaded = await uploadEncryptedObject({
        blob: encryptedBlob,
        folder: 'attachments',
        fileRetention,
        ...(isBurner ? { burnerRoomId: conversationId } : {}),
        onProgress: (percent) =>
          updateActivity(activityId, {
            progress: 30 + Math.round(percent * 0.6),
            fileName: `Uploading ${fileToProcess.name}...`
          })
      })

      updateActivity(activityId, { progress: 95, fileName: 'Finalizing...' })

      const metadata = {
        type: 'file',
        url: uploaded.url,
        key: rawFileKey,
        keyToken: uploaded.keyToken,
        name: fileToProcess.name,
        size: fileToProcess.size,
        mimeType: fileToProcess.type || file.type
      }

      if (isGuestBurner) {
        const { useBurnerStore } = await import('./burner')
        await useBurnerStore.getState().sendMessage(JSON.stringify(metadata))
      } else {
        await coreSendMessage(
          conversationId,
          {
            content: JSON.stringify(metadata),
            repliedToId: quoted?.id || undefined,
            repliedTo: quoted,
            expireTimer: timerSeconds ?? undefined,
            isViewOnce: fileIsViewOnce
          },
          tempId,
          { whisper }
        )
      }

      updateActivity(activityId, { progress: 100, fileName: 'Done!' })
      setTimeout(() => removeActivity(activityId), 1000)
    } catch (error: unknown) {
      logger.error('Upload error:', error)
      reportSandboxLimit(error)
      const sanitizeFailed = error instanceof Error && error.name === 'MediaSanitizationError'
      const errorMsg = formatApiError(
        error,
        apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined))
      )
      toast.error(
        sanitizeFailed
          ? i18n.t(
              'errors:image_sanitization_failed',
              'This image could not be cleaned before sending. Try a different image.'
            )
          : i18n.t('errors:file_upload_failed', 'File upload failed: {{error}}', {
              error: errorMsg
            })
      )
      removeActivity(activityId)
      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { error: true, optimistic: false })
      }
    }
  },

  handleStopRecording: async (conversationId, blob, duration, whisper = false) => {
    const { addActivity, updateActivity, removeActivity } = useDynamicIslandStore.getState()
    const activity: Omit<UploadActivity, 'id'> = {
      type: 'upload',
      fileName: 'Processing Voice...',
      progress: 0
    }
    const activityId = addActivity(activity)
    const { replyingTo } = get()
    const quoted = replyingTo ? redactViewOnceQuote(replyingTo) : undefined
    const timerSeconds = conversationTimerFor(conversationId)

    const {
      addOptimisticMessage,
      updateMessage,
      sendMessage: coreSendMessage
    } = useMessageStore.getState()
    const me = useAuthStore.getState().user
    const isGuestBurner = !me && conversationId.startsWith('burner_')

    if (!me && !isGuestBurner) {
      removeActivity(activityId)
      return
    }

    if (!isGuestBurner && !(await ensureGroupSessionIfNeeded(conversationId))) {
      removeActivity(activityId)
      return
    }

    const tempId = generateTempId()
    const expiresAt = timerSeconds ? new Date(Date.now() + timerSeconds * 1000).toISOString() : null

    if (!isGuestBurner) {
      const optimisticMessage: Message = {
        id: asMessageId(`temp_${tempId}`),
        tempId,
        conversationId: asConversationId(conversationId),
        senderId: asUserId(me!.id),
        sender: me!,
        createdAt: new Date().toISOString(),
        sentAt: Date.now(),
        optimistic: true,
        autoDelete: timerSeconds ? true : undefined,
        expireTimer: timerSeconds ?? undefined,
        fileUrl: URL.createObjectURL(blob),
        fileName: 'voice-message.webm',
        fileType: 'audio/webm',
        fileSize: blob.size,
        duration,
        sessionId: conversationId.startsWith('group_') ? null : conversationId,
        expiresAt,
        repliedTo: quoted,
        isViewOnce: false,
        isSilent: whisper || undefined
      }

      addOptimisticMessage(conversationId, optimisticMessage)
    }
    set({ replyingTo: null, isViewOnce: false })

    try {
      updateActivity(activityId, { progress: 20, fileName: 'Encrypting voice...' })

      const { encryptFileViaWorker } = await import('@utils/crypto')
      const encryptRes = await encryptFileViaWorker(blob)
      const encryptedBlob = encryptRes.encryptedBlob
      const rawFileKey = encryptRes.key
      const fileRetention = timerSeconds ?? 0
      const isBurner = conversationId.startsWith('burner_')

      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { fileKey: rawFileKey })
      }

      updateActivity(activityId, { progress: 40, fileName: 'Uploading voice...' })

      import('@lib/opfsStorage').then((m) => m.saveEncryptedToOPFS(rawFileKey, encryptedBlob))

      const uploaded = await uploadEncryptedObject({
        blob: encryptedBlob,
        folder: 'attachments',
        fileRetention,
        ...(isBurner ? { burnerRoomId: conversationId } : {}),
        onProgress: (percent) =>
          updateActivity(activityId, {
            progress: 40 + Math.round(percent * 0.55),
            fileName: 'Uploading voice...'
          })
      })

      updateActivity(activityId, { progress: 95, fileName: 'Finalizing...' })

      const metadata = {
        type: 'file',
        url: uploaded.url,
        key: rawFileKey,
        keyToken: uploaded.keyToken,
        name: 'voice-message.webm',
        size: blob.size,
        mimeType: 'audio/webm',
        duration
      }

      if (isGuestBurner) {
        const { useBurnerStore } = await import('./burner')
        await useBurnerStore.getState().sendMessage(JSON.stringify(metadata))
      } else {
        await coreSendMessage(
          conversationId,
          {
            content: JSON.stringify(metadata),
            repliedToId: quoted?.id || undefined,
            repliedTo: quoted,
            expireTimer: timerSeconds ?? undefined,
            isViewOnce: false
          },
          tempId,
          { whisper }
        )
      }

      updateActivity(activityId, { progress: 100, fileName: 'Sent!' })
      setTimeout(() => removeActivity(activityId), 1000)
    } catch (error: unknown) {
      reportSandboxLimit(error)
      const errorMsg = formatApiError(
        error,
        apiErrorTranslator((key, opts) => i18n.t(key, opts as Record<string, unknown> | undefined))
      )
      toast.error(
        i18n.t('errors:voice_message_failed', `Voice message failed: ${errorMsg}`, {
          error: errorMsg
        })
      )
      removeActivity(activityId)
      if (!isGuestBurner) {
        updateMessage(conversationId, `temp_${tempId}`, { error: true, optimistic: false })
      }
    }
  },

  retrySendMessage: (message: Message) => {
    const { conversationId, content, fileUrl, repliedTo, tempId, linkPreview } = message

    useMessageStore.getState().removeMessage(conversationId, message.id)

    if (fileUrl) {
      toast.error(
        i18n.t(
          'errors:cannot_retry_file_messages_automatically',
          'Cannot retry file messages automatically. Please try uploading again.'
        )
      )
      return
    }

    if (repliedTo) {
      set({ replyingTo: repliedTo })
    }
    get().sendMessage(
      conversationId,
      {
        content: content || '',
        ...(linkPreview ? { linkPreview: linkPreview as LinkPreview } : {})
      },
      tempId,
      {
        whisper: message.isSilent === true
      }
    )
  }
}))
