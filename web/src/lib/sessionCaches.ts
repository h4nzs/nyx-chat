// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Session caches hold plaintext mailbox tokens, proofs and cursors; a new login in the same tab must not inherit them.
export async function resetSessionCaches(): Promise<void> {
  const resets: Array<() => unknown> = []
  const add = async <T extends Record<string, unknown>>(
    load: Promise<T>,
    name: keyof T
  ): Promise<void> => {
    const mod = await load.catch(() => undefined)
    const fn = mod?.[name]
    if (typeof fn === 'function') resets.push(fn as () => unknown)
  }
  await Promise.all([
    add(import('./mailboxCredential'), 'resetMailboxCredentialsForTests'),
    add(import('./mailboxGrantSecret'), 'resetMailboxGrantSecretsForTests'),
    add(import('./directMailbox'), 'resetDirectMailboxForTests'),
    add(import('./mailboxDelivery'), 'resetMailboxDeliveryForTests'),
    add(import('./privacyPass'), 'resetPrivacyPassForTests'),
    add(import('./groupPseudonyms'), 'resetGroupPseudonymsForTests'),
    add(import('./groupEpochRotation'), 'resetGroupEpochStateForTests'),
    add(import('./groupMetadataEvents'), 'resetGroupMetadataEventsForTests'),
    add(import('./groupMailboxRotation'), 'resetGroupMailboxRotationForTests'),
    add(import('./conversationAuth'), 'resetConversationAuthForTests'),
    add(import('./ohttpClient'), 'resetOhttpClientSession'),
    add(import('./callRelayTokens'), 'resetCallRelayTokenCache')
  ])
  for (const reset of resets) {
    try {
      reset()
    } catch {}
  }
}
