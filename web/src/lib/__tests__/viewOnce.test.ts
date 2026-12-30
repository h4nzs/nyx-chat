// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import type { Message } from '@nyx/shared'
import {
  VIEW_ONCE_TTL_MS,
  isViewOnceComposerEligible,
  isViewOnceExpired,
  isViewOnceUsable,
  isValidIncomingViewOnce,
  redactViewOnceQuote,
  viewOnceErasedFields,
  viewOnceSenderErasedFields
} from '../viewOnce'

const createdAt = '2026-12-01T00:00:00.000Z'
const createdAtMs = Date.parse(createdAt)
const base = {
  id: 'm1',
  conversationId: 'c1',
  senderId: 'u1',
  type: 'USER',
  createdAt,
  sentAt: createdAtMs
} as unknown as Message

describe('view-once policy', () => {
  it('allows only one image or video and no quote in the composer', () => {
    expect(
      isViewOnceComposerEligible({ fileType: 'image/png', fileName: 'a.png', hasQuote: false })
    ).toBe(true)
    expect(
      isViewOnceComposerEligible({ fileType: 'video/mp4', fileName: 'a.mp4', hasQuote: false })
    ).toBe(true)
    expect(
      isViewOnceComposerEligible({ fileType: 'image/png', fileName: 'a.png', hasQuote: true })
    ).toBe(false)
    expect(
      isViewOnceComposerEligible({ fileType: 'audio/webm', fileName: 'a.webm', hasQuote: false })
    ).toBe(false)
    expect(
      isViewOnceComposerEligible({
        fileType: 'application/pdf',
        fileName: 'a.pdf',
        hasQuote: false
      })
    ).toBe(false)
  })

  it('rejects inbound view-once payloads with a quote, text, audio or no media', () => {
    const valid = {
      ...base,
      isViewOnce: true,
      fileUrl: 'https://cdn.example/a.enc',
      fileType: 'image/png',
      fileName: 'a.png'
    } as Message
    expect(isValidIncomingViewOnce(valid)).toBe(true)
    expect(isValidIncomingViewOnce({ ...valid, content: 'caption' } as Message)).toBe(false)
    expect(
      isValidIncomingViewOnce({ ...valid, repliedToId: 'q1', repliedTo: base } as Message)
    ).toBe(false)
    expect(
      isValidIncomingViewOnce({ ...valid, linkPreview: { url: 'https://x' } } as Message)
    ).toBe(false)
    expect(isValidIncomingViewOnce({ ...valid, fileType: 'audio/webm' } as Message)).toBe(false)
    expect(isValidIncomingViewOnce({ ...valid, fileUrl: undefined } as Message)).toBe(false)
    expect(
      isValidIncomingViewOnce({
        ...valid,
        fileUrl: undefined,
        isBlindAttachment: true
      } as Message)
    ).toBe(false)
  })

  it('expires only unopened view-once messages after the retention TTL', () => {
    const unopened = { ...base, isViewOnce: true } as Message
    expect(isViewOnceExpired(unopened, createdAtMs + VIEW_ONCE_TTL_MS - 1)).toBe(false)
    expect(isViewOnceExpired(unopened, createdAtMs + VIEW_ONCE_TTL_MS)).toBe(true)
    expect(isViewOnceExpired({ ...unopened, isViewed: true } as Message, Date.now())).toBe(false)
    expect(
      isViewOnceExpired({ ...unopened, viewOnceState: 'expired' } as Message, Date.now())
    ).toBe(false)
    expect(isViewOnceUsable(unopened, createdAtMs + VIEW_ONCE_TTL_MS)).toBe(false)
    expect(isViewOnceUsable(unopened, createdAtMs)).toBe(true)
  })

  it('redacts an embedded view-once quote and erases terminal fields', () => {
    const quoted = {
      ...base,
      content: 'secret',
      fileUrl: 'https://cdn.example/a.enc',
      fileKey: 'k',
      fileKeyToken: 't',
      fileName: 'secret.png',
      fileType: 'image/png',
      fileSize: 123,
      isBlindAttachment: true,
      linkPreview: { url: 'https://example.test/preview' },
      repliedTo: { ...base, content: 'quoted' } as Message,
      isViewOnce: true
    } as Message
    const redacted = redactViewOnceQuote(quoted)
    expect(redacted.content).toBeNull()
    expect(redacted.fileUrl).toBeUndefined()
    expect(redacted.fileKey).toBeUndefined()
    expect(redacted.fileName).toBeUndefined()
    expect(redacted.isBlindAttachment).toBeUndefined()
    expect(redacted.linkPreview).toBeUndefined()
    expect(redacted.repliedTo).toBeUndefined()

    const erased = viewOnceErasedFields('opened')
    expect(erased).toMatchObject({
      content: null,
      fileUrl: undefined,
      fileKey: undefined,
      fileKeyToken: undefined,
      repliedTo: undefined,
      repliedToId: undefined,
      linkPreview: undefined,
      isDeletedLocal: false,
      isViewed: true,
      viewOnceState: 'opened'
    })
    const senderErased = viewOnceSenderErasedFields()
    expect(senderErased).toMatchObject({
      content: null,
      fileKey: undefined
    })
    expect('fileUrl' in senderErased).toBe(false)
    expect('fileKeyToken' in senderErased).toBe(false)
  })
})
