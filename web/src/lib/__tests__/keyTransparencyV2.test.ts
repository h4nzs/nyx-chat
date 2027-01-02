// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

import {
  KT_MODE_THIRD_PARTY_AUDITING,
  instantiateKeyTransparencyVerifier,
  type KeyTransparencyVerifier,
  type KtConfig
} from '../keyTransparencyV2'

const WASM_PATH = resolve(process.cwd(), '../packages/keytrans-wasm-v2/dist/keytrans-v2.wasm')
const FIXTURE_DIR = resolve(process.cwd(), '../packages/keytrans-wasm-v2/testdata')

interface Fixture {
  config: KtConfig
  searchKey: Uint8Array
  value: Uint8Array
  condensedResponse: Uint8Array
  fullTreeHead: Uint8Array
  now: Date
}

const fromHex = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2)
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  }
  return out
}

function loadFixture(name: string): Fixture {
  const raw = new Uint8Array(readFileSync(resolve(FIXTURE_DIR, `${name}.bin`)))
  const json = JSON.parse(readFileSync(resolve(FIXTURE_DIR, `${name}.bin.json`), 'utf8')) as {
    mode: number
    signatureKey: string
    auditorKeys: string[]
    searchKey: string
    value: string
    verifyNowMs: number
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const headLength = view.getUint32(0, false)
  const fullTreeHead = raw.subarray(4, 4 + headLength)
  const offset = 4 + headLength
  const condensedLength = view.getUint32(offset, false)
  const condensedResponse = raw.subarray(offset + 4, offset + 4 + condensedLength)

  return {
    config: {
      mode: json.mode as KtConfig['mode'],
      signatureKey: fromHex(json.signatureKey),
      auditorKeys: json.auditorKeys.map(fromHex)
    },
    searchKey: fromHex(json.searchKey),
    value: fromHex(json.value),
    condensedResponse,
    fullTreeHead,
    now: new Date(json.verifyNowMs)
  }
}

const HAS_WASM = existsSync(WASM_PATH)
const HAS_FIXTURES = existsSync(resolve(FIXTURE_DIR, 'search-first.bin'))
const withSkip = HAS_WASM && HAS_FIXTURES ? describe : describe.skip

function fakeWasmReturning(ret: number): Uint8Array<ArrayBuffer> {
  const leb = (value: number) => {
    const out: number[] = []
    let n = value
    do {
      let byte = n & 0x7f
      n >>>= 7
      if (n) byte |= 0x80
      out.push(byte)
    } while (n)
    return out
  }
  const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body]
  const name = (text: string) => [...leb(text.length), ...[...text].map((c) => c.charCodeAt(0))]
  const types = [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]
  const funcs = [3, 0, 0, 1]
  const mem = [1, 0, 8]
  const exports = [
    4,
    ...name('memory'),
    2,
    0,
    ...name('kt_in_ptr'),
    0,
    0,
    ...name('kt_out_ptr'),
    0,
    1,
    ...name('kt_run'),
    0,
    2
  ]
  const body = (value: number) => [0, 0x41, value, 0x0b]
  const code = [3, 4, ...body(0), 4, ...body(0), 4, ...body(ret)]
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, types),
    ...section(3, funcs),
    ...section(5, mem),
    ...section(7, exports),
    ...section(10, code)
  ])
}

let verifier: KeyTransparencyVerifier

