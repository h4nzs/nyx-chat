// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const addTimerNotice = vi.fn(async () => {})

vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({ addTimerNotice, messages: {} }),
    subscribe: vi.fn(() => () => {})
  }
}))

vi.mock('../i18n', () => ({
  default: {
    t: (key: string, opts: Record<string, string> | string | undefined) => {
      if (typeof opts === 'string') return opts
      const vars = opts ?? {}
      if (key === 'chat:timer.set') {
        return `${vars.actor} set disappearing messages to ${vars.duration}.`
      }
      if (key === 'chat:timer.off') return `${vars.actor} turned off disappearing messages.`
      if (key === 'chat:timer.you') return 'You'
      if (key === 'chat:timer.someone') return 'Someone'
      return opts && typeof opts === 'object' && typeof opts.defaultValue === 'string'
        ? opts.defaultValue
        : key
    }
  }
}))

const { notifyTimerChange, timerNoticeText } = await import('../disappearingMessages')

beforeEach(() => addTimerNotice.mockClear())

describe('timer change notice', () => {
  it('shows a notice when the timer is turned on', async () => {
    await notifyTimerChange('c1', 3600)
    expect(addTimerNotice).toHaveBeenCalledWith('c1', 'You set disappearing messages to 1h.')
  })

  it('shows a notice when the timer is changed', async () => {
    await notifyTimerChange('c1', 60, 'Alice')
    expect(addTimerNotice).toHaveBeenCalledWith('c1', 'Alice set disappearing messages to 1m.')
  })

  it('shows a notice when the timer is turned off', async () => {
    await notifyTimerChange('c1', null)
    expect(addTimerNotice).toHaveBeenCalledWith('c1', 'You turned off disappearing messages.')
  })

  it('falls back to a generic actor when the sender name is missing', () => {
    expect(timerNoticeText(300)).toBe('Someone set disappearing messages to 5m.')
  })
})
