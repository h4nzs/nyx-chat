// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslation } from 'react-i18next'
import { useAuthStore } from '@store/auth'
import { useUserProfile } from '@hooks/useUserProfile'
import { pinnedMessagePreviewText } from '@lib/pinnedMessages'
import { resolvePseudonymToUserId } from '@lib/groupPseudonyms'
import type { ResolvedPinnedMessage } from '@hooks/usePinnedMessages'

export default function PinnedMessageSummary({ pin }: { pin: ResolvedPinnedMessage }) {
  const { t } = useTranslation('chat')
  const meId = useAuthStore((s) => s.user?.id)
  const message = pin.message
  const sender = message?.sender as
    | { id?: string; name?: string; encryptedProfile?: string | null }
    | undefined
  const rawSenderId = String(message?.senderId ?? pin.pinnedBy)
  const senderId = message
    ? (resolvePseudonymToUserId(message.conversationId, rawSenderId) ?? rawSenderId)
    : rawSenderId
  const profileId = sender?.id ?? senderId
  const isMe =
    !!meId &&
    (senderId === String(meId) || rawSenderId === String(meId) || profileId === String(meId))
  const profile = useUserProfile(
    message
      ? { id: profileId, encryptedProfile: sender?.encryptedProfile ?? null }
      : { id: pin.pinnedBy }
  )
  const title = isMe ? t('pinned.you') : profile.name || sender?.name || t('pinned.someone')
  const preview = pinnedMessagePreviewText(message, t)

  return (
    <span className="min-w-0 flex-1 text-left">
      <span className="block truncate text-2xs font-bold uppercase tracking-wide text-text-secondary">
        {title}
      </span>
      <span className="block truncate text-sm text-text-primary">{preview}</span>
    </span>
  )
}