withSkip('Key Transparency v2 (WASM)', () => {
  beforeAll(async () => {
    verifier = await instantiateKeyTransparencyVerifier(new Uint8Array(readFileSync(WASM_PATH)))
  })

  it('verifies a search proof produced by the Go v2 log', () => {
    const fixture = loadFixture('search-first')
    const result = verifier.verifySearch({
      config: fixture.config,
      searchKey: fixture.searchKey,
      condensedResponse: fixture.condensedResponse,
      fullTreeHead: fixture.fullTreeHead,
      now: fixture.now
    })
    expect(result.value).toEqual(fixture.value)
    expect(result.treeHead.length).toBeGreaterThan(0)
  })

  it('verifies a consistency proof against the stored anchor', () => {
    const first = loadFixture('search-first')
    const anchored = loadFixture('search-anchored')

    const firstResult = verifier.verifySearch({
      config: first.config,
      searchKey: first.searchKey,
      condensedResponse: first.condensedResponse,
      fullTreeHead: first.fullTreeHead,
      now: first.now
    })

    const result = verifier.verifySearch({
      config: anchored.config,
      searchKey: anchored.searchKey,
      condensedResponse: anchored.condensedResponse,
      fullTreeHead: anchored.fullTreeHead,
      context: { lastTreeHead: firstResult.treeHead },
      now: anchored.now
    })
    expect(result.value).toEqual(anchored.value)
  })

  it('verifies the third-party auditor head', () => {
    const fixture = loadFixture('search-audited')
    expect(fixture.config.mode).toBe(KT_MODE_THIRD_PARTY_AUDITING)
    const result = verifier.verifySearch({
      config: fixture.config,
      searchKey: fixture.searchKey,
      condensedResponse: fixture.condensedResponse,
      fullTreeHead: fixture.fullTreeHead,
      now: fixture.now
    })
    expect(result.value).toEqual(fixture.value)
  })

  it('verifies signed heads from every configured auditor', () => {
    const fixture = loadFixture('search-two-auditors')
    expect(fixture.config.auditorKeys).toHaveLength(2)
    const result = verifier.verifySearch({
      config: fixture.config,
      searchKey: fixture.searchKey,
      condensedResponse: fixture.condensedResponse,
      fullTreeHead: fixture.fullTreeHead,
      now: fixture.now
    })
    expect(result.value).toEqual(fixture.value)
  })

  it('verifies a search proof produced through the ported upstream cmd/kt-client', () => {
    const fixture = loadFixture('search-upstream-client')
    expect(fixture.config.auditorKeys).toHaveLength(2)
    const result = verifier.verifySearch({
      config: fixture.config,
      searchKey: fixture.searchKey,
      condensedResponse: fixture.condensedResponse,
      fullTreeHead: fixture.fullTreeHead,
      now: fixture.now
    })
    expect(result.value).toEqual(fixture.value)
  })

  it('rejects a proof that omits a head for a configured auditor', () => {
    const fixture = loadFixture('search-missing-auditor')
    expect(fixture.config.auditorKeys).toHaveLength(2)
    expect(() =>
      verifier.verifySearch({
        config: fixture.config,
        searchKey: fixture.searchKey,
        condensedResponse: fixture.condensedResponse,
        fullTreeHead: fixture.fullTreeHead,
        now: fixture.now
      })
    ).toThrow(/auditor tree heads/i)
  })

  it('rejects an auditor head older than seven days even when the log head is fresh', () => {
    const fixture = loadFixture('search-stale-auditor')
    expect(() =>
      verifier.verifySearch({
        config: fixture.config,
        searchKey: fixture.searchKey,
        condensedResponse: fixture.condensedResponse,
        fullTreeHead: fixture.fullTreeHead,
        now: fixture.now
      })
    ).toThrow()
  })

  it('rejects a non-zero WASM return code instead of reading stale output', () => {
    const fake = instantiateKeyTransparencyVerifier(fakeWasmReturning(3))
    expect(() => fake.monitorStep(new Uint8Array(0))).toThrow(/status 3/)
  })

  it('rejects a wrong log key', () => {
    const fixture = loadFixture('search-audited')
    const wrongKey = fixture.config.signatureKey.slice()
    wrongKey[0]! ^= 0xff
    expect(() =>
      verifier.verifySearch({
        config: { ...fixture.config, signatureKey: wrongKey },
        searchKey: fixture.searchKey,
        condensedResponse: fixture.condensedResponse,
        fullTreeHead: fixture.fullTreeHead,
        now: fixture.now
      })
    ).toThrow()
  })

  it('rejects a wrong log key in ContactMonitoring mode', () => {
    const fixture = loadFixture('search-first')
    const wrongKey = fixture.config.signatureKey.slice()
    wrongKey[0]! ^= 0xff
    expect(() =>
      verifier.verifySearch({
        config: { ...fixture.config, signatureKey: wrongKey },
        searchKey: fixture.searchKey,
        condensedResponse: fixture.condensedResponse,
        fullTreeHead: fixture.fullTreeHead,
        now: fixture.now
      })
    ).toThrow()
  })
})
