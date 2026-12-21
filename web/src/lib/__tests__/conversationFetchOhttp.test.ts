// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'e2e' || entry.name === 'node_modules') {
      continue
    }
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(path))
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.') &&
      !entry.name.includes('.spec.')
    ) {
      files.push(path)
    }
  }
  return files
}

function skipGeneric(source: string, start: number): number {
  let depth = 0
  for (let i = start; i < source.length; i++) {
    if (source[i] === '<') depth++
    else if (source[i] === '>') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

function callEnd(source: string, openParen: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = openParen; i < source.length; i++) {
    const ch = source[i]!
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '/' && next === '/') {
      const line = source.indexOf('\n', i)
      if (line === -1) return -1
      i = line
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) return -1
      i = end + 1
      continue
    }
    if (ch === '(') depth++
    if (ch === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

interface CallSite {
  file: string
  line: number
  text: string
}

function findConversationFetchCalls(source: string, file: string): CallSite[] {
  const calls: CallSite[] = []
  const pattern = /\bconversationFetch\b/g
  for (const match of source.matchAll(pattern)) {
    const index = match.index
    const before = source.slice(0, index).trimEnd()
    if (/\bfunction$/.test(before)) continue
    let cursor = index + match[0].length
    while (source[cursor] === ' ' || source[cursor] === '\n' || source[cursor] === '\r') cursor++
    if (source[cursor] === '<') {
      cursor = skipGeneric(source, cursor)
      if (cursor === -1) continue
      while (source[cursor] === ' ' || source[cursor] === '\n' || source[cursor] === '\r') cursor++
    }
    if (source[cursor] !== '(') continue
    const end = callEnd(source, cursor)
    if (end === -1) continue
    calls.push({
      file,
      line: source.slice(0, index).split('\n').length,
      text: source.slice(cursor, end)
    })
  }
  return calls
}

const calls = collectSourceFiles(SRC_ROOT).flatMap((path) =>
  findConversationFetchCalls(readFileSync(path, 'utf8'), relative(SRC_ROOT, path))
)

describe('conversationFetch call sites', () => {
  it('all pass viaOhttp: true so token-scoped routes use the OHTTP envelope', () => {
    const missing = calls
      .filter((call) => !call.text.includes('viaOhttp: true'))
      .map((call) => `${call.file}:${call.line}`)
    expect(missing).toEqual([])
  })

  it('covers every known token-scoped module', () => {
    const files = new Set(calls.map((call) => call.file))
    for (const expected of [
      'store/message.ts',
      'lib/deliveryReceipts.ts',
      'lib/payloadAck.ts',
      'lib/presenceChannel.ts',
      'lib/conversationAuth.ts',
      'components/Lightbox.tsx',
      'main.tsx'
    ]) {
      expect(files.has(expected), expected).toBe(true)
    }
    expect(calls.length).toBeGreaterThanOrEqual(10)
  })
})
