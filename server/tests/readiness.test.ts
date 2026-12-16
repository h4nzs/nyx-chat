// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { checkReadiness } from '../src/utils/readiness.js'

const ok = async () => 'pong'
const boom = async () => {
  throw new Error('down')
}
const hang = () => new Promise<never>(() => {})

describe('checkReadiness', () => {
  it('all checks succeed → ok', async () => {
    const r = await checkReadiness([
      { name: 'redis', run: ok },
      { name: 'postgres', run: ok }
    ])
    assert.deepEqual(r, { ok: true, failed: [] })
  })

  it('one check throws → ok=false and its name is recorded', async () => {
    const r = await checkReadiness([
      { name: 'redis', run: boom },
      { name: 'postgres', run: ok }
    ])
    assert.equal(r.ok, false)
    assert.deepEqual(r.failed, ['redis'])
  })

  it('a hanging check is cut by timeout (does not hang)', async () => {
    const t0 = Date.now()
    const r = await checkReadiness(
      [
        { name: 'postgres', run: hang },
        { name: 'redis', run: ok }
      ],
      50
    )
    assert.equal(r.ok, false)
    assert.deepEqual(r.failed, ['postgres'])
    assert.ok(Date.now() - t0 < 1000, 'must finish near the timeout, not hang')
  })

  it('all fail → ordered list; sync throws are also caught', async () => {
    const r = await checkReadiness([
      {
        name: 'redis',
        run: () => {
          throw new Error('sync')
        }
      },
      { name: 'postgres', run: boom }
    ])
    assert.deepEqual(r, { ok: false, failed: ['postgres', 'redis'] })
  })

  it('empty list → ok', async () => {
    assert.deepEqual(await checkReadiness([]), { ok: true, failed: [] })
  })
})
