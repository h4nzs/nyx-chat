// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FiBookmark, FiChevronDown, FiChevronUp, FiList, FiX } from 'react-icons/fi'
import type { Message } from '@nyx/shared'
import { usePinnedMessages } from '@hooks/usePinnedMessages'
import { useMessageStore } from '@store/message'
import PinnedMessageSummary from './PinnedMessageSummary'

interface PinnedMessagesBarProps {
  conversationId: string
  messages: readonly Message[]
  canPin: boolean
  onJump: (messageId: string) => void
  onOpenAll: () => void
}

export default function PinnedMessagesBar({
  conversationId,
  messages,
  canPin,
  onJump,
  onOpenAll
}: PinnedMessagesBarProps) {
  const { t } = useTranslation('chat')
  const pins = usePinnedMessages(conversationId, messages)
  const [currentId, setCurrentId] = useState<string | null>(null)

  useEffect(() => {
    if (pins.length === 0) {
      if (currentId !== null) setCurrentId(null)
      return
    }
    if (!currentId || !pins.some((pin) => pin.messageId === currentId)) {
      setCurrentId(pins[pins.length - 1]!.messageId)
    }
  }, [pins, currentId])

  if (pins.length === 0) return null

  const foundIndex = currentId ? pins.findIndex((pin) => pin.messageId === currentId) : -1
  const currentIndex = foundIndex >= 0 ? foundIndex : pins.length - 1
  const current = pins[currentIndex] ?? pins[pins.length - 1]!

  const move = (delta: number) => {
    if (pins.length < 2) return
    const next = pins[(currentIndex + delta + pins.length) % pins.length]
    if (next) setCurrentId(next.messageId)
  }

  return (
    <div
      role="region"
      aria-label={t('pinned.bar_label', { count: pins.length })}
      className="flex items-center gap-2 border-b border-text-secondary/10 bg-bg-surface/70 px-3 py-2 z-20"
    >
      <FiBookmark size={16} className="shrink-0 text-accent" aria-hidden />
      <button
        type="button"
        onClick={() => onJump(current.messageId)}
        className="flex min-w-0 flex-1 items-center hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-lg"
        title={t('pinned.jump')}
      >
        <PinnedMessageSummary pin={current} />
      </button>
      {pins.length > 1 && (
        <span
          className="shrink-0 text-2xs text-text-secondary tabular-nums"
          aria-label={t('pinned.count_label', { index: currentIndex + 1, count: pins.length })}
        >
          {currentIndex + 1}/{pins.length}
        </span>
      )}
      {pins.length > 1 && (
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={() => move(-1)}
            aria-label={t('pinned.previous')}
            className="p-1.5 rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/5"
          >
            <FiChevronUp size={16} />
          </button>
          <button
            type="button"
            onClick={() => move(1)}
            aria-label={t('pinned.next')}
            className="p-1.5 rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/5"
          >
            <FiChevronDown size={16} />
          </button>
        </div>
      )}
      <button
        type="button"
        onClick={onOpenAll}
        aria-label={t('pinned.see_all')}
        title={t('pinned.see_all')}
        className="shrink-0 p-1.5 rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/5"
      >
        <FiList size={16} />
      </button>
      {canPin && (
        <button
          type="button"
          onClick={() =>
            void useMessageStore.getState().sendUnpinMessage(conversationId, current.messageId)
          }
          aria-label={t('pinned.unpin')}
          title={t('pinned.unpin')}
          className="shrink-0 p-1.5 rounded-full text-text-secondary hover:text-red-500 hover:bg-red-500/10"
        >
          <FiX size={16} />
        </button>
      )}
    </div>
  )
}
