// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import {
  USERNAME_HASH_BASE64URL_LENGTH,
  SHARE_ID_PREFIX,
  buildUsernameLink,
  isValidShareHandle,
  isValidShareId,
  isValidUsernameHash,
  parseProfileShareLink,
  parseUsernameHashSegment,
  resolveRecoveryIdentifierInput
} from '../usernameLink'

const BASE64_HASH = 'A'.repeat(USERNAME_HASH_BASE64URL_LENGTH)
const HEX_HASH = 'ab'.repeat(32)
const SHARE_ID = `${SHARE_ID_PREFIX}${'B'.repeat(43)}`

describe('usernameLink: validasi hashId', () => {
  it('accepts 43 base64url and 64 hex', () => {
    expect(BASE64_HASH).toHaveLength(43)
    expect(HEX_HASH).toHaveLength(64)
    expect(isValidUsernameHash(BASE64_HASH)).toBe(true)
    expect(isValidUsernameHash(HEX_HASH)).toBe(true)
  })

  it('[docs/28 §R5] shareId `s1_…` is valid as a handle, but is not a username hash', () => {
    expect(isValidShareId(SHARE_ID)).toBe(true)
    expect(isValidShareHandle(SHARE_ID)).toBe(true)
    expect(isValidUsernameHash(SHARE_ID)).toBe(false)
    expect(isValidShareId(BASE64_HASH)).toBe(false)
    expect(isValidShareId(`${SHARE_ID_PREFIX}${'B'.repeat(42)}`)).toBe(false)
    expect(isValidShareId(`${SHARE_ID_PREFIX}${'B'.repeat(44)}`)).toBe(false)
    expect(isValidShareId(`${SHARE_ID_PREFIX}${'B'.repeat(42)}!`)).toBe(false)
    expect(isValidShareId(undefined)).toBe(false)
  })

  it('rejects wrong length/alphabet and non-string values', () => {
    expect(isValidUsernameHash('too-short')).toBe(false)
    expect(isValidUsernameHash('A'.repeat(43) + '!')).toBe(false)
    expect(isValidUsernameHash('A'.repeat(42))).toBe(false)
    expect(isValidUsernameHash('AB'.repeat(32).toUpperCase())).toBe(false)
    expect(isValidUsernameHash(undefined)).toBe(false)
    expect(isValidUsernameHash(null)).toBe(false)
    expect(isValidUsernameHash(12345)).toBe(false)
  })

  it('parseUsernameHashSegment returns null for an invalid segment', () => {
    expect(parseUsernameHashSegment(BASE64_HASH)).toBe(BASE64_HASH)
    expect(parseUsernameHashSegment(SHARE_ID)).toBe(SHARE_ID)
    expect(parseUsernameHashSegment('nope')).toBeNull()
    expect(parseUsernameHashSegment(undefined)).toBeNull()
  })
})

describe('usernameLink: buildUsernameLink', () => {
  it('builds a short link and normalizes the origin trailing slash', () => {
    expect(buildUsernameLink('https://nyx.example', BASE64_HASH)).toBe(
      `https://nyx.example/u/${BASE64_HASH}`
    )
    expect(buildUsernameLink('https://nyx.example/', BASE64_HASH)).toBe(
      `https://nyx.example/u/${BASE64_HASH}`
    )
  })

  it('[docs/28 §R5] shareId builds a new link, and old links still work', () => {
    expect(buildUsernameLink('https://nyx.example', SHARE_ID)).toBe(
      `https://nyx.example/u/${SHARE_ID}`
    )
    expect(buildUsernameLink('https://nyx.example', BASE64_HASH)).toBe(
      `https://nyx.example/u/${BASE64_HASH}`
    )
  })

  it('rejects an invalid hashId (no broken links are spread)', () => {
    expect(() => buildUsernameLink('https://nyx.example', 'broken')).toThrow(/Invalid hash ID/)
    expect(() =>
      buildUsernameLink('https://nyx.example', `${SHARE_ID_PREFIX}${'B'.repeat(42)}`)
    ).toThrow(/Invalid hash ID/)
  })
})

