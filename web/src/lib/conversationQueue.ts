// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const tails = new Map<string, Promise<void>>()
const pendingCounts = new Map<string, number>()

export function enqueueConversationJob<T>(
  conversationId: string,
  _name: string,
  fn: () => Promise<T> | T
): Promise<T> {
  const previous = tails.get(conversationId) ?? Promise.resolve()
  const run = previous.then(fn)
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
