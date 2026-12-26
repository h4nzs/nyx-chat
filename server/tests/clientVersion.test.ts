// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import type { AddressInfo } from 'node:net'

import {
  compareClientVersions,
  clientVersionRejectionMessage,
  evaluateClientVersion,
  isMutationMethod,
  parseClientVersion,
  type ClientVersionPolicy
} from '../src/utils/clientVersion.js'
import { CLIENT_VERSION_HEADER, clientVersionGate } from '../src/middleware/clientVersion.js'

test('parseClientVersion: common shapes parse, unreasonable ones are rejected', () => {
  assert.equal(parseClientVersion('3.0.0')?.normalized, '3.0.0')
  assert.equal(parseClientVersion(' v3.0.0 ')?.normalized, '3.0.0')
  assert.equal(parseClientVersion('web/3.1.2')?.normalized, '3.1.2')
  assert.equal(parseClientVersion('3.1.2+build.7')?.normalized, '3.1.2')
  assert.equal(parseClientVersion('3.1.2-beta.1')?.normalized, '3.1.2')
  assert.equal(parseClientVersion('3')?.normalized, '3.0.0')
  assert.equal(parseClientVersion('3.1')?.normalized, '3.1.0')

  for (const bad of ['', '   ', 'nyx', 'latest', 'v', '..', '3.0.0.0.0', 'x'.repeat(80)]) {
    assert.equal(parseClientVersion(bad), null, `"${bad}" must be null`)
  }
  assert.equal(parseClientVersion(undefined), null)
  assert.equal(parseClientVersion(null), null)
})

test('compareClientVersions: numeric order, not lexicographic', () => {
  assert.equal(compareClientVersions('3.0.0', '3.0.0'), 0)
  assert.equal(compareClientVersions('3.0.0', '3.0.1'), -1)
  assert.equal(compareClientVersions('3.1.0', '3.0.9'), 1)
  assert.equal(compareClientVersions('3.10.0', '3.9.0'), 1)
  assert.equal(compareClientVersions('4.0.0', '3.99.99'), 1)
  assert.equal(compareClientVersions('3.0', '3.0.0'), 0)
  assert.equal(compareClientVersions('not-a-version', '3.0.0'), null)
})

test('evaluateClientVersion: gate OFF when the minimum is unset / unreasonable', () => {
  for (const minimumVersion of [undefined, '', '   ', 'latest']) {
    for (const header of [undefined, '0.0.1', '3.0.0']) {
      const decision = evaluateClientVersion(header, { minimumVersion })
      assert.equal(decision.ok, true)
      assert.equal(decision.reason, 'no-minimum')
    }
  }
})

test('evaluateClientVersion: client without a version header PASSES (transition from old clients)', () => {
  for (const header of [undefined, '', 'not-a-version', 42 as unknown]) {
    const decision = evaluateClientVersion(header, { minimumVersion: '3.0.0' })
    assert.equal(decision.ok, true)
    assert.equal(decision.reason, 'no-header')
    assert.equal(decision.minimumVersion, '3.0.0')
  }
})

test('evaluateClientVersion: clients below the minimum are REJECTED, minimum and above PASS', () => {
  const policy = { minimumVersion: '3.1.0' }

  const old = evaluateClientVersion('3.0.0', policy)
  assert.equal(old.ok, false)
  assert.equal(old.reason, 'too-old')
  assert.equal(old.clientVersion, '3.0.0')
  assert.equal(old.minimumVersion, '3.1.0')

  assert.equal(evaluateClientVersion('web/3.1.0', policy).ok, true)
  assert.equal(evaluateClientVersion('3.2.0', policy).reason, 'ok')
  assert.equal(evaluateClientVersion('3.1', policy).ok, true)
  assert.equal(evaluateClientVersion('3.1.0-rc.1', policy).ok, true)
})

test('clientVersionRejectionMessage: names the actual version + minimum, and the action to take', () => {
  const message = clientVersionRejectionMessage({
    ok: false,
    reason: 'too-old',
    clientVersion: '3.0.0',
    minimumVersion: '3.1.0'
  })
  assert.match(message, /3\.0\.0/)
  assert.match(message, /3\.1\.0/)
  assert.match(message, /Reload/i)
})

interface FakeResponse {
  statusCode?: number
  body?: unknown
  status(code: number): FakeResponse
  json(payload: unknown): FakeResponse
}

function makeRes(): FakeResponse {
  const res: FakeResponse = {
    status(code: number) {
      res.statusCode = code
      return res
    },
    json(payload: unknown) {
      res.body = payload
      return res
    }
  }
  return res
}

function runGate(
  req: { path: string; method?: string; originalUrl?: string; headers: Record<string, unknown> },
  policy: string | undefined | ClientVersionPolicy
): { nextCalled: boolean; res: FakeResponse } {
  const normalized: ClientVersionPolicy =
    typeof policy === 'string' || policy === undefined ? { minimumVersion: policy } : policy
  const gate = clientVersionGate(() => normalized)
  const res = makeRes()
  let nextCalled = false
  gate(
    { ...req, method: req.method ?? 'GET', originalUrl: req.originalUrl ?? req.path } as never,
    res as never,
    () => {
      nextCalled = true
    }
  )
  return { nextCalled, res }
}

