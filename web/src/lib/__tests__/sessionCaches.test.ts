// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeEach, describe, expect, it, vi } from 'vitest'

const resets = vi.hoisted(() => ({
  mailboxCredential: vi.fn(),
  mailboxGrantSecret: vi.fn(),
  directMailbox: vi.fn(),
  mailboxDelivery: vi.fn(),
  privacyPass: vi.fn(),
  groupPseudonyms: vi.fn(),
  groupEpochRotation: vi.fn(),
  groupMetadataEvents: vi.fn(),
  groupMailboxRotation: vi.fn(),
  conversationAuth: vi.fn(),
  ohttpClient: vi.fn(),
  callRelayTokens: vi.fn()
}))

vi.mock('../mailboxCredential', () => ({
  resetMailboxCredentialsForTests: resets.mailboxCredential
}))
vi.mock('../mailboxGrantSecret', () => ({
  resetMailboxGrantSecretsForTests: resets.mailboxGrantSecret
}))
vi.mock('../directMailbox', () => ({ resetDirectMailboxForTests: resets.directMailbox }))
vi.mock('../mailboxDelivery', () => ({ resetMailboxDeliveryForTests: resets.mailboxDelivery }))
vi.mock('../privacyPass', () => ({ resetPrivacyPassForTests: resets.privacyPass }))
vi.mock('../groupPseudonyms', () => ({
  resetGroupPseudonymsForTests: resets.groupPseudonyms
}))
vi.mock('../groupEpochRotation', () => ({
  resetGroupEpochStateForTests: resets.groupEpochRotation
}))
vi.mock('../groupMetadataEvents', () => ({
  resetGroupMetadataEventsForTests: resets.groupMetadataEvents
}))
vi.mock('../groupMailboxRotation', () => ({
  resetGroupMailboxRotationForTests: resets.groupMailboxRotation
}))
vi.mock('../conversationAuth', () => ({
  resetConversationAuthForTests: resets.conversationAuth
}))
vi.mock('../ohttpClient', () => ({ resetOhttpClientSession: resets.ohttpClient }))
vi.mock('../callRelayTokens', () => ({ resetCallRelayTokenCache: resets.callRelayTokens }))

const { resetSessionCaches } = await import('../sessionCaches')

describe('resetSessionCaches', () => {
  beforeEach(() => {
    for (const reset of Object.values(resets)) reset.mockClear()
  })

  it('calls every session-scoped cache reset', async () => {
    await resetSessionCaches()
    for (const [name, reset] of Object.entries(resets)) {
      expect(reset, name).toHaveBeenCalledTimes(1)
    }
  })
})
