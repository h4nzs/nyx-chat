// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { sanitizeErrorLog } from '../utils/logSanitize'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  time: number
  level: LogLevel
  subsystem: string
  message: string
}

export interface Logger {
  debug: (...args: unknown[]) => void
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
}

export const LOG_BUFFER_LIMIT = 200
const DEBUG_STORAGE_KEY = 'nyx:debug'

const buffer: LogEntry[] = []

function stringifyArg(arg: unknown): string {
  if (arg === '') return ''
  if (arg instanceof Error || typeof arg === 'string') return sanitizeErrorLog(arg)
  if (arg === null || typeof arg !== 'object') return sanitizeErrorLog(String(arg))
  try {
    return sanitizeErrorLog(JSON.stringify(arg))
  } catch {
    return '[UNSERIALIZABLE]'
  }
}

function matchesPattern(pattern: string, subsystem: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(subsystem)
}

function debugPatterns(): string[] | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(DEBUG_STORAGE_KEY)
    if (!raw) return null
    const patterns = raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    return patterns.length > 0 ? patterns : null
  } catch {
    return null
  }
}

export function isDebugEnabled(subsystem: string): boolean {
  const patterns = debugPatterns()
  if (!patterns) return Boolean(import.meta.env.DEV) && !import.meta.env.TEST
  return patterns.some((pattern) => matchesPattern(pattern, subsystem))
}

function write(level: LogLevel, subsystem: string, args: unknown[]): void {
  const message = args.map(stringifyArg).join(' ')
  buffer.push({ time: Date.now(), level, subsystem, message })
  if (buffer.length > LOG_BUFFER_LIMIT) buffer.shift()

  if (level === 'debug' && !isDebugEnabled(subsystem)) return

  const line = `[${subsystem}]`
  if (level === 'debug') console.debug(line, message)
  else if (level === 'info') console.info(line, message)
  else if (level === 'warn') console.warn(line, message)
  else console.error(line, message)
}

export function createLogger(subsystem: string): Logger {
  return {
    debug: (...args) => write('debug', subsystem, args),
    info: (...args) => write('info', subsystem, args),
    warn: (...args) => write('warn', subsystem, args),
    error: (...args) => write('error', subsystem, args)
  }
}

export function getRecentLogs(): readonly LogEntry[] {
  return buffer.slice()
}

export function clearRecentLogs(): void {
  buffer.length = 0
}

const perfLog = createLogger('perf')

export async function timeAndLogIfTooLong<T>(
  thresholdMs: number,
  label: string,
  work: () => Promise<T>
): Promise<T> {
  const start = Date.now()
  try {
    return await work()
  } finally {
    const duration = Date.now() - start
    if (duration > thresholdMs) perfLog.info(`${label} took ${duration}ms`)
  }
}
