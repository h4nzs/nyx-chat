// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message } from '@nyx/shared'
import { asMessageId, asUserId, asConversationId } from '@nyx/shared'
import {
  isReactionPayload,
  isEditPayload,
  isSilentPayload,
  isStoryReplyPayload,
  type SilentPayload
} from '@utils/typeGuards'
import { handleStoryControlMessage } from '@lib/storyInbox'
import {
  canSenderPinMessages,
  getGroupMembers,
  resolvePseudonymToUserId
} from '@lib/groupPseudonyms'
import { canSenderSendMessages } from '@lib/groupPermissions'
import {
  groupSystemNoticeText,
  isAuthorizedGroupSystemEvent,
  parseGroupSystemPayload
} from '@lib/groupSystemMessages'
import { usePinnedMessagesStore } from '@store/pinnedMessages'
import { parsePinMessagePayload, parseUnpinMessagePayload, pinExpiresAt } from '@lib/pinnedMessages'
import {
  applyPollTerminate,
  applyPollVote,
  createPollState,
  parsePollCreatePayload,
  parsePollTerminatePayload,
  parsePollVotePayload
} from '@lib/polls'

// History replay must keep delivery order: DELETE/VIEW after KEY, never before.
let storyControlChain: Promise<void> = Promise.resolve()
let pinControlChain: Promise<void> = Promise.resolve()
import { compareMessagesByOrder } from '@utils/messageOrder'
import { captureAndLog } from '@utils/feedback'
import { createLogger } from './logger'

const logger = createLogger('lib/messageParsing')

export function parseReaction(
  content: string | null | undefined
): { targetMessageId: string; emoji: string } | null {
  if (!content) return null
  try {
    const trimmed = content.trim()
    if (!trimmed.startsWith('{') || !trimmed.includes('"type":"reaction"')) return null

    const parsed = JSON.parse(trimmed)
    if (isReactionPayload(parsed)) {
      return { targetMessageId: parsed.targetMessageId, emoji: parsed.emoji }
    }
  } catch (_e) {}
  return null
}

export function parseEdit(
  content: string | null | undefined
): { targetMessageId: string; text: string } | null {
  if (!content) return null
  try {
    const trimmed = content.trim()
    if (!trimmed.startsWith('{') || !trimmed.includes('"type":"edit"')) return null
    const parsed = JSON.parse(trimmed)
    if (isEditPayload(parsed)) {
      return { targetMessageId: parsed.targetMessageId, text: parsed.text }
    }
  } catch (_e) {}
  return null
}

export function parseSilent(content: string | null | undefined): SilentPayload | null {
  if (!content) return null
  try {
    let trimmed = content.trim()
    if (trimmed.startsWith('STORY_KEY:')) {
      trimmed = trimmed.replace('STORY_KEY:', '')
    }
    if (!trimmed.startsWith('{')) return null
    const parsed = JSON.parse(trimmed)

    if (isStoryReplyPayload(parsed)) {
      return null
    }
    if (isSilentPayload(parsed)) {
      return parsed
    }
  } catch (_e) {}
  return null
}

