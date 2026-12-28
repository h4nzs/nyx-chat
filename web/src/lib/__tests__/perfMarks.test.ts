// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest'
import { markPerf, measurePerf } from '../perfMarks'

describe('perfMarks', () => {
  it('measures between marks and to now when no end mark is given', () => {
    markPerf('test:start')
    markPerf('test:end')
    measurePerf('test:between', 'test:start', 'test:end')
    measurePerf('test:since', 'test:start')

    const between = performance.getEntriesByName('nyx:test:between', 'measure')
    const since = performance.getEntriesByName('nyx:test:since', 'measure')
    expect(between).toHaveLength(1)
    expect(since).toHaveLength(1)
    expect(between[0]!.duration).toBeGreaterThanOrEqual(0)
    expect(since[0]!.duration).toBeGreaterThanOrEqual(0)
  })

  it('ignores missing marks instead of throwing', () => {
    expect(() => measurePerf('test:missing', 'test:no-start', 'test:no-end')).not.toThrow()
  })
})
