// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  KT_SNAPSHOT_KEEP_DAYS,
  expiredKtSnapshotKeys,
  newestKtSnapshotRemoteSeconds,
  parseKtSnapshotManifest,
  uploadLatestKtSnapshot,
  type KtSnapshotManifest
} from '../src/jobs/ktSnapshot.js'
import { renderMetricsText, resetMetricsForTests } from '../src/utils/metrics.js'

const metricValue = (name: string, labels: Record<string, string> = {}): number => {
  const wanted = Object.entries(labels).map(([key, value]) => `${key}="${value}"`)
  const line = renderMetricsText()
    .split('\n')
    .find((l) => l.startsWith(name) && wanted.every((pair) => l.includes(pair)))
  return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : 0
}

const FILE = 'kt-snapshot-20261014T030000Z.tar.gz'
const MANIFEST: KtSnapshotManifest = {
  file: FILE,
  createdAt: '2026-10-14T03:00:00Z',
  treeSize: 42,
  root: 'ab'.repeat(32),
  bytes: 1234
}

interface Harness {
  put: Array<{ key: string; body: Uint8Array }>
  deleted: string[][]
  readPaths: string[]
}

function harness(
  overrides: {
    manifestText?: string
    remote?: Array<{ key: string; lastModified?: Date }>
    failPut?: boolean
    failList?: boolean
    dir?: string
  } = {}
): { state: Harness; deps: NonNullable<Parameters<typeof uploadLatestKtSnapshot>[0]> } {
  const state: Harness = { put: [], deleted: [], readPaths: [] }
  return {
    state,
    deps: {
      dir: overrides.dir ?? '/var/lib/nyx/kt-snapshots',
      readTextFile: async (path: string) => {
        state.readPaths.push(path)
        return overrides.manifestText ?? JSON.stringify(MANIFEST)
      },
      readBinaryFile: async (path: string) => {
        state.readPaths.push(path)
        return new Uint8Array([1, 2, 3])
      },
      putObject: async (key: string, body: Uint8Array) => {
        if (overrides.failPut) throw new Error('R2 rejects')
        state.put.push({ key, body })
      },
      listObjects: async () => {
        if (overrides.failList) throw new Error('R2 cannot be read')
        return overrides.remote ?? []
      },
      deleteObjects: async (keys: string[]) => {
        state.deleted.push(keys)
      },
      now: () => new Date('2026-10-14T04:00:00Z'),
      log: () => {}
    }
  }
}

test('no KT_SNAPSHOT_DIR: skipped without touching files/objects', async () => {
  const { state, deps } = harness()
  const prev = process.env.KT_SNAPSHOT_DIR
  delete process.env.KT_SNAPSHOT_DIR
  try {
    const outcome = await uploadLatestKtSnapshot({ ...deps, dir: undefined })
    assert.equal(outcome.skipped, 'disabled')
    assert.equal(outcome.uploaded, null)
  } finally {
    if (prev !== undefined) process.env.KT_SNAPSHOT_DIR = prev
  }
  assert.deepEqual(state.put, [])
  assert.deepEqual(state.readPaths, [])
})

test('invalid manifest: no file is read and nothing is uploaded', async () => {
  for (const text of [
    '',
    'not json',
    JSON.stringify({ ...MANIFEST, file: '../secret.tar.gz' }),
    JSON.stringify({ ...MANIFEST, root: 'zz'.repeat(32) }),
    JSON.stringify({ ...MANIFEST, treeSize: 0 })
  ]) {
    const { state, deps } = harness({ manifestText: text })
    const outcome = await uploadLatestKtSnapshot(deps)
    assert.equal(outcome.skipped, 'manifest-invalid')
    assert.deepEqual(state.readPaths, ['/var/lib/nyx/kt-snapshots/latest.json'])
    assert.deepEqual(state.put, [])
  }
})

test('a new archive is uploaded with a prefixed key and the file content as-is', async () => {
  const { state, deps } = harness()
  const outcome = await uploadLatestKtSnapshot(deps)
  assert.equal(outcome.uploaded, `kt-snapshots/${FILE}`)
  assert.deepEqual(state.put, [{ key: `kt-snapshots/${FILE}`, body: new Uint8Array([1, 2, 3]) }])
  assert.deepEqual(outcome.errors, [])
})

test('idempotent: an archive already in R2 is not re-uploaded', async () => {
  const { state, deps } = harness({
    remote: [{ key: `kt-snapshots/${FILE}`, lastModified: new Date('2026-10-14T03:05:00Z') }]
  })
  const outcome = await uploadLatestKtSnapshot(deps)
  assert.equal(outcome.skipped, 'already-uploaded')
  assert.deepEqual(state.put, [])
  assert.deepEqual(state.deleted, [])
})

test('retention: objects older than the limit are deleted, newer ones kept', async () => {
  const { state, deps } = harness({
    remote: [
      {
        key: 'kt-snapshots/kt-snapshot-20260101T030000Z.tar.gz',
        lastModified: new Date('2026-01-01T03:00:00Z')
      },
      {
        key: 'kt-snapshots/kt-snapshot-20261010T030000Z.tar.gz',
        lastModified: new Date('2026-10-10T03:00:00Z')
      }
    ]
  })
  const outcome = await uploadLatestKtSnapshot(deps)
  assert.deepEqual(state.deleted, [['kt-snapshots/kt-snapshot-20260101T030000Z.tar.gz']])
  assert.equal(outcome.deleted, 1)
})

