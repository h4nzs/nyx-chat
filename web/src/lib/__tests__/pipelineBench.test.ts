// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'
import type { Message, RawServerMessage } from '@nyx/shared'
import { asConversationId, asMessageId, asUserId } from '@nyx/shared'

const state = vi.hoisted(() => ({
  plaintext: 'hello'
}))

vi.mock('@store/auth', () => ({
  useAuthStore: {
    getState: () => ({
      user: { id: 'u1' },
      blockedUserIds: [],
      getPqEncryptionKeyPair: vi.fn().mockResolvedValue({}),
      getPqSignedPreKeyPair: vi.fn().mockResolvedValue({})
    })
  }
}))

vi.mock('@store/conversation', () => ({
  useConversationStore: {
    getState: () => ({
      conversations: [
        {
          id: 'c1',
          isGroup: false,
          participants: [
            { userId: 'u1', id: 'u1' },
            { userId: 'u2', id: 'u2' }
          ]
        }
      ]
    })
  }
}))

vi.mock('@lib/sodiumInitializer', () => ({
  getSodium: vi.fn().mockResolvedValue({
    from_base64: () => new Uint8Array(16),
    to_base64: () => 'x',
    to_string: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
    base64_variants: { URLSAFE_NO_PADDING: 0 }
  })
}))

vi.mock('@lib/shadowVaultDb', () => ({
  shadowVault: {
    getMessage: vi.fn().mockResolvedValue(null),
    upsertMessages: vi.fn().mockResolvedValue(undefined)
  }
}))

vi.mock('@lib/keychainDb', () => ({
  saveProfileKey: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@store/profile', () => ({
  useProfileStore: {
    getState: () => ({ decryptAndCache: vi.fn().mockResolvedValue(null), profiles: {} })
  }
}))

vi.mock('@lib/groupPseudonyms', () => ({
  resolvePseudonymToUserId: (_conversationId: string, rawId: string) => rawId
}))

vi.mock('@utils/crypto', () => ({
  decryptMessage: vi.fn(async () => ({ status: 'success', value: state.plaintext })),
  deriveSessionKeyAsRecipient: vi.fn(),
  storeRatchetStateSecurely: vi.fn(),
  retrieveRatchetStateSecurely: vi.fn().mockResolvedValue({}),
  retrieveMessageKeySecurely: vi.fn().mockResolvedValue(undefined)
}))

import { decryptMessageObject } from '../messagePipeline'

const FIXTURES: Record<string, string> = {
  text: 'halo dunia ini pesan teks biasa',
  profileKey: JSON.stringify({
    text: 'halo dengan profile key',
    profileKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    encryptedProfile: 'ZW5j'
  }),
  file: JSON.stringify({
    type: 'file',
    url: 'https://example.invalid/f',
    key: 'k',
    name: 'photo.png',
    size: 1234,
    mimeType: 'image/png'
  }),
  storyReply: JSON.stringify({
    type: 'story_reply',
    text: 'balasan story',
    storyId: 'story-1',
    storyAuthorId: 'u2',
    storyText: 'story',
    hasMedia: false
  }),
  linkPreview: JSON.stringify({
    text: 'Read https://signal.org/blog',
    sentAt: 1_700_000_000_000,
    linkPreview: {
      url: 'https://signal.org/blog',
      title: 'Signal Blog',
      description: 'Privacy engineering',
      siteName: 'Signal'
    }
  })
}

function rawMessage(index: number): RawServerMessage {
  return {
    id: `m-${index}`,
    type: 'USER',
    conversationId: 'c1',
    senderId: 'u2',
    sender: { id: 'u2' },
    content: 'A'.repeat(32),
    createdAt: new Date(1_700_000_000_000 + index).toISOString()
  } as unknown as RawServerMessage
}

function summarize(samples: number[]): { p50Ms: number; p95Ms: number } {
  const sorted = samples.toSorted((a, b) => a - b)
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))] ?? 0
  return {
    p50Ms: Math.round(at(0.5) * 1000) / 1000,
    p95Ms: Math.round(at(0.95) * 1000) / 1000
  }
}

