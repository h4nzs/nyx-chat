// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { formatFuzzReport, runParserFuzz, type FuzzTarget } from '../fuzzParsers'
import { MediaSanitizationError } from '../imageSanitizer'
import { sanitizePdfDocument, sanitizeZipDocument } from '../mediaSanitizer'

function envInt(name: string): number | undefined {
  const raw = process.env[name]
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

const ITERATIONS = envInt('NYX_FUZZ_ITERS') ?? 3000
const SECONDS = envInt('NYX_FUZZ_SECONDS') ?? 0
const CAMPAIGN_TIMEOUT_MS = SECONDS > 0 ? SECONDS * 1000 + 60_000 : 900_000

describe('fuzz parser input tak terpercaya (WS-G(5))', () => {
  it(
    'finds no crash in a short campaign',
    () => {
      const report = runParserFuzz({ iterations: ITERATIONS, seconds: SECONDS })
      console.log(formatFuzzReport(report))
      expect(report.totalCrashes, formatFuzzReport(report)).toBe(0)
      expect(report.targets.length).toBeGreaterThanOrEqual(7)
      for (const target of report.targets) {
        expect(target.iterations, `${target.name} must really run`).toBeGreaterThan(0)
      }
    },
    CAMPAIGN_TIMEOUT_MS
  )

  it('deterministic: same seed → identical result (findings are reproducible)', () => {
    const first = runParserFuzz({ seed: 0x1234abcd, iterations: 300 })
    const second = runParserFuzz({ seed: 0x1234abcd, iterations: 300 })
    expect(second.totalCrashes).toBe(first.totalCrashes)
    expect(second.targets.map((t) => t.iterations)).toEqual(first.targets.map((t) => t.iterations))
  })

  it('self-test: a deliberately broken target IS reported as a finding', () => {
    const broken: FuzzTarget = {
      name: 'broken-target',
      run: () => {
        throw new TypeError('deliberate bug')
      }
    }
    const report = runParserFuzz({ iterations: 50 }, [broken])
    expect(report.totalCrashes).toBe(1)
    const crash = report.targets[0]!.crashes[0]!
    expect(crash.errorName).toBe('TypeError')
    expect(crash.errorMessage).toBe('deliberate bug')
    expect(typeof crash.inputHex).toBe('string')
    expect(Number.isInteger(crash.inputLength)).toBe(true)
    expect(crash.inputLength).toBeGreaterThanOrEqual(0)
    expect(crash.iteration).toBe(0)
    expect(Number.isInteger(crash.seed)).toBe(true)
  })

  it('document parsers fail closed on hostile structures', () => {
    expect(() => sanitizePdfDocument(new TextEncoder().encode('%PDF-1.4\n%%EOF'))).not.toThrow()
    expect(() => sanitizePdfDocument(new Uint8Array([1, 2, 3]))).toThrow(MediaSanitizationError)
    expect(() => sanitizeZipDocument(new Uint8Array([1, 2, 3]))).toThrow(MediaSanitizationError)
    // 65,535 entries must not loop or allocate past the file bounds.
    const hostileZip = new Uint8Array(22)
    const view = new DataView(hostileZip.buffer)
    view.setUint32(0, 0x06054b50, true)
    view.setUint16(8, 0xffff, true)
    view.setUint16(10, 0xffff, true)
    view.setUint32(12, 0xffffffff, true)
    view.setUint32(16, 0xffffffff, true)
    expect(() => sanitizeZipDocument(hostileZip)).toThrow(MediaSanitizationError)
  })

  it('a different seed still finds no crash (not just one lucky path)', () => {
    for (const seed of [1, 0xdeadbeef, 0x7fffffff]) {
      const report = runParserFuzz({ seed, iterations: 400 })
      expect(report.totalCrashes, `seed 0x${seed.toString(16)}: ${formatFuzzReport(report)}`).toBe(
        0
      )
    }
  })
})
