// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslation } from 'react-i18next'
import { FiX } from 'react-icons/fi'
import type { Message } from '@nyx/shared'
import { usePinnedMessages } from '@hooks/usePinnedMessages'
import { useMessageStore } from '@store/message'
import ModalBase from './ui/ModalBase'
import PinnedMessageSummary from './PinnedMessageSummary'

interface PinnedMessagesPanelProps {
  conversationId: string
  messages: readonly Message[]
  canPin: boolean
  onJump: (messageId: string) => void
  onClose: () => void
}

export default function PinnedMessagesPanel({
  conversationId,
  messages,
  canPin,
  onJump,
  onClose
}: PinnedMessagesPanelProps) {
  const { t } = useTranslation('chat')
  const pins = usePinnedMessages(conversationId, messages)

  const unpinAll = () => {
    for (const pin of pins) {
      void useMessageStore.getState().sendUnpinMessage(conversationId, pin.messageId)
    }
  }

  return (
    <ModalBase
      isOpen
      onClose={onClose}
      title={t('pinned.title')}
      testId="pinned-messages-panel"
      footer={
        <>
          {canPin && pins.length > 0 && (
            <button
              type="button"
              onClick={unpinAll}
              className="px-4 py-2 rounded-lg bg-red-500/10 text-red-500 hover:bg-red-500/20 transition-colors"
            >
              {t('pinned.unpin_all')}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-bg-surface text-text-primary shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all"
          >
            {t('pinned.close')}
          </button>
        </>
      }
    >
      {pins.length === 0 ? (
        <p className="text-sm text-text-secondary py-6 text-center">{t('pinned.empty')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {pins.map((pin) => (
            <div
              key={pin.messageId}
              className="flex items-center gap-2 rounded-xl border border-text-secondary/10 bg-bg-surface/60 p-2"
            >
              <button
                type="button"
                onClick={() => {
                  onJump(pin.messageId)
                  onClose()
                }}
                className="flex min-w-0 flex-1 items-center rounded-lg p-1 hover:bg-black/5 dark:hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PinnedMessageSummary pin={pin} />
              </button>
              {canPin && (
                <button
                  type="button"
                  onClick={() =>
                    void useMessageStore.getState().sendUnpinMessage(conversationId, pin.messageId)
                  }
                  aria-label={t('pinned.unpin')}
                  title={t('pinned.unpin')}
                  className="shrink-0 p-1.5 rounded-full text-text-secondary hover:text-red-500 hover:bg-red-500/10"
                >
                  <FiX size={16} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </ModalBase>
  )
}
