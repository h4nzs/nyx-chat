// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useSystemStore } from '@store/systemStore'

export const BACKUP_LAST_EXPORT_KEY = 'nyx_backup_last_export_at'
export const BACKUP_FIRST_SEEN_KEY = 'nyx_backup_first_seen_at'
export const BACKUP_REMINDER_ALERT = 'backup_reminder'
export const BACKUP_REMINDER_INTERVAL_MS = 14 * 24 * 60 * 60 * 1000

function storedNumber(key: string): number | null {
  const raw = localStorage.getItem(key)
  if (!raw) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

export function recordBackupExport(now: number = Date.now()): void {
  localStorage.setItem(BACKUP_LAST_EXPORT_KEY, String(now))
  if (!localStorage.getItem(BACKUP_FIRST_SEEN_KEY)) {
    localStorage.setItem(BACKUP_FIRST_SEEN_KEY, String(now))
  }
}

export function backupReminderDue(now: number = Date.now()): boolean {
  const last = storedNumber(BACKUP_LAST_EXPORT_KEY)
  let firstSeen = storedNumber(BACKUP_FIRST_SEEN_KEY)
  if (firstSeen === null) {
    firstSeen = now
    localStorage.setItem(BACKUP_FIRST_SEEN_KEY, String(now))
  }
  const reference = last ?? firstSeen
  if (now - reference < BACKUP_REMINDER_INTERVAL_MS) return false
  const dismissed = localStorage.getItem(`nyx_dismissed_${BACKUP_REMINDER_ALERT}`)
  return dismissed !== new Date(now).toDateString()
}

export function showBackupReminderIfDue(
  now: number = Date.now(),
  text?: { message?: string; actionText?: string }
): boolean {
  if (useSystemStore.getState().banner.active) return false
  if (!backupReminderDue(now)) return false
  useSystemStore.getState().setBanner({
    active: true,
    type: 'warning',
    alertType: BACKUP_REMINDER_ALERT,
    message:
      text?.message ??
      'Your encrypted backup is overdue. Export a new .nyxbak copy from Settings → Data.',
    actionText: text?.actionText ?? 'Open Data',
    actionLink: '/settings'
  })
  return true
}
