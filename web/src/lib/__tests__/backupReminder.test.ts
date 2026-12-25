// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it } from 'vitest'
import {
  BACKUP_FIRST_SEEN_KEY,
  BACKUP_LAST_EXPORT_KEY,
  BACKUP_REMINDER_ALERT,
  BACKUP_REMINDER_INTERVAL_MS,
  backupReminderDue,
  recordBackupExport,
  showBackupReminderIfDue
} from '../backupReminder'
import { useSystemStore } from '@store/systemStore'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const OVERDUE = 15 * DAY

beforeEach(() => {
  localStorage.clear()
  useSystemStore.setState({ banner: { active: false, message: '', type: 'info' } })
})

describe('backupReminder', () => {
  it('starts the clock on first check and is not due for 14 days', () => {
    const now = 1_800_000_000_000
    expect(backupReminderDue(now)).toBe(false)
    expect(localStorage.getItem(BACKUP_FIRST_SEEN_KEY)).toBe(String(now))
    expect(backupReminderDue(now + BACKUP_REMINDER_INTERVAL_MS - 1)).toBe(false)
    expect(backupReminderDue(now + BACKUP_REMINDER_INTERVAL_MS)).toBe(true)
  })

  it('resets the timer after an export', () => {
    const now = 1_800_000_000_000
    localStorage.setItem(BACKUP_FIRST_SEEN_KEY, String(now - OVERDUE))
    expect(backupReminderDue(now)).toBe(true)
    recordBackupExport(now)
    expect(localStorage.getItem(BACKUP_LAST_EXPORT_KEY)).toBe(String(now))
    expect(backupReminderDue(now + DAY)).toBe(false)
  })

  it('shows once per day when an alert is dismissed', () => {
    const now = 1_800_000_000_000
    localStorage.setItem(BACKUP_FIRST_SEEN_KEY, String(now - OVERDUE))
    expect(showBackupReminderIfDue(now)).toBe(true)
    const banner = useSystemStore.getState().banner
    expect(banner.active).toBe(true)
    expect(banner.alertType).toBe(BACKUP_REMINDER_ALERT)
    expect(banner.actionLink).toBe('/settings')

    useSystemStore.setState({ banner: { active: false, message: '', type: 'info' } })
    localStorage.setItem(`nyx_dismissed_${BACKUP_REMINDER_ALERT}`, new Date(now).toDateString())
    expect(showBackupReminderIfDue(now)).toBe(false)
    expect(showBackupReminderIfDue(now + 24 * 60 * 60 * 1000)).toBe(true)
  })
})
