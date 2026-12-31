// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { Message, PollState } from '@nyx/shared'
import { FiCheck, FiBarChart2 } from 'react-icons/fi'
import clsx from 'clsx'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '@store/auth'
import { useMessageStore } from '@store/message'
import { useModalStore } from '@store/modal'
import { resolvePseudonymToUserId } from '@lib/groupPseudonyms'
import { computePollResults } from '@lib/polls'

interface PollMessageProps {
  message: Message
  poll: PollState
  isOwn: boolean
}

export default function PollMessage({ message, poll, isOwn }: PollMessageProps) {
  const { t } = useTranslation('chat')
  const meId = useAuthStore((state) => state.user?.id)
  const selectedMessageIds = useMessageStore((state) => state.selectedMessageIds)
  const sendPollVote = useMessageStore((state) => state.sendPollVote)
  const sendPollTerminate = useMessageStore((state) => state.sendPollTerminate)
  const showConfirm = useModalStore((state) => state.showConfirm)

  const results = computePollResults(poll)
  const isSelectionMode = selectedMessageIds.length > 0
  const isPending = message.optimistic || String(message.id).startsWith('temp_')
  const canInteract = !poll.terminated && !isPending && !isSelectionMode

  const matchMe = (userId: string) =>
    !!meId && (userId === meId || resolvePseudonymToUserId(message.conversationId, userId) === meId)

  const myVote = poll.votes.find((vote) => matchMe(vote.userId))
  const mySelection = myVote?.optionIndexes ?? []
  const isAuthor =
    !!meId &&
    (poll.authorId === meId ||
      resolvePseudonymToUserId(message.conversationId, poll.authorId) === meId ||
      matchMe(message.senderId))
  const canEnd = isAuthor && !poll.terminated && !isPending

  const handleVote = (index: number) => {
    if (!canInteract || !meId) return
    let next: number[]
    if (poll.allowMultiple) {
      next = mySelection.includes(index)
        ? mySelection.filter((value) => value !== index)
        : [...mySelection, index]
    } else {
      next = mySelection.includes(index) ? [] : [index]
    }
    void sendPollVote(message.conversationId, message.id, next)
  }

  const handleEndPoll = () => {
    showConfirm(t('poll.end_confirm_title'), t('poll.end_confirm_desc'), () => {
      void sendPollTerminate(message.conversationId, message.id)
    })
  }

  return (
    <div className="min-w-[240px] max-w-full flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <FiBarChart2
          size={18}
          className={clsx('mt-0.5 flex-shrink-0', isOwn ? 'text-white/90' : 'text-accent')}
        />
        <div className="min-w-0">
          <p className="text-base font-bold break-words">{poll.question}</p>
          <p
            className={clsx(
              'text-2xs uppercase tracking-wider',
              isOwn ? 'text-white/70' : 'text-text-secondary'
            )}
          >
            {poll.terminated
              ? t('poll.ended')
              : poll.allowMultiple
                ? t('poll.multiple')
                : t('poll.single')}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        {poll.options.map((option, index) => {
          const result = results.options[index]
          const selected = mySelection.includes(index)
          const count = result?.count ?? 0
          const percentage = result?.percentage ?? 0
          return (
            <button
              key={index}
              type="button"
              disabled={!canInteract}
              onClick={(event) => {
                event.stopPropagation()
                handleVote(index)
              }}
              className={clsx(
                'relative w-full overflow-hidden rounded-xl border px-3 py-2 text-left transition-colors',
                isOwn ? 'border-white/20' : 'border-text-secondary/15',
                canInteract
                  ? isOwn
                    ? 'hover:bg-white/10 cursor-pointer'
                    : 'hover:bg-accent/5 cursor-pointer'
                  : 'cursor-default',
                selected && !poll.terminated ? (isOwn ? 'border-white/70' : 'border-accent') : ''
              )}
            >
              <span
                className={clsx(
                  'absolute inset-y-0 left-0 transition-[width] duration-300',
                  isOwn ? 'bg-white/15' : 'bg-accent/10'
                )}
                style={{ width: `${percentage}%` }}
                aria-hidden="true"
              />
              <span className="relative z-10 flex items-center gap-2 text-sm">
                <span
                  className={clsx(
                    'flex h-4 w-4 flex-shrink-0 items-center justify-center border',
                    poll.allowMultiple ? 'rounded' : 'rounded-full',
                    selected
                      ? isOwn
                        ? 'border-white bg-white/20'
                        : 'border-accent bg-accent'
                      : isOwn
                        ? 'border-white/50'
                        : 'border-text-secondary/50'
                  )}
                >
                  {selected && <FiCheck size={11} className="text-white" />}
                </span>
                <span className="flex-1 break-words">{option}</span>
                <span
                  className={clsx(
                    'flex-shrink-0 text-xs font-bold tabular-nums',
                    isOwn ? 'text-white/80' : 'text-text-secondary'
                  )}
                >
                  {count} · {percentage}%
                </span>
              </span>
            </button>
          )
        })}
      </div>

      <div
        className={clsx(
          'flex items-center justify-between gap-2 text-2xs font-medium',
          isOwn ? 'text-white/75' : 'text-text-secondary'
        )}
      >
        <span>{t('poll.votes', { count: results.totalVoters })}</span>
        {canEnd && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              handleEndPoll()
            }}
            className={clsx(
              'rounded-lg px-2 py-1 text-2xs font-bold uppercase tracking-wider transition-colors',
              isOwn
                ? 'bg-white/15 hover:bg-white/25 text-white'
                : 'bg-accent/10 hover:bg-accent/20 text-accent'
            )}
          >
            {t('poll.end_poll')}
          </button>
        )}
      </div>
    </div>
  )
}
