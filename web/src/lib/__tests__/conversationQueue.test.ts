// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it } from 'vitest'
import { enqueueConversationJob, resetConversationQueueForTests } from '../conversationQueue'

describe('conversationQueue', () => {
  beforeEach(() => {
    resetConversationQueueForTests()
  })

  it('runs jobs for one conversation in FIFO order', async () => {
    const order: number[] = []
    const first = enqueueConversationJob('c1', 'first', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push(1)
      return 1
    })
    const second = enqueueConversationJob('c1', 'second', () => {
      order.push(2)
      return 2
    })
    const third = enqueueConversationJob('c1', 'third', () => {
      order.push(3)
      return 3
    })

    expect(await Promise.all([first, second, third])).toEqual([1, 2, 3])
    expect(order).toEqual([1, 2, 3])
  })

  it('keeps the queue alive after a job throws', async () => {
    const failed = enqueueConversationJob('c1', 'boom', () => {
      throw new Error('boom')
    })
    const next = enqueueConversationJob('c1', 'next', () => 'ok')

    await expect(failed).rejects.toThrow('boom')
    expect(await next).toBe('ok')
  })

  it('does not block other conversations', async () => {
    let release: () => void = () => {}
    const blocked = enqueueConversationJob(
      'c1',
      'blocked',
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const other = await enqueueConversationJob('c2', 'other', () => 'fast')

    expect(other).toBe('fast')
    release()
    await blocked
  })
})