test('middleware: client too old → 426 CLIENT_TOO_OLD (not 403) and does not continue', () => {
  const { nextCalled, res } = runGate(
    { path: '/messages', headers: { [CLIENT_VERSION_HEADER]: '2.9.0' } },
    '3.0.0'
  )
  assert.equal(nextCalled, false)
  assert.equal(res.statusCode, 426)
  const body = res.body as { error: string; minimumVersion: string; clientVersion: string }
  assert.equal(body.error, 'CLIENT_TOO_OLD')
  assert.equal(body.minimumVersion, '3.0.0')
  assert.equal(body.clientVersion, '2.9.0')
})

test('middleware: client new enough / no header / no minimum → forwarded', () => {
  assert.equal(
    runGate({ path: '/messages', headers: { [CLIENT_VERSION_HEADER]: '3.0.0' } }, '3.0.0')
      .nextCalled,
    true
  )
  assert.equal(runGate({ path: '/messages', headers: {} }, '3.0.0').nextCalled, true)
  assert.equal(
    runGate({ path: '/messages', headers: { [CLIENT_VERSION_HEADER]: '1.0.0' } }, undefined)
      .nextCalled,
    true
  )
})

test('middleware: /health is never gated (probes must still be able to call it)', () => {
  const { nextCalled, res } = runGate({ path: '/health', headers: {} }, '99.0.0')
  assert.equal(nextCalled, true)
  assert.equal(res.statusCode, undefined)
  assert.equal(
    runGate({ path: '/admin/cleanup', method: 'POST', headers: {} }, '99.0.0').nextCalled,
    true
  )
})

test('isMutationMethod: only GET/HEAD/OPTIONS count as reads', () => {
  for (const method of ['GET', 'get', ' HEAD ', 'OPTIONS']) {
    assert.equal(isMutationMethod(method), false, `${method} must be treated as a read`)
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'TRACE', 'METODE-ASING']) {
    assert.equal(isMutationMethod(method), true, `${method} must be treated as a mutation`)
  }
  assert.equal(isMutationMethod(undefined), false, 'no method → default read (pure function call)')
})

test('evaluateClientVersion: strict mode rejects mutations without a header, reads still pass', () => {
  const strict: ClientVersionPolicy = { minimumVersion: '3.0.0', requireMutations: true }

  const post = evaluateClientVersion(undefined, strict, 'POST')
  assert.equal(post.ok, false)
  assert.equal(post.reason, 'strict-no-header')
  assert.equal(post.minimumVersion, '3.0.0')
  assert.equal(post.clientVersion, undefined, 'no version to report')
  assert.equal(
    evaluateClientVersion('not-a-version', strict, 'DELETE').ok,
    false,
    'unreadable header = same as absent'
  )

  // Reads stay fail-open: an old client can still load data and read messages.
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const read = evaluateClientVersion(undefined, strict, method)
    assert.equal(read.ok, true, `${method} must not be blocked by strict mode`)
    assert.equal(read.reason, 'no-header')
  }

  assert.equal(evaluateClientVersion('2.9.0', strict, 'GET').reason, 'too-old')
  assert.equal(evaluateClientVersion('2.9.0', strict, 'POST').reason, 'too-old')
  assert.equal(evaluateClientVersion('3.0.0', strict, 'POST').ok, true)
})

test('evaluateClientVersion: WITHOUT requireMutations, mutations without a header still pass (default unchanged)', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const decision = evaluateClientVersion(undefined, { minimumVersion: '3.0.0' }, method)
    assert.equal(decision.ok, true, `${method} without strict mode must pass`)
    assert.equal(decision.reason, 'no-header')
  }
  const off = evaluateClientVersion(undefined, { requireMutations: true }, 'POST')
  assert.equal(off.ok, true)
  assert.equal(off.reason, 'no-minimum')
})

