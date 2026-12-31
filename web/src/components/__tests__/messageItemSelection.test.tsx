// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import React from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import i18n from '../../i18n'
import enChat from '../../../public/locales/en/chat.json'
import enCommon from '../../../public/locales/en/common.json'
import { useContextMenuStore } from '../../store/contextMenu'
import type { Message } from '@store/conversation'

let selectedMessageIds: string[] = []
const toggleMessageSelection = vi.fn()

vi.mock('../MessageBubble', () => ({
  default: () => <div data-testid="message-bubble" />
}))
vi.mock('../SwipeableItem', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}))
vi.mock('@hooks/useUserProfile', () => ({
  useUserProfile: () => ({ name: 'Alice', avatarUrl: null, description: null })
}))
vi.mock('@lib/groupPseudonyms', () => ({
  resolvePseudonymToUserId: () => null,
  canSenderPinMessages: () => true
}))
vi.mock('@lib/transportClient', () => ({
  transportClient: { connected: false, sendEvent: vi.fn() }
}))
vi.mock('@lib/api', () => ({ api: vi.fn() }))
vi.mock('@store/auth', () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: 'me' } })
}))
vi.mock('@store/message', () => ({
  useMessageStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) =>
      selector({
        selectedMessageIds,
        toggleMessageSelection,
        removeMessage: vi.fn(),
        addOptimisticMessage: vi.fn(),
        sendReaction: vi.fn(),
        removeLocalReaction: vi.fn()
      }),
    { getState: () => ({ sendMessage: vi.fn(), repairSecureSession: vi.fn() }) }
  )
}))
vi.mock('@store/messageInput', () => ({
  useMessageInputStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      retrySendMessage: vi.fn(),
      setReplyingTo: vi.fn(),
      setEditingMessage: vi.fn()
    })
}))
vi.mock('@store/modal', () => ({
  useModalStore: (
    selector: (state: { showConfirm: () => void; openPinMessageDialog: () => void }) => unknown
  ) => selector({ showConfirm: vi.fn(), openPinMessageDialog: vi.fn() })
}))

import MessageItem from '../MessageItem'

beforeAll(() => {
  i18n.addResourceBundle('en', 'chat', enChat, true, true)
  i18n.addResourceBundle('en', 'common', enCommon, true, true)
  i18n.language = 'en'
})

beforeEach(() => {
  selectedMessageIds = []
  toggleMessageSelection.mockClear()
  useContextMenuStore.getState().closeMenu()
})

afterEach(() => cleanup())

const message = {
  id: 'm1',
  conversationId: 'c1',
  senderId: 'me',
  content: 'hello',
  type: 'TEXT',
  createdAt: new Date().toISOString(),
  sentAt: new Date().toISOString(),
  status: 'SENT',
  reactions: [],
  optimistic: false
} as unknown as Message

describe('MessageItem selection', () => {
  it('checkbox can be enabled and calls toggle selection', () => {
    selectedMessageIds = ['m1']
    render(
      <MessageItem
        message={message}
        isGroup={false}
        participants={[]}
        onImageClick={() => {}}
        isFirstInSequence
        isLastInSequence
      />
    )

    const checkbox = screen.getByRole('checkbox', { name: /Select/ })
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(checkbox)
    expect(toggleMessageSelection).toHaveBeenCalledWith('m1')
  })

  it('More actions button opens the menu without selecting the message', () => {
    render(
      <MessageItem
        message={message}
        isGroup={false}
        participants={[]}
        onImageClick={() => {}}
        isFirstInSequence
        isLastInSequence
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /More actions/i }))

    expect(toggleMessageSelection).not.toHaveBeenCalled()
    expect(useContextMenuStore.getState().isOpen).toBe(true)
    expect(useContextMenuStore.getState().options.map((option) => option.label)).toContain('Select')
  })
})
