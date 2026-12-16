// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import { ktConfigPinMatches, parseKtConfigPin } from '../ktConfigPin'

const MLDSA_A = 'a'.repeat(3904)
const MLDSA_B = 'b'.repeat(3904)
const MLDSA_AUDITOR_1 = 'c'.repeat(3904)
const MLDSA_AUDITOR_2 = 'd'.repeat(3904)
const ED25519_A = 'a'.repeat(64)
const ED25519_B = 'b'.repeat(64)

describe('ktConfigPin — shape validation', () => {
  it('accepts ABI 2 config (ML-DSA 1952 bytes) and normalizes upper case', () => {
    const pin = parseKtConfigPin({
      abiVersion: 2,
      mode: 1,
      signatureKey: MLDSA_A.toUpperCase(),
      auditorKeys: [MLDSA_AUDITOR_1.toUpperCase()]
    })
    expect(pin).toEqual({
      abiVersion: 2,
      mode: 1,
      signatureKey: MLDSA_A,
      auditorKeys: [MLDSA_AUDITOR_1]
    })
  })

  it('rejects an ABI 1 pin (no inference path anymore)', () => {
    expect(
      parseKtConfigPin({ abiVersion: 1, mode: 1, signatureKey: ED25519_A, vrfKey: ED25519_B })
    ).toBeUndefined()
    expect(
      parseKtConfigPin({ mode: 1, signatureKey: ED25519_A, vrfKey: ED25519_B })
    ).toBeUndefined()
  })

  it('rejects ABI 2 that still carries vrfKey (mixed shape)', () => {
    expect(
      parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: MLDSA_A, vrfKey: ED25519_B })
    ).toBeUndefined()
  })

  it('rejects wrong length/type/ABI', () => {
    expect(parseKtConfigPin(undefined)).toBeUndefined()
    expect(parseKtConfigPin({})).toBeUndefined()
    expect(parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: 'abc' })).toBeUndefined()
    expect(parseKtConfigPin({ abiVersion: 2, mode: 'x', signatureKey: MLDSA_A })).toBeUndefined()
    expect(parseKtConfigPin({ abiVersion: 3, mode: 1, signatureKey: MLDSA_A })).toBeUndefined()
    expect(parseKtConfigPin({ abiVersion: '2', mode: 1, signatureKey: MLDSA_A })).toBeUndefined()
  })

  it('rejects an auditor that is not 1952-byte hex', () => {
    expect(
      parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: MLDSA_A, auditorKeys: ['nope'] })
    ).toBeUndefined()
    expect(
      parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: MLDSA_A, auditorKeys: [ED25519_A] })
    ).toBeUndefined()
    expect(
      parseKtConfigPin({
        abiVersion: 2,
        mode: 1,
        signatureKey: MLDSA_A,
        auditorKeys: ['y'.repeat(3904)]
      })
    ).toBeUndefined()
  })

  it('an omitted auditor is treated as an empty list', () => {
    expect(
      parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: MLDSA_A })?.auditorKeys
    ).toEqual([])
  })
})

describe('ktConfigPin — ktConfigPinMatches', () => {
  const base = parseKtConfigPin({
    abiVersion: 2,
    mode: 1,
    signatureKey: MLDSA_A,
    auditorKeys: [MLDSA_AUDITOR_1, MLDSA_AUDITOR_2]
  })!

  it('identik → cocok', () => {
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 1,
          signatureKey: MLDSA_A,
          auditorKeys: [MLDSA_AUDITOR_1, MLDSA_AUDITOR_2]
        })!
      )
    ).toBe(true)
  })

  it('signature key changes → no match (the server swaps keys)', () => {
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 1,
          signatureKey: MLDSA_B,
          auditorKeys: [MLDSA_AUDITOR_1, MLDSA_AUDITOR_2]
        })!
      )
    ).toBe(false)
  })

  it('mode changes → no match', () => {
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 2,
          signatureKey: MLDSA_A,
          auditorKeys: [MLDSA_AUDITOR_1, MLDSA_AUDITOR_2]
        })!
      )
    ).toBe(false)
  })

  it('auditors added/removed/reordered → no match', () => {
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 1,
          signatureKey: MLDSA_A,
          auditorKeys: [MLDSA_AUDITOR_1]
        })!
      )
    ).toBe(false)
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 1,
          signatureKey: MLDSA_A,
          auditorKeys: [MLDSA_AUDITOR_2, MLDSA_AUDITOR_1]
        })!
      )
    ).toBe(false)
    expect(
      ktConfigPinMatches(
        base,
        parseKtConfigPin({
          abiVersion: 2,
          mode: 1,
          signatureKey: MLDSA_A,
          auditorKeys: [MLDSA_AUDITOR_1, MLDSA_AUDITOR_2, 'e'.repeat(3904)]
        })!
      )
    ).toBe(false)
    expect(
      ktConfigPinMatches(base, parseKtConfigPin({ abiVersion: 2, mode: 1, signatureKey: MLDSA_A })!)
    ).toBe(false)
  })
})