test('upload failure is reported, not thrown', async () => {
  const { state, deps } = harness({ failPut: true })
  const outcome = await uploadLatestKtSnapshot(deps)
  assert.equal(outcome.uploaded, null)
  assert.deepEqual(outcome.errors, ['R2 rejects'])
  assert.deepEqual(state.put, [])
})

test('expiredKtSnapshotKeys: age from lastModified, fallback to name stamp', () => {
  const now = new Date('2026-10-14T00:00:00Z')
  const expired = expiredKtSnapshotKeys(
    [
      { key: 'kt-snapshots/kt-snapshot-20260901T000000Z.tar.gz' },
      { key: 'kt-snapshots/kt-snapshot-20261013T000000Z.tar.gz' },
      { key: 'kt-snapshots/no-stamp.tar.gz' },
      {
        key: 'kt-snapshots/kt-snapshot-20260902T000000Z.tar.gz',
        lastModified: new Date('2026-10-13T23:00:00Z')
      }
    ],
    now,
    KT_SNAPSHOT_KEEP_DAYS
  )
  assert.deepEqual(expired, ['kt-snapshots/kt-snapshot-20260901T000000Z.tar.gz'])
})

test('newestKtSnapshotRemoteSeconds: lastModified wins, name stamp is the backup', () => {
  assert.equal(newestKtSnapshotRemoteSeconds([]), null)
  assert.equal(
    newestKtSnapshotRemoteSeconds([
      { key: 'kt-snapshots/kt-snapshot-20261001T000000Z.tar.gz' },
      { key: 'kt-snapshots/kt-snapshot-20261002T000000Z.tar.gz' },
      { key: 'kt-snapshots/no-stamp.tar.gz' },
      {
        key: 'kt-snapshots/kt-snapshot-20260601T000000Z.tar.gz',
        lastModified: new Date('2026-10-14T03:05:00Z')
      }
    ]),
    Math.floor(Date.parse('2026-10-14T03:05:00Z') / 1000)
  )
  assert.equal(newestKtSnapshotRemoteSeconds([{ key: 'kt-snapshots/no-stamp.tar.gz' }]), null)
})

test("R2 freshness is still updated even when today's upload is SKIPPED (idempotent)", async () => {
  resetMetricsForTests()
  const { deps } = harness({
    remote: [{ key: `kt-snapshots/${FILE}`, lastModified: new Date('2026-10-14T03:05:00Z') }]
  })
  const outcome = await uploadLatestKtSnapshot(deps)

  assert.equal(outcome.skipped, 'already-uploaded')
  assert.equal(metricValue('nyx_kt_snapshot_upload_total', { result: 'skipped' }), 1)
  assert.equal(metricValue('nyx_kt_snapshot_upload_total', { result: 'ok' }), 0)
  assert.equal(
    metricValue('nyx_kt_snapshot_remote_latest_timestamp_seconds'),
    Math.floor(Date.parse('2026-10-14T03:05:00Z') / 1000)
  )
})

test('R2 freshness uses the upload time when the NEW archive is really uploaded', async () => {
  resetMetricsForTests()
  const { state, deps } = harness()
  await uploadLatestKtSnapshot(deps)

  assert.equal(state.put.length, 1)
  assert.equal(metricValue('nyx_kt_snapshot_upload_total', { result: 'ok' }), 1)
  assert.equal(
    metricValue('nyx_kt_snapshot_remote_latest_timestamp_seconds'),
    Math.floor(Date.parse('2026-10-14T04:00:00Z') / 1000)
  )
})

test('R2 listing fails + upload fails: NO freshness claim', async () => {
  resetMetricsForTests()
  const { deps } = harness({ failList: true, failPut: true })
  const outcome = await uploadLatestKtSnapshot(deps)

  assert.equal(outcome.uploaded, null)
  assert.equal(outcome.errors.length, 2)
  assert.equal(metricValue('nyx_kt_snapshot_remote_latest_timestamp_seconds'), 0)
  const gaugeSamples = renderMetricsText()
    .split('\n')
    .filter((line) => line.startsWith('nyx_kt_snapshot_remote_latest_timestamp_seconds '))
  assert.deepEqual(gaugeSamples, [], 'freshness unknown → no sample claimed')
})

test('parseKtSnapshotManifest accepts the kt-query shape and rejects the rest', () => {
  const parsed = parseKtSnapshotManifest(JSON.stringify(MANIFEST))
  assert.deepEqual(parsed, MANIFEST)
  assert.equal(parseKtSnapshotManifest(JSON.stringify({ ...MANIFEST, file: '/etc/passwd' })), null)
  assert.equal(
    parseKtSnapshotManifest(JSON.stringify({ ...MANIFEST, file: 'kt-snapshot-2026.tar.gz' })),
    null
  )
  assert.equal(parseKtSnapshotManifest('[]'), null)
})