const BENCH = process.env.NYX_BENCH === '1'
const ITERATIONS = BENCH ? 200 : 5
const BURST = 30

describe('pipeline bench: decryptMessageObject', () => {
  it('measures p50/p95 per fixture and a 30-message plain-text burst', async () => {
    const results: Record<string, { p50Ms: number; p95Ms: number }> = {}

    for (const [name, plaintext] of Object.entries(FIXTURES)) {
      state.plaintext = plaintext
      const samples: number[] = []
      for (let i = 0; i < ITERATIONS; i += 1) {
        const started = performance.now()
        const message = await decryptMessageObject(rawMessage(i))
        samples.push(performance.now() - started)
        if (!message) throw new Error(`fixture ${name} returned null`)
      }
      results[name] = summarize(samples)
    }

    state.plaintext = FIXTURES.text!
    const burstSamples: number[] = []
    let burstTotalMs = 0
    for (let cycle = 0; cycle < (BENCH ? 10 : 2); cycle += 1) {
      const started = performance.now()
      for (let i = 0; i < BURST; i += 1) {
        const message = await decryptMessageObject(rawMessage(1000 + cycle * BURST + i))
        if (!message) throw new Error('burst decrypt returned null')
      }
      burstTotalMs += performance.now() - started
      burstSamples.push(burstTotalMs)
    }
    const burstRuns = BENCH ? 10 : 2
    const burstMeanMs = burstTotalMs / burstRuns

    console.log(
      `pipeline bench (decrypt, ${ITERATIONS} per fixture, burst ${BURST}):\n` +
        Object.entries(results)
          .map(
            ([name, timing]) =>
              `  ${name.padEnd(10)}: p50 ${timing.p50Ms} ms, p95 ${timing.p95Ms} ms`
          )
          .join('\n') +
        `\n  burst ${BURST} : mean total ${Math.round(burstMeanMs * 100) / 100} ms`
    )

    expect(results.text!.p50Ms).toBeGreaterThanOrEqual(0)
    expect(burstMeanMs).toBeGreaterThan(0)
  })

  it('produces the expected content shape for each fixture', async () => {
    state.plaintext = FIXTURES.text!
    const text = (await decryptMessageObject(rawMessage(1))) as Message
    expect(text.content).toBe(FIXTURES.text)

    state.plaintext = FIXTURES.profileKey!
    const withKey = (await decryptMessageObject(rawMessage(2))) as Message
    expect(withKey.content).toBe('halo dengan profile key')

    state.plaintext = FIXTURES.file!
    const file = (await decryptMessageObject(rawMessage(3))) as Message
    expect(file.fileName).toBe('photo.png')
    expect(file.content).toBeNull()

    state.plaintext = FIXTURES.storyReply!
    const story = (await decryptMessageObject(rawMessage(4))) as Message
    expect(story.content).toBe('balasan story')
    // No local story record in this fixture: the untrusted quote must be dropped.
    expect(story.repliedTo).toBeUndefined()

    state.plaintext = FIXTURES.linkPreview!
    const withPreview = (await decryptMessageObject(rawMessage(5))) as Message
    expect(withPreview.content).toBe('Read https://signal.org/blog')
    expect(withPreview.linkPreview).toMatchObject({
      url: 'https://signal.org/blog',
      title: 'Signal Blog'
    })

    state.plaintext = JSON.stringify({
      text: 'No link here',
      linkPreview: { url: 'https://signal.org/blog', title: 'Spoofed' }
    })
    const spoofed = (await decryptMessageObject(rawMessage(6))) as Message
    expect(spoofed.content).toBe('No link here')
    expect(spoofed.linkPreview).toBeUndefined()

    expect(asMessageId('m-1')).toBe('m-1')
    expect(asConversationId('c1')).toBe('c1')
    expect(asUserId('u1')).toBe('u1')
  })
})
