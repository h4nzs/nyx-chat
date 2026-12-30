// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest'
import {
  isReactionPayload,
  isEditPayload,
  isSilentPayload,
  isStoryReplyPayload,
  isStoryKeyPayload,
  isSystemMessagePayload,
  isPlainObject,
  isCiphertextWrapper
} from '../typeGuards'

const parse = (s: string) => JSON.parse(s)

describe('isReactionPayload', () => {
  it('accepts a valid reaction payload', () => {
    expect(
      isReactionPayload(parse('{"type":"reaction","targetMessageId":"m1","emoji":"🔥"}'))
    ).toBe(true)
  })
  it('rejects a non-reaction', () => {
    expect(isReactionPayload(parse('{"type":"edit","targetMessageId":"m1","text":"x"}'))).toBe(
      false
    )
    expect(isReactionPayload(null)).toBe(false)
    expect(isReactionPayload('not an object')).toBe(false)
  })
})

describe('isEditPayload', () => {
  it('accepts a valid edit & rejects the rest', () => {
    expect(isEditPayload(parse('{"type":"edit","targetMessageId":"m1","text":"new"}'))).toBe(true)
    expect(isEditPayload(parse('{"type":"reaction"}'))).toBe(false)
  })
})

describe('isSilentPayload', () => {
  it('recognizes known silent types', () => {
    expect(isSilentPayload(parse('{"type":"CALL_INIT"}'))).toBe(true)
    expect(isSilentPayload(parse('{"type":"UNSEND","targetMessageId":"m1"}'))).toBe(true)
    expect(isSilentPayload(parse('{"type":"STORY_KEY"}'))).toBe(true)
    expect(isSilentPayload(parse('{"type":"STORY_DELETE","storyId":"s1"}'))).toBe(true)
    expect(isSilentPayload(parse('{"type":"STORY_VIEW","storyId":"s1"}'))).toBe(true)
    expect(isSilentPayload(parse('{"type":"STORY_REACTION","storyId":"s1","emoji":"👍"}'))).toBe(
      true
    )
  })
  it('rejects unknown types / non-objects', () => {
    expect(isSilentPayload(parse('{"type":"missing"}'))).toBe(false)
    expect(isSilentPayload(parse('{"type":"silent","text":"psst"}'))).toBe(false)
    expect(isSilentPayload('string')).toBe(false)
  })
  it('[T2] recognizes a GROUP_KEY control payload with a groupKey envelope', () => {
    const payload = parse(
      '{"type":"GROUP_KEY","groupKey":{"key":"sealed-envelope","senderId":"AAAAAAAAAAAAAAAAAAAAAA","senderDeviceKey":"dev-key-b64","targetDeviceKey":"my-device-b64"}}'
    )
    expect(isSilentPayload(payload)).toBe(true)
    if (isSilentPayload(payload)) {
      expect(payload.type).toBe('GROUP_KEY')
      expect(payload.groupKey?.key).toBe('sealed-envelope')
      expect(payload.groupKey?.targetDeviceKey).toBe('my-device-b64')
    }
  })
  it('[T2] GROUP_KEY without groupKey stays silent but has no envelope', () => {
    const payload = parse('{"type":"GROUP_KEY"}')
    expect(isSilentPayload(payload)).toBe(true)
    if (isSilentPayload(payload)) expect(payload.groupKey).toBeUndefined()
  })
})

describe('isStoryReplyPayload / isStoryKeyPayload', () => {
  it('story reply valid', () => {
    expect(
      isStoryReplyPayload(
        parse('{"type":"story_reply","storyId":"s1","storyAuthorId":"a","text":"hi"}')
      )
    ).toBe(true)
    expect(isStoryReplyPayload(parse('{"type":"story"}'))).toBe(false)
    expect(isStoryReplyPayload(parse('{"type":"story_reply","storyId":123}'))).toBe(false)
  })
  it('story key valid', () => {
    expect(isStoryKeyPayload(parse('{"type":"STORY_KEY","storyId":"s1","key":"k"}'))).toBe(true)
    expect(
      isStoryKeyPayload(
        parse(
          '{"type":"STORY_KEY","storyId":"s1","key":"k","story":{"id":"s1","senderId":"a","encryptedPayload":"p","createdAt":"t","expiresAt":"t2"}}'
        )
      )
    ).toBe(true)
    expect(
      isStoryKeyPayload(
        parse(
          '{"type":"STORY_KEY","storyId":"s1","key":"k","story":{"id":"s1","senderId":"a","encryptedPayload":"p","createdAt":"t","expiresAt":"t2","allowsReplies":"yes"}}'
        )
      )
    ).toBe(false)
  })
})

describe('isSystemMessagePayload', () => {
  it('recognizes system payloads (objects with a string type)', () => {
    expect(isSystemMessagePayload(parse('{"type":"SYSTEM_KEY_REQUEST"}'))).toBe(true)
    expect(isSystemMessagePayload(parse('{"type":"GROUP_KEY_DISTRIBUTION"}'))).toBe(true)
  })
  it('rejects a non-object', () => {
    expect(isSystemMessagePayload('halo')).toBe(false)
    expect(isSystemMessagePayload(null)).toBe(false)
  })
})

describe('isPlainObject / isCiphertextWrapper', () => {
  it('plain object vs non-object', () => {
    expect(isPlainObject({ a: 1 })).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject('str')).toBe(false)
  })
  it('ciphertext wrapper: an object without ciphertext is also valid (optional)', () => {
    expect(isCiphertextWrapper({ header: {}, ciphertext: 'ct' })).toBe(true)
    expect(isCiphertextWrapper({ plaintext: 'x' })).toBe(true)
    expect(isCiphertextWrapper({ ciphertext: 123 })).toBe(false)
  })
})
