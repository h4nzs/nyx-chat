// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest'
import { formatTime, formatDate } from '../date'

describe('formatTime', () => {
  it('empty string → empty string', () => {
    expect(formatTime('')).toBe('')
  })
  it('ISO string → local HH:MM format', () => {
    const out = formatTime('2026-08-15T14:30:00.000Z')
    expect(typeof out).toBe('string')
    expect(out.length).toBeGreaterThan(0)
    expect(out).toMatch(/\d{1,2}:\d{2}/)
  })
})

describe('formatDate', () => {
  it('empty string → empty string', () => {
    expect(formatDate('')).toBe('')
  })
  it('ISO string → local date', () => {
    const out = formatDate('2026-08-15T00:00:00.000Z')
    expect(typeof out).toBe('string')
    expect(out.length).toBeGreaterThan(0)
  })
})