describe('parseProfileShareLink', () => {
  it('WS-I short link → only `u` is forwarded (no i/p)', () => {
    expect(parseProfileShareLink(`https://nyx.example/u/${BASE64_HASH}`)).toBe(`?u=${BASE64_HASH}`)
    expect(parseProfileShareLink(`https://app.nyx.example/u/${HEX_HASH}/`)).toBe(`?u=${HEX_HASH}`)
    expect(parseProfileShareLink(`http://localhost:5173/u/${BASE64_HASH}`)).toBe(
      `?u=${BASE64_HASH}`
    )
    expect(parseProfileShareLink(`https://nyx.example/u/${SHARE_ID}`)).toBe(`?u=${SHARE_ID}`)
  })

  it('a short link from buildUsernameLink can always be parsed back (roundtrip)', () => {
    const link = buildUsernameLink('https://nyx.example', BASE64_HASH)
    expect(parseProfileShareLink(link)).toBe(`?u=${BASE64_HASH}`)
  })

  it('invalid hash segments are rejected on the client (no garbage lookup)', () => {
    expect(parseProfileShareLink('https://nyx.example/u/broken')).toBeNull()
    expect(parseProfileShareLink(`https://nyx.example/u/${'A'.repeat(42)}`)).toBeNull()
    expect(
      parseProfileShareLink(`https://nyx.example/u/${'AB'.repeat(32).toUpperCase()}`)
    ).toBeNull()
    expect(parseProfileShareLink('https://nyx.example/u/')).toBeNull()
    expect(parseProfileShareLink(`https://nyx.example/u/${BASE64_HASH}/extra`)).toBeNull()
  })

  it('legacy QR `/connect?u=…&i=…&p=…` passed through unchanged (circulating links stay alive)', () => {
    const legacy = `https://nyx.example/connect?u=${BASE64_HASH}&i=user-1&p=${encodeURIComponent('cipher+text')}`
    expect(parseProfileShareLink(legacy)).toBe(
      `?u=${BASE64_HASH}&i=user-1&p=${encodeURIComponent('cipher+text')}`
    )
  })

  it('old QRs with `u` too short / no `u` are rejected (old rule kept)', () => {
    expect(parseProfileShareLink('https://nyx.example/connect?u=short')).toBeNull()
    expect(parseProfileShareLink('https://nyx.example/connect?i=user-1')).toBeNull()
  })

  it('host is not pinned (self-host/custom domain) — only hashId is followed', () => {
    expect(parseProfileShareLink(`https://nyx.example.org/u/${BASE64_HASH}`)).toBe(
      `?u=${BASE64_HASH}`
    )
  })

  it('not a share link / not a URL → null (scanner continues, no error)', () => {
    expect(parseProfileShareLink('https://nyx.example/chat')).toBeNull()
    expect(parseProfileShareLink('just plain text')).toBeNull()
    expect(parseProfileShareLink('')).toBeNull()
    expect(parseProfileShareLink('  ')).toBeNull()
  })

  it('non-http(s) schemes are rejected, including broken percent escapes', () => {
    expect(parseProfileShareLink(`javascript:alert(1)//u/${BASE64_HASH}`)).toBeNull()
    expect(parseProfileShareLink(`https://nyx.example/u/%E0%A4%A`)).toBeNull()
  })
})

describe('resolveRecoveryIdentifierInput (account recovery path)', () => {
  it('hash ID is sent as-is — the server has candidates for both', () => {
    expect(resolveRecoveryIdentifierInput(BASE64_HASH)).toEqual({
      kind: 'hash-id',
      value: BASE64_HASH
    })
    expect(resolveRecoveryIdentifierInput(HEX_HASH)).toEqual({ kind: 'hash-id', value: HEX_HASH })
  })

  it('username is treated as a username (must be Argon2id-hashed first by the caller)', () => {
    expect(resolveRecoveryIdentifierInput('han')).toEqual({ kind: 'username', value: 'han' })
    expect(resolveRecoveryIdentifierInput('A'.repeat(42) + '!')).toEqual({
      kind: 'username',
      value: 'A'.repeat(42) + '!'
    })
  })

  it('trims edge spaces — pasting a hash ID with spaces still works', () => {
    expect(resolveRecoveryIdentifierInput(`  ${HEX_HASH}  `)).toEqual({
      kind: 'hash-id',
      value: HEX_HASH
    })
    expect(resolveRecoveryIdentifierInput('  han  ')).toEqual({ kind: 'username', value: 'han' })
  })

  it('empty string → empty username (not an empty hash ID sent to the server)', () => {
    expect(resolveRecoveryIdentifierInput('   ')).toEqual({ kind: 'username', value: '' })
  })
})
