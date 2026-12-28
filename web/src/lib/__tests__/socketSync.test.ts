// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadMessagesForConversation = vi.fn()
const processOfflineQueue = vi.fn()

let conversations: unknown[] = []

vi.mock('@store/message', () => ({
  useMessageStore: {
    getState: () => ({ loadMessagesForConversation, processOfflineQueue })
  }
}))

vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({ conversations }),
    subscribe: () => () => {}
  }
}))

vi.mock('@store/auth', () => ({
  useAuthStore: { getState: vi.fn() }
}))

vi.mock('@store/connection', () => ({
  useConnectionStore: { getState: () => ({ setStatus: vi.fn() }) }
}))

vi.mock('@store/presence', () => ({
  usePresenceStore: { getState: () => ({}) }
}))

import * as socketListeners from '../socketListeners'

beforeEach(() => {
  loadMessagesForConversation.mockReset()
  processOfflineQueue.mockReset()
  socketListeners.resetSocketSyncForTests()
  conversations = []
})

describe('doSyncMessages (reconnect offline sync)', () => {
  it('calls loadMessagesForConversation for ALL non-burner conversations — including groups without decryptedMetadata (regression: group messages do not appear after reconnect)', async () => {
    conversations = [
      { id: 'g1', isGroup: true, encryptedMetadata: 'enc', decryptedMetadata: undefined },
      { id: 'c1', isGroup: false },
      { id: 'burner_x', isGroup: false }
    ]

    await socketListeners.doSyncMessages()

    expect(loadMessagesForConversation).toHaveBeenCalledWith('g1', { refreshRequest: false })
    expect(loadMessagesForConversation).toHaveBeenCalledWith('c1', { refreshRequest: false })
    expect(loadMessagesForConversation).not.toHaveBeenCalledWith('burner_x', expect.anything())
    expect(processOfflineQueue).toHaveBeenCalledTimes(1)
  })

  it('calls nothing when there are no conversations (polling can still run again)', async () => {
    conversations = []
    await socketListeners.doSyncMessages()
    expect(loadMessagesForConversation).not.toHaveBeenCalled()
  })
})
