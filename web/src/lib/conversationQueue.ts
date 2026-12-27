// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createLogger } from './logger'

const logger = createLogger('lib/conversationQueue')
const tails = new Map<string, Promise<void>>()
const pendingCounts = new Map<string, number>()

export const CONVERSATION_JOB_TIMEOUT_MS = 2 * 60_000

function runWithTimeout<T>(
  conversationId: string,
  name: string,
  fn: () => Promise<T> | T,
  timeoutMs: number
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      logger.error(
        `[Queue] Job ${name} for ${conversationId} timed out after ${timeoutMs}ms; releasing the queue.`
      )
      reject(new Error(`CONVERSATION_JOB_TIMEOUT:${name}`))
    }, timeoutMs)
    Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        }
      )
  })
}

export function enqueueConversationJob<T>(
  conversationId: string,
  name: string,
  fn: () => Promise<T> | T,
  timeoutMs: number = CONVERSATION_JOB_TIMEOUT_MS
): Promise<T> {
  const previous = tails.get(conversationId) ?? Promise.resolve()
  const run = previous.then(() => runWithTimeout(conversationId, name, fn, timeoutMs))
  pendingCounts.set(conversationId, (pendingCounts.get(conversationId) ?? 0) + 1)
  const release = () => {
    const remaining = (pendingCounts.get(conversationId) ?? 1) - 1
    if (remaining <= 0) pendingCounts.delete(conversationId)
    else pendingCounts.set(conversationId, remaining)
  }
  void run.then(release, release)
  const tail = run.then(
    () => undefined,
    () => undefined
  )
  tails.set(conversationId, tail)
  void tail.then(() => {
    if (tails.get(conversationId) === tail) tails.delete(conversationId)
  })
  return run
}

export function hasPendingConversationJobs(conversationId: string): boolean {
  return (pendingCounts.get(conversationId) ?? 0) > 0
}

export function resetConversationQueueForTests(): void {
  tails.clear()
  pendingCounts.clear()
}
