// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message } from '@nyx/shared'
import { compareMessagesByOrder } from './messageOrder'
import { parsePollCreatePayload } from '@lib/polls'

const HIDDEN_PAYLOAD_TYPES = new Set<string>([
  'STORY_KEY',
  'STORY_DELETE',
  'STORY_VIEW',
  'STORY_REACTION',
  'CALL_INIT',
  'GHOST_SYNC',
  'COVER',
  'GROUP_KEY',
  'PROFILE_SYNC',
  'UNSEND',
  'reaction_remove',
  'SYSTEM_KEY_REQUEST',
  'TIMER',
  'poll_vote',
  'poll_terminate',
  'pin_message',
  'unpin_message',
  'group_system'
])

export function withPreview(msg: Message): Message {
  if (msg.poll) {
    return { ...msg, preview: `📊 ${msg.poll.question}` }
  }
  if (msg.content) {
    const contentToParse = msg.content.trim()
    if (contentToParse.startsWith('STORY_KEY:')) {
      return { ...msg, preview: '' }
    }

    if (contentToParse.startsWith('{')) {
      try {
        const payload = JSON.parse(contentToParse) as {
          type?: string
          emoji?: string
          text?: string
        }
        if (payload.type === 'reaction') {
          return { ...msg, preview: `Reacted ${payload.emoji || ''}` }
        }
        if (payload.type === 'edit' && typeof payload.text === 'string') {
          return { ...msg, preview: `✎ ${payload.text}`, content: payload.text, isEdited: true }
        }
        if (payload.type === 'poll') {
          const poll = parsePollCreatePayload(contentToParse)
          return { ...msg, preview: poll ? `📊 ${poll.question}` : '' }
        }
        if (payload.type && HIDDEN_PAYLOAD_TYPES.has(payload.type)) {
          return { ...msg, preview: '' }
        }
      } catch {}
    }

    return { ...msg, preview: msg.content }
  }

  if (msg.fileUrl) {
    if (msg.fileType?.startsWith('image/')) return { ...msg, preview: '📷 Image' }
    if (msg.fileType?.startsWith('video/')) return { ...msg, preview: '🎥 Video' }
    return { ...msg, preview: msg.fileName || 'File' }
  }

  return msg
}

export function isPreviewableMessage(msg: Message | null | undefined): boolean {
  if (!msg) return false
  if (msg.isDeletedLocal) return false
  if (msg.isGroupNotice) return false
  if (msg.isViewOnce) return true
  const preview = withPreview(msg).preview
  return typeof preview === 'string' && preview.length > 0
}

export function pickPreviewLastMessage(messages: readonly Message[]): Message | null {
  let best: Message | null = null
  for (const message of messages) {
    if (!isPreviewableMessage(message)) continue
    if (!best || compareMessagesByOrder(message, best) > 0) best = message
  }
  return best ? withPreview(best) : null
}
