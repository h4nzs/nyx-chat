// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useModalStore } from '@store/modal'
import { useMessageStore } from '@store/message'
import { usePinnedMessagesStore } from '@store/pinnedMessages'
import {
  isPinExpired,
  MAX_PINNED_MESSAGES,
  PIN_DURATION_24_HOURS,
  PIN_DURATION_30_DAYS,
  PIN_DURATION_7_DAYS
} from '@lib/pinnedMessages'
import ModalBase from './ui/ModalBase'

const DURATION_OPTIONS: Array<{ id: string; seconds: number | null; labelKey: string }> = [
  { id: '24h', seconds: PIN_DURATION_24_HOURS, labelKey: 'pinned.duration_24h' },
  { id: '7d', seconds: PIN_DURATION_7_DAYS, labelKey: 'pinned.duration_7d' },
  { id: '30d', seconds: PIN_DURATION_30_DAYS, labelKey: 'pinned.duration_30d' },
  { id: 'forever', seconds: null, labelKey: 'pinned.duration_forever' }
]

export default function PinMessageDialog() {
  const { t } = useTranslation('chat')
  const target = useModalStore((s) => s.pinMessageTarget)
  const close = useModalStore((s) => s.closePinMessageDialog)
  const entries = usePinnedMessagesStore((s) =>
    target ? (s.byConversation[target.conversationId] ?? []) : []
  )
  const [duration, setDuration] = useState<number | null>(PIN_DURATION_7_DAYS)
  const [confirmedReplace, setConfirmedReplace] = useState(false)

  const targetKey = target ? `${target.conversationId}:${target.messageId}` : ''
  useEffect(() => {
    setDuration(PIN_DURATION_7_DAYS)
    setConfirmedReplace(false)
  }, [targetKey])

  useEffect(() => {
    if (!target) return
    void usePinnedMessagesStore.getState().hydrate()
  }, [target])

  if (!target) return null

  const now = Date.now()
  const activeCount = entries.filter((entry) => !isPinExpired(entry, now)).length
  const hasMaxPinnedMessages = activeCount >= MAX_PINNED_MESSAGES

  if (hasMaxPinnedMessages && !confirmedReplace) {
    return (
      <ModalBase
        isOpen
        onClose={close}
        title={t('pinned.replace_title')}
        testId="pin-message-replace-dialog"
        footer={
          <>
            <button
              type="button"
              onClick={close}
              className="px-4 py-2 rounded-lg bg-bg-surface text-text-primary shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all"
            >
              {t('pinned.cancel')}
            </button>
            <button
              type="button"
              autoFocus
              onClick={() => setConfirmedReplace(true)}
              className="px-4 py-2 rounded-lg bg-destructive text-destructive-foreground shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all"
            >
              {t('pinned.continue')}
            </button>
          </>
        }
      >
        <p className="text-text-secondary">{t('pinned.replace_desc')}</p>
      </ModalBase>
    )
  }

  const submit = () => {
    void useMessageStore
      .getState()
      .sendPinMessage(target.conversationId, target.messageId, duration)
    close()
  }

  return (
    <ModalBase
      isOpen
      onClose={close}
      title={t('pinned.pin_for')}
      testId="pin-message-dialog"
      footer={
        <>
          <button
            type="button"
            onClick={close}
            className="px-4 py-2 rounded-lg bg-bg-surface text-text-primary shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all"
          >
            {t('pinned.cancel')}
          </button>
          <button
            type="button"
            autoFocus
            onClick={submit}
            className="px-4 py-2 rounded-lg bg-accent text-white shadow-neumorphic-convex active:shadow-neumorphic-pressed transition-all"
          >
            {t('pinned.pin')}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-2" role="radiogroup" aria-label={t('pinned.pin_for')}>
        {DURATION_OPTIONS.map((option) => (
          <label
            key={option.id}
            className="flex items-center gap-3 rounded-xl border border-text-secondary/10 px-3 py-2 text-sm cursor-pointer hover:bg-black/5 dark:hover:bg-white/5"
          >
            <input
              type="radio"
              name="pin-duration"
              checked={duration === option.seconds}
              onChange={() => setDuration(option.seconds)}
              className="accent-accent"
            />
            {t(option.labelKey)}
          </label>
        ))}
      </div>
    </ModalBase>
  )
}
