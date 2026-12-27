// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LOG_BUFFER_LIMIT,
  clearRecentLogs,
  createLogger,
  getRecentLogs,
  timeAndLogIfTooLong
} from '@lib/logger'

describe('logger', () => {
  beforeEach(() => {
    clearRecentLogs()
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('prefixes console output with the subsystem and stores entries', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = createLogger('Vault')

    log.error('persist failed', new Error('disk full'))

    expect(error).toHaveBeenCalledWith('[Vault]', expect.stringContaining('disk full'))
    expect(getRecentLogs()).toHaveLength(1)
    expect(getRecentLogs()[0]).toMatchObject({ level: 'error', subsystem: 'Vault' })
  })

  it('redacts secrets and long tokens before logging', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = createLogger('Crypto')
    const token = 'A'.repeat(64)

    log.warn({ token })

    const [, message] = warn.mock.calls[0] as [string, string]
    expect(message).not.toContain(token)
    expect(message).toContain('[REDACTED_OBJECT]')
  })

  it('caps the in-memory log buffer', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const log = createLogger('Buffer')

    for (let i = 0; i < LOG_BUFFER_LIMIT + 5; i += 1) log.info(`line-${i}`)

    const logs = getRecentLogs()
    expect(logs).toHaveLength(LOG_BUFFER_LIMIT)
    expect(logs[0]?.message).toBe('line-5')
    expect(logs.at(-1)?.message).toBe(`line-${LOG_BUFFER_LIMIT + 4}`)
  })

  it('keeps debug output hidden unless localStorage enables the subsystem', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const log = createLogger('Transport')

    log.debug('hidden')
    expect(debug).not.toHaveBeenCalled()

    localStorage.setItem('nyx:debug', 'Trans*,Other')
    log.debug('visible')
    expect(debug).toHaveBeenCalledWith('[Transport]', 'visible')
  })

  it('logs slow work with a timing line and returns the result', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1300)

    const result = await timeAndLogIfTooLong(200, 'decrypt-batch', async () => 42)

    expect(result).toBe(42)
    expect(info).toHaveBeenCalledWith('[perf]', expect.stringContaining('decrypt-batch'))
    expect(info).toHaveBeenCalledWith('[perf]', expect.stringContaining('300ms'))
  })

  it('does not log work that finishes within the threshold', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1050)

    await timeAndLogIfTooLong(200, 'fast-op', async () => undefined)

    expect(info).not.toHaveBeenCalled()
  })
})