test('middleware: strict mode → 426 CLIENT_VERSION_REQUIRED for mutations, reads still forwarded', () => {
  const policy: ClientVersionPolicy = { minimumVersion: '3.0.0', requireMutations: true }

  const post = runGate({ path: '/messages', method: 'POST', headers: {} }, policy)
  assert.equal(post.nextCalled, false)
  assert.equal(post.res.statusCode, 426)
  const body = post.res.body as { error: string; message: string; minimumVersion: string }
  assert.equal(body.error, 'CLIENT_VERSION_REQUIRED')
  assert.equal(body.minimumVersion, '3.0.0')
  assert.match(body.message, /Reload/i)

  assert.equal(runGate({ path: '/messages', method: 'GET', headers: {} }, policy).nextCalled, true)
  assert.equal(
    runGate({ path: '/messages', method: 'OPTIONS', headers: {} }, policy).nextCalled,
    true
  )
  assert.equal(runGate({ path: '/health', method: 'POST', headers: {} }, policy).nextCalled, true)
  assert.equal(
    runGate({ path: '/ohttp/gateway', method: 'POST', headers: {} }, policy).nextCalled,
    true
  )
  assert.equal(
    runGate(
      { path: '/messages', method: 'POST', headers: { [CLIENT_VERSION_HEADER]: '3.1.0' } },
      policy
    ).nextCalled,
    true
  )
  const old = runGate(
    { path: '/messages', method: 'POST', headers: { [CLIENT_VERSION_HEADER]: '2.0.0' } },
    policy
  )
  assert.equal((old.res.body as { error: string }).error, 'CLIENT_TOO_OLD')
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function readAllowedHeaders(): string[] {
  const appSrc = readFileSync(path.join(repoRoot, 'server', 'src', 'app.ts'), 'utf8')
  const lines = appSrc.split('\n')
  const start = lines.findIndex((line) => /allowedHeaders:\s*\[/.test(line))
  assert.ok(start !== -1, '`allowedHeaders` block not found in server/src/app.ts')

  const headers: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*\]/.test(line)) break
    if (line.trim().startsWith('//')) continue
    for (const match of line.matchAll(/\/\/[^\n]*|"([^"]*)"|'([^']*)'/g)) {
      const value = match[1] ?? match[2]
      if (value !== undefined) headers.push(value.toLowerCase())
    }
  }
  assert.ok(headers.length > 0, '`allowedHeaders` list read empty — scanner found no header')
  return headers
}

test('CORS: allowedHeaders includes every header sent by the web client', () => {
  const allowed = readAllowedHeaders()

  for (const header of [
    CLIENT_VERSION_HEADER,
    'x-nyx-installation-id',
    'x-csrf-token',
    'if-none-match'
  ]) {
    assert.ok(
      allowed.includes(header),
      `"${header}" missing from allowedHeaders (server/src/app.ts) → OPTIONS preflight fails and the browser blocks ALL API requests from the app origin`
    )
  }
})

test('CORS: the web client version header name == what the server reads', () => {
  const webSrc = readFileSync(path.join(repoRoot, 'web', 'src', 'lib', 'clientVersion.ts'), 'utf8')
  const literal = /CLIENT_VERSION_HEADER\s*=\s*'([^']+)'/.exec(webSrc)
  assert.ok(literal, 'CLIENT_VERSION_HEADER not found in web/src/lib/clientVersion.ts')
  assert.equal(literal[1], CLIENT_VERSION_HEADER)
  assert.equal(readAllowedHeaders().includes(literal[1]), true)
})

test('HTTP: the gate works through Express (426 + JSON), /health still passes', async () => {
  const app = express()
  app.use(
    '/api',
    clientVersionGate(() => ({ minimumVersion: '3.0.0' }))
  )
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' })
  })
  app.get('/api/messages', (_req, res) => {
    res.json({ reached: true })
  })

  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  try {
    const tooOld = await fetch(`${base}/api/messages`, {
      headers: { [CLIENT_VERSION_HEADER]: '2.0.0' }
    })
    assert.equal(tooOld.status, 426)
    const body = (await tooOld.json()) as { error: string; minimumVersion: string; message: string }
    assert.equal(body.error, 'CLIENT_TOO_OLD')
    assert.equal(body.minimumVersion, '3.0.0')
    assert.match(body.message, /Reload/i)

    const fresh = await fetch(`${base}/api/messages`, {
      headers: { [CLIENT_VERSION_HEADER]: '3.0.0' }
    })
    assert.equal(fresh.status, 200)
    assert.deepEqual(await fresh.json(), { reached: true })

    const noHeader = await fetch(`${base}/api/messages`)
    assert.equal(noHeader.status, 200)

    const health = await fetch(`${base}/api/health`, {
      headers: { [CLIENT_VERSION_HEADER]: '0.0.1' }
    })
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: 'ok' })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('HTTP: strict mode rejects POST without a version header, GET stays 200', async () => {
  const app = express()
  app.use(
    '/api',
    clientVersionGate(() => ({ minimumVersion: '3.0.0', requireMutations: true }))
  )
  app.get('/api/messages', (_req, res) => {
    res.json({ reached: 'read' })
  })
  app.post('/api/messages', (_req, res) => {
    res.json({ reached: 'write' })
  })

  const server = app.listen(0)
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}`

  try {
    const read = await fetch(`${base}/api/messages`)
    assert.equal(read.status, 200, 'reads without a header still work')

    const write = await fetch(`${base}/api/messages`, { method: 'POST' })
    assert.equal(write.status, 426)
    const body = (await write.json()) as { error: string; message: string }
    assert.equal(body.error, 'CLIENT_VERSION_REQUIRED')
    assert.match(body.message, /Reload/i)

    const declared = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { [CLIENT_VERSION_HEADER]: '3.0.0' }
    })
    assert.equal(declared.status, 200)
    assert.deepEqual(await declared.json(), { reached: 'write' })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
