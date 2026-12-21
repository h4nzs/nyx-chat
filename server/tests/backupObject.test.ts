// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  BACKUP_DEFAULT_URL_TTL,
  BACKUP_FILE_EXTENSION,
  BACKUP_MAX_BYTES,
  BACKUP_MAX_URL_TTL,
  BACKUP_MIN_URL_TTL,
  BACKUP_OBJECT_PREFIX,
  backupSizeLimit,
  clampBackupUrlTtl,
  deriveBackupObjectKey,
  validateBackupUpload
} from '../src/utils/backupObject.js'

const SECRET = 'unit-test-backup-secret'
const USER = '11111111-2222-3333-4444-555555555555'

test('object keys are deterministic and in the private folder', () => {
  const a = deriveBackupObjectKey(SECRET, USER)
  const b = deriveBackupObjectKey(SECRET, USER)
  assert.equal(a, b, 'repeated calls must be identical')
  assert.ok(a.startsWith(BACKUP_OBJECT_PREFIX), 'must be in the backups/ folder')
  assert.ok(a.endsWith(`.${BACKUP_FILE_EXTENSION}`), 'must end with .nyxbak')
  assert.match(a, /^backups\/[0-9a-f]{64}\.nyxbak$/, 'content is only 64 hex characters')
})

test('object keys do not leak userId', () => {
  const key = deriveBackupObjectKey(SECRET, USER)
  assert.ok(!key.includes(USER), 'userId must not appear in the key')
  assert.ok(!key.includes('11111111'), 'even part of the userId must not appear')
})

test('different user → different key; different secret → different key', () => {
  const other = deriveBackupObjectKey(SECRET, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  assert.notEqual(deriveBackupObjectKey(SECRET, USER), other)
  assert.notEqual(deriveBackupObjectKey('other-secret', USER), deriveBackupObjectKey(SECRET, USER))
})

test('empty secret/userId rejected (fail-closed)', () => {
  assert.throws(() => deriveBackupObjectKey('', USER))
  assert.throws(() => deriveBackupObjectKey(SECRET, ''))
})

test('one quota for every account', () => {
  assert.equal(backupSizeLimit(), BACKUP_MAX_BYTES)
})

test('presigned TTL is clamped to a safe range', () => {
  assert.equal(clampBackupUrlTtl(undefined), BACKUP_DEFAULT_URL_TTL)
  assert.equal(clampBackupUrlTtl('not-a-number'), BACKUP_DEFAULT_URL_TTL)
  assert.equal(clampBackupUrlTtl(1), BACKUP_MIN_URL_TTL)
  assert.equal(clampBackupUrlTtl(99999), BACKUP_MAX_URL_TTL)
  assert.equal(clampBackupUrlTtl('600'), 600)
  assert.equal(clampBackupUrlTtl(480.9), 480)
})

test('validateBackupUpload accepts a size within the quota', () => {
  const decision = validateBackupUpload(1024, 120)
  assert.equal(decision.ok, true)
  assert.deepEqual(decision, { ok: true, size: 1024, urlTtl: 120 })
})

test('validateBackupUpload rejects an invalid size', () => {
  for (const bad of [undefined, null, 'x', 0, -5, Number.NaN]) {
    const decision = validateBackupUpload(bad, 300)
    assert.equal(decision.ok, false, `size=${String(bad)} must be rejected`)
    if (!decision.ok) assert.equal(decision.status, 400)
  }
})

test('the quota is enforced at the single limit', () => {
  const atLimit = validateBackupUpload(BACKUP_MAX_BYTES, 300)
  assert.equal(atLimit.ok, true)

  const over = validateBackupUpload(BACKUP_MAX_BYTES + 1, 300)
  assert.equal(over.ok, false)
  if (!over.ok) assert.match(over.error, /too large/i)
})

test('fractional sizes are truncated to integers', () => {
  const decision = validateBackupUpload(1234.9, 300)
  assert.equal(decision.ok, true)
  if (decision.ok) assert.equal(decision.size, 1234)
})

test('account deleted → cloud backup objects are also deleted (before the user row is deleted)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const users = readFileSync(path.join(here, '../src/routes/users.ts'), 'utf8')
  const sweeper = readFileSync(path.join(here, '../src/jobs/systemSweeper.ts'), 'utf8')
  const ledger = readFileSync(path.join(here, '../src/utils/uploadsLedger.ts'), 'utf8')
  const backupRoute = readFileSync(path.join(here, '../src/routes/backup.ts'), 'utf8')

  assert.match(
    users,
    /purgeUserCloudObjects\(prisma as unknown as UploadLedgerDb, userId\)/,
    'DELETE /me must use the shared cloud object purge'
  )
  assert.match(
    sweeper,
    /purgeUserCloudObjects\(ledgerDb, userId\)/,
    'the dead-man switch must use the shared cloud object purge'
  )
  assert.match(
    ledger,
    /deriveBackupObjectKey\(env\.backupKeySecret, userId\)/,
    "the helper must derive the account's backup object keys"
  )
  assert.match(
    ledger,
    /deleteObjects\(\[deriveBackupObjectKey\(env\.backupKeySecret, userId\)\]\)/,
    'the helper must delete backup objects (not just attachments)'
  )

  const cleanupIndex = users.indexOf('await purgeUserCloudObjects(')
  const deleteUserIndex = users.indexOf('await deleteUserWithTombstone(')
  assert.match(
    users,
    /deleteUserWithTombstone\(prisma as unknown as UserDeletionDb, \{/,
    'user row is still deleted through the tombstone helper'
  )
  assert.ok(cleanupIndex >= 0 && deleteUserIndex >= 0, 'both steps must exist')
  assert.ok(cleanupIndex < deleteUserIndex, 'delete the backup before the user row is deleted')

  const accountDeletion = readFileSync(path.join(here, '../src/utils/accountDeletion.ts'), 'utf8')
  assert.match(accountDeletion, /tx\.user\.deleteMany\(\{ where: \{ id: input\.userId \} \}\)/)

  assert.match(backupRoute, /router\.delete\('\/', requireAuth, generalLimiter/)
  assert.match(backupRoute, /deriveBackupObjectKey\(env\.backupKeySecret, userId\)/)
  assert.match(backupRoute, /await deleteR2File\(key\)/)
})