export function processMessagesAndReactions(
  decryptedItems: Message[],
  existingMessages: Message[] = []
) {
  const chatMessages: Message[] = []

  interface ReactionPayload {
    id: string
    messageId: string
    emoji: string
    userId: string
    createdAt: string
    user?: unknown
    isMessage: boolean
  }
  const reactions: ReactionPayload[] = []

  interface EditPayload {
    targetMessageId: string
    text: string
    timestamp: number
  }
  const edits: EditPayload[] = []

  const unsends: {
    targetMessageId: string
    senderId: string
    createdAt: string
    conversationId: string
  }[] = []
  const reactionRemoves: { targetMessageId: string; emoji: string; senderId: string }[] = []
  const pollEvents: Array<{
    kind: 'vote' | 'terminate'
    targetMessageId: string
    senderId: string
    optionIndexes?: number[]
    voteCount?: number
    timestamp: number
  }> = []
  const pinEvents: Array<{
    kind: 'pin' | 'unpin'
    targetMessageId: string
    senderId: string
    conversationId: string
    pinnedAt?: number
    pinDurationSeconds?: number | null
    timestamp: number
  }> = []

  for (const msg of decryptedItems) {
    const reactionPayload = parseReaction(msg.content)
    const editPayload = parseEdit(msg.content)
    const silentPayload = parseSilent(msg.content)

    const preciseSentAt =
      typeof msg.sentAt === 'number' ? new Date(msg.sentAt).toISOString() : msg.createdAt

    if (reactionPayload) {
      reactions.push({
        id: msg.id,
        messageId: reactionPayload.targetMessageId,
        emoji: reactionPayload.emoji,
        userId: msg.senderId,
        createdAt: preciseSentAt,
        user: msg.sender,
        isMessage: true
      })
    } else if (editPayload) {
      edits.push({
        targetMessageId: editPayload.targetMessageId,
        text: editPayload.text,
        timestamp: new Date(preciseSentAt).getTime()
      })
    } else {
      if (silentPayload) {
        if (
          silentPayload.type === 'STORY_KEY' ||
          silentPayload.type === 'STORY_DELETE' ||
          silentPayload.type === 'STORY_VIEW' ||
          silentPayload.type === 'STORY_REACTION'
        ) {
          storyControlChain = storyControlChain
            .then(async () => {
              await handleStoryControlMessage({
                conversationId: String(msg.conversationId),
                senderId: String(msg.senderId),
                createdAt: msg.createdAt,
                payload: silentPayload
              })
            })
            .catch((e) => logger.error('Failed to apply story control from history', e))
          continue
        }

        if (
          silentPayload.type === 'reaction_remove' &&
          silentPayload.targetMessageId &&
          silentPayload.emoji
        ) {
          reactionRemoves.push({
            targetMessageId: silentPayload.targetMessageId,
            emoji: silentPayload.emoji,
            senderId: msg.senderId
          })
          continue
        }

        if (silentPayload.type === 'group_system') {
          const event = parseGroupSystemPayload(msg.content)
          if (
            event &&
            isAuthorizedGroupSystemEvent(String(msg.conversationId), String(msg.senderId), event)
          ) {
            const resolvedSender =
              resolvePseudonymToUserId(String(msg.conversationId), String(msg.senderId)) ??
              String(msg.senderId)
            const notice: Message = {
              id: asMessageId(`group_notice_${event.id}`),
              type: 'SYSTEM',
              isGroupNotice: true,
              conversationId: asConversationId(String(msg.conversationId)),
              content: groupSystemNoticeText(
                event,
                resolvedSender,
                String(msg.conversationId),
                msg.sender?.name
              ),
              createdAt: preciseSentAt,
              senderId: asUserId('system'),
              reactions: []
            }
            chatMessages.push(notice)
            import('@lib/shadowVaultDb')
              .then((m) => m.shadowVault.upsertMessages([notice]))
              .catch(captureAndLog)
          }
          continue
        }

        if (silentPayload.type === 'TIMER') {
          const raw = silentPayload.expireTimer
          const seconds =
            typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
          void import('@lib/groupPseudonyms')
            .then(async ({ canSenderChangeTimer }) => {
              if (!canSenderChangeTimer(String(msg.conversationId), String(msg.senderId))) return
              const mod = await import('@store/conversation')
              const conv = mod.useConversationStore
                .getState()
                .conversations.find((c) => c.id === String(msg.conversationId))
              if ((conv?.expireTimer ?? null) === seconds) return
              await mod.useConversationStore
                .getState()
                .setConversationTimer(String(msg.conversationId), seconds, { broadcast: false })
              const { notifyTimerChange } = await import('@lib/disappearingMessages')
              await notifyTimerChange(String(msg.conversationId), seconds, msg.sender?.name)
            })
            .catch(() => {})
          continue
        }

        if (silentPayload.type === 'UNSEND' && silentPayload.targetMessageId) {
          unsends.push({
            targetMessageId: silentPayload.targetMessageId,
            senderId: msg.senderId,
            createdAt: preciseSentAt,
            conversationId: msg.conversationId
          })
          continue
        }

        if (silentPayload.type === 'poll_vote') {
          const votePayload = parsePollVotePayload(msg.content)
          if (votePayload) {
            pollEvents.push({
              kind: 'vote',
              targetMessageId: votePayload.targetMessageId,
              senderId:
                resolvePseudonymToUserId(String(msg.conversationId), String(msg.senderId)) ??
                String(msg.senderId),
              optionIndexes: votePayload.optionIndexes,
              voteCount: votePayload.voteCount,
              timestamp: new Date(preciseSentAt).getTime()
            })
          }
          continue
        }

        if (silentPayload.type === 'poll_terminate') {
          const terminatePayload = parsePollTerminatePayload(msg.content)
          if (terminatePayload) {
            pollEvents.push({
              kind: 'terminate',
              targetMessageId: terminatePayload.targetMessageId,
              senderId:
                resolvePseudonymToUserId(String(msg.conversationId), String(msg.senderId)) ??
                String(msg.senderId),
              timestamp: new Date(preciseSentAt).getTime()
            })
          }
          continue
        }

        if (silentPayload.type === 'pin_message') {
          const pinPayload = parsePinMessagePayload(msg.content)
          if (pinPayload) {
            pinEvents.push({
              kind: 'pin',
              targetMessageId: pinPayload.targetMessageId,
              senderId: String(msg.senderId),
              conversationId: String(msg.conversationId),
              pinnedAt: pinPayload.pinnedAt,
              pinDurationSeconds: pinPayload.pinDurationSeconds,
              timestamp: new Date(preciseSentAt).getTime()
            })
          }
          continue
        }

        if (silentPayload.type === 'unpin_message') {
          const unpinPayload = parseUnpinMessagePayload(msg.content)
          if (unpinPayload) {
            pinEvents.push({
              kind: 'unpin',
              targetMessageId: unpinPayload.targetMessageId,
              senderId: String(msg.senderId),
              conversationId: String(msg.conversationId),
              timestamp: new Date(preciseSentAt).getTime()
            })
          }
          continue
        }

        continue
      }
      if (!msg.poll) {
        const pollPayload = parsePollCreatePayload(msg.content)
        if (pollPayload) {
          const authorId =
            resolvePseudonymToUserId(String(msg.conversationId), String(msg.senderId)) ??
            String(msg.senderId)
          msg.poll = createPollState(pollPayload, authorId)
        }
      }
      if (msg.type !== 'SYSTEM' && !msg.isGroupNotice) {
        const conversationId = String(msg.conversationId)
        const senderId = String(msg.senderId)
        const resolvedSender = resolvePseudonymToUserId(conversationId, senderId)
        const knownSender =
          resolvedSender !== undefined ||
          getGroupMembers(conversationId)?.some((m) => m.userId === senderId) === true
        if (knownSender && !canSenderSendMessages(conversationId, senderId)) continue
      }
      chatMessages.push(msg)
    }
  }

  const messageMap = new Map([...existingMessages, ...chatMessages].map((m) => [m.id, m]))

  const reactionActionMap = new Map<string, { action: 'add' | 'remove'; ts: number }>()

  for (const msg of messageMap.values()) {
    for (const r of msg.reactions || []) {
      const key = `${msg.id}|${r.userId}|${r.emoji}`
      const rObj = r as { createdAt?: string | Date }
      reactionActionMap.set(key, {
        action: 'add',
        ts: rObj.createdAt ? new Date(rObj.createdAt).getTime() : Date.now()
      })
    }
  }

  for (const reaction of reactions) {
    const key = `${reaction.messageId}|${reaction.userId}|${reaction.emoji}`
    const rObj = reaction as { createdAt?: string | Date }
    const eventTs = rObj.createdAt ? new Date(rObj.createdAt).getTime() : Date.now()
    const existing = reactionActionMap.get(key)
    if (!existing || eventTs >= existing.ts) {
      reactionActionMap.set(key, { action: 'add', ts: eventTs })
    }
  }

  for (const rr of reactionRemoves) {
    const key = `${rr.targetMessageId}|${rr.senderId}|${rr.emoji}`
    const rrObj = rr as { createdAt?: string | Date }
    const eventTs = rrObj.createdAt ? new Date(rrObj.createdAt).getTime() : Date.now()
    const existing = reactionActionMap.get(key)
    if (!existing || eventTs >= existing.ts) {
      reactionActionMap.set(key, { action: 'remove', ts: eventTs })
    }
  }

  for (const msg of messageMap.values()) {
    const finalReactions: Message['reactions'] = []
    for (const r of msg.reactions || []) {
      const key = `${msg.id}|${r.userId}|${r.emoji}`
      if (reactionActionMap.get(key)?.action === 'add') {
        finalReactions.push(r)
      }
    }
    msg.reactions = finalReactions
  }

  for (const reaction of reactions) {
    const target = messageMap.get(asMessageId(reaction.messageId))
    if (target) {
      const key = `${reaction.messageId}|${reaction.userId}|${reaction.emoji}`
      if (
        reactionActionMap.get(key)?.action === 'add' &&
        !target.reactions?.some((r) => r.id === reaction.id)
      ) {
        target.reactions = [
          ...(target.reactions || []),
          { ...reaction, userId: asUserId(reaction.userId) }
        ]
      }
    }
  }

  pollEvents.sort((a, b) => a.timestamp - b.timestamp)
  for (const event of pollEvents) {
    const target = messageMap.get(asMessageId(event.targetMessageId))
    if (!target?.poll) continue
    const nextPoll =
      event.kind === 'vote'
        ? applyPollVote(target.poll, event.senderId, {
            userId: event.senderId,
            optionIndexes: event.optionIndexes ?? [],
            voteCount: event.voteCount ?? 0
          })
        : applyPollTerminate(target.poll, event.senderId)
    if (nextPoll !== target.poll) target.poll = nextPoll
  }

  pinEvents.sort((a, b) => a.timestamp - b.timestamp)
  for (const event of pinEvents) {
    if (!canSenderPinMessages(event.conversationId, event.senderId)) continue
    const canonicalSender =
      resolvePseudonymToUserId(event.conversationId, event.senderId) ?? event.senderId
    pinControlChain = pinControlChain
      .then(async () => {
        const store = usePinnedMessagesStore.getState()
        if (event.kind === 'unpin') {
          await store.unpin(event.conversationId, event.targetMessageId)
          return
        }
        if (event.pinnedAt === undefined || event.pinDurationSeconds === undefined) return
        const targetId = asMessageId(event.targetMessageId)
        let target = messageMap.get(targetId)
        if (!target) {
          const { shadowVault } = await import('@lib/shadowVaultDb')
          target = (await shadowVault.getMessage(String(targetId)).catch(() => null)) ?? undefined
        }
        if (!target || target.isDeletedLocal || target.deletedAt) return
        const existing = store.byConversation[event.conversationId]?.find(
          (entry) => entry.messageId === event.targetMessageId
        )
        if (existing && existing.pinnedAt >= event.pinnedAt) return
        await store.applyPin(event.conversationId, {
          messageId: event.targetMessageId,
          pinnedAt: event.pinnedAt,
          expiresAt: pinExpiresAt(event.pinnedAt, event.pinDurationSeconds),
          pinnedBy: canonicalSender
        })
      })
      .catch((e) => logger.warn('Failed to apply pin control from history:', e))
  }

  edits.sort((a, b) => a.timestamp - b.timestamp)
  for (const edit of edits) {
    const target = messageMap.get(asMessageId(edit.targetMessageId))
    if (target) {
      target.content = edit.text
      target.isEdited = true
    }
  }

  for (const un of unsends) {
    const targetId = asMessageId(un.targetMessageId)
    const target = messageMap.get(targetId)
    pinControlChain = pinControlChain
      .then(async () => {
        if (target) {
          if (target.senderId === un.senderId) {
            await usePinnedMessagesStore.getState().unpin(un.conversationId, un.targetMessageId)
          }
          return
        }
        const { shadowVault } = await import('@lib/shadowVaultDb')
        const stored = await shadowVault.getMessage(String(targetId)).catch(() => null)
        if (stored?.senderId === un.senderId) {
          await usePinnedMessagesStore.getState().unpin(un.conversationId, un.targetMessageId)
        }
      })
      .catch((e) => logger.warn('Failed to remove pin for unsent message:', e))

    if (target && target.senderId === un.senderId) {
      target.content = null
      target.fileUrl = undefined
      target.fileKey = undefined
      target.fileName = undefined
      target.fileType = undefined
      target.fileSize = undefined
      target.duration = undefined
      target.isBlindAttachment = false
      target.isDeletedLocal = true
      target.reactions = []
      target.poll = undefined
    } else if (!target) {
      import('@lib/shadowVaultDb')
        .then((m) =>
          m.shadowVault.upsertMessages([
            {
              id: targetId,
              conversationId: asConversationId(un.conversationId),
              isDeletedLocal: true,
              content: null,
              fileUrl: undefined,
              fileKey: undefined,
              fileName: undefined,
              fileType: undefined,
              fileSize: undefined,
              duration: undefined,
              isBlindAttachment: false,
              createdAt: un.createdAt,
              senderId: asUserId(un.senderId)
            } as Message
          ])
        )
        .catch(captureAndLog)
    }
  }

  return Array.from(messageMap.values()).sort(compareMessagesByOrder)
}
