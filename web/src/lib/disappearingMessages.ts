// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useMessageStore } from '@store/message'
import i18n from '../i18n'

export const TIMER_OPTIONS: Array<{ label: string; value: number | null }> = [
  { label: 'Off', value: null },
  { label: '30s', value: 30 },
  { label: '5m', value: 300 },
  { label: '1h', value: 3600 },
  { label: '8h', value: 28800 },
  { label: '1d', value: 86400 },
  { label: '1w', value: 604800 },
  { label: '2w', value: 1209600 }
]

export function formatTimerDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`
  if (seconds < 604800) return `${Math.round(seconds / 86400)}d`
  return `${Math.round(seconds / 604800)}w`
}

export function timerNoticeText(seconds: number | null, actor?: string): string {
  const name = actor && actor.length > 0 ? actor : i18n.t('chat:timer.someone', 'Someone')
  if (!seconds) {
    return i18n.t('chat:timer.off', {
      actor: name,
      defaultValue: '{{actor}} turned off disappearing messages.'
    })
  }
  return i18n.t('chat:timer.set', {
    actor: name,
    duration: formatTimerDuration(seconds),
    defaultValue: '{{actor}} set disappearing messages to {{duration}}.'
  })
}

export function selfTimerActor(): string {
  return i18n.t('chat:timer.you', 'You')
}

export function notifyTimerChange(
  conversationId: string,
  seconds: number | null,
  actor?: string
): Promise<void> {
  const content = timerNoticeText(seconds, actor ?? selfTimerActor())
  return useMessageStore.getState().addTimerNotice(conversationId, content)
}

let started = false
let sweepTimer: ReturnType<typeof setTimeout> | undefined

function scheduleNext(state: ReturnType<typeof useMessageStore.getState>): void {
  if (sweepTimer) {
    clearTimeout(sweepTimer)
    sweepTimer = undefined
  }
  let earliest = Number.POSITIVE_INFINITY
  for (const list of Object.values(state.messages)) {
    for (const m of list) {
      if (!m.autoDelete || !m.expiresAt || m.isDeletedLocal) continue
      const at = Date.parse(m.expiresAt)
      if (Number.isFinite(at) && at < earliest) earliest = at
    }
  }
  if (!Number.isFinite(earliest)) return
  sweepTimer = setTimeout(
    () => {
      sweepTimer = undefined
      const now = Date.now()
      const current = useMessageStore.getState()
      for (const [conversationId, list] of Object.entries(current.messages)) {
        for (const m of list) {
          if (!m.autoDelete || !m.expiresAt || m.isDeletedLocal) continue
          const at = Date.parse(m.expiresAt)
          if (Number.isFinite(at) && at <= now) current.expireMessage(conversationId, m.id)
        }
      }
      scheduleNext(useMessageStore.getState())
    },
    Math.max(0, earliest - Date.now()) + 25
  )
}

export function startDisappearingScheduler(): void {
  if (started) return
  started = true
  useMessageStore.subscribe((state) => scheduleNext(state))
  scheduleNext(useMessageStore.getState())
}
