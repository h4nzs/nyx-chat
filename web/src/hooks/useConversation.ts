// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useConversationStore } from '@store/conversation'
import { useMessageStore } from '@store/message'
import { useMessageInputStore } from '@store/messageInput'
import { useShallow } from 'zustand/react/shallow'
import { useMemo } from 'react'
import type { Message } from '@store/conversation'
import type { LinkPreview } from '@lib/linkPreview'

export function useConversation(conversationId: string) {
  const conversation = useConversationStore((state) =>
    state.conversations.find((c) => c.id === conversationId)
  )

  const { messages, hasMore, isFetchingMore, loadPreviousMessages, loadMessagesForConversation } =
    useMessageStore(
      useShallow((state) => ({
        messages: state.messages[conversationId] || [],
        hasMore: state.hasMore[conversationId],
        isFetchingMore: state.isFetchingMore[conversationId],
        loadPreviousMessages: state.loadPreviousMessages,
        loadMessagesForConversation: state.loadMessagesForConversation
      }))
    )

  const { sendMessage, uploadFile, retrySendMessage } = useMessageInputStore(
    useShallow((state) => ({
      sendMessage: state.sendMessage,
      uploadFile: state.uploadFile,
      retrySendMessage: state.retrySendMessage
    }))
  )

  const actions = useMemo(
    () => ({
      loadPrevious: () => loadPreviousMessages(conversationId),
      loadMessages: () => loadMessagesForConversation(conversationId),
      sendMessage: (data: { content: string; linkPreview?: LinkPreview }, whisper?: boolean) =>
        sendMessage(conversationId, data, undefined, { whisper: whisper === true }),
      uploadFile: (file: File, whisper?: boolean) =>
        uploadFile(conversationId, file, whisper === true),
      retrySendMessage: (message: Message) => retrySendMessage(message)
    }),
    [
      conversationId,
      loadPreviousMessages,
      loadMessagesForConversation,
      sendMessage,
      uploadFile,
      retrySendMessage
    ]
  )

  return {
    conversation,
    messages,
    actions,
    hasMore,
    isFetchingMore,
    isLoading: !!conversationId && !conversation,
    error: null
  }
}
