// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test'
import assert from 'node:assert/strict'

import { maxEncryptedFileSize } from '@nyx/shared'
import {
  UPLOAD_RETENTION_MAX_SECONDS,
  UPLOAD_URL_TTL_MAX_SECONDS,
  UPLOAD_URL_TTL_MIN_SECONDS,
  buildObjectKey,
  clampFileRetentionSeconds,
  clampUploadUrlTtl,
  isValidObjectKey,
  expectedMultipartPartSize,
  finalUploadDeleteAt,
  multipartPartCount,
  objectKeyToken,
  pendingUploadDeleteAt,
  PENDING_UPLOAD_TTL_SECONDS,
  resolveUploadPolicy,
  signMultipartSession,
  validateUploadSize,
  verifyMultipartSession,
  verifyObjectKeyToken
} from '../src/utils/uploadLimits.js'

const MB = 1024 * 1024

test('per-folder caps match the policy (including padding and secretstream framing)', () => {
  assert.deepEqual(resolveUploadPolicy('avatars'), {
    baseMaxBytes: 5 * MB,
    allowedMaxBytes: maxEncryptedFileSize(5 * MB)
  })
  assert.equal(resolveUploadPolicy('groups').baseMaxBytes, 5 * MB)
  assert.equal(resolveUploadPolicy('attachments').baseMaxBytes, 500 * MB)
  assert.equal(resolveUploadPolicy('misc').baseMaxBytes, 500 * MB)
  assert.equal(resolveUploadPolicy('burner').baseMaxBytes, 50 * MB)
  assert.equal(resolveUploadPolicy('stories').baseMaxBytes, 50 * MB)
})

test('fileSize required: empty, zero, negative, or non-number rejected', () => {
  const policy = resolveUploadPolicy('attachments')
  for (const raw of [undefined, null, '', 0, -1, 1.5, 'abc', Number.NaN]) {
    const verdict = validateUploadSize(raw, policy)
    assert.equal(verdict.ok, false, String(raw))
    assert.equal(verdict.ok === false && verdict.error, 'FILE_SIZE_REQUIRED', String(raw))
  }
})

test('a string fileSize from the body is still accepted (loose form/JSON)', () => {
  const policy = resolveUploadPolicy('avatars')
  const verdict = validateUploadSize('2048', policy)
  assert.deepEqual(verdict, { ok: true, size: 2048, maxMB: 5 })
})

test('exactly at the limit accepted, one byte over rejected', () => {
  const policy = resolveUploadPolicy('attachments')
  assert.equal(validateUploadSize(policy.allowedMaxBytes, policy).ok, true)

  const over = validateUploadSize(policy.allowedMaxBytes + 1, policy)
  assert.equal(over.ok, false)
  assert.equal(over.ok === false && over.error, 'FILE_TOO_LARGE')
  assert.equal(over.ok === false && over.maxMB, 500)
})

test('the approved size is also signed into the presigned URL', async () => {
  process.env.R2_ACCOUNT_ID ||= 'test-account'
  process.env.R2_ACCESS_KEY_ID ||= 'AKIATEST'
  process.env.R2_SECRET_ACCESS_KEY ||= 'test-secret'
  process.env.R2_BUCKET_NAME ||= 'nyx-test'

  const { getPresignedUploadPartUrl, getPresignedUploadUrl } = await import('../src/utils/r2.js')

  const sized = await getPresignedUploadUrl(
    'attachments/x.bin',
    'application/octet-stream',
    300,
    4096
  )
  const sizedHeaders = new URL(sized).searchParams.get('X-Amz-SignedHeaders') ?? ''
  assert.match(sizedHeaders, /(^|;)content-length(;|$)/, 'content-length is signed too')
  assert.match(sizedHeaders, /content-type/, 'content-type stays signed')

  const unsized = await getPresignedUploadUrl('attachments/x.bin', 'application/octet-stream', 300)
  const unsizedHeaders = new URL(unsized).searchParams.get('X-Amz-SignedHeaders') ?? ''
  assert.doesNotMatch(
    unsizedHeaders,
    /content-length/,
    'presign without a limit does not lock the size'
  )

  const partUrl = await getPresignedUploadPartUrl('attachments/x', 'upload-1', 1, 300, 8 * MB)
  const partHeaders = new URL(partUrl).searchParams.get('X-Amz-SignedHeaders') ?? ''
  assert.match(partHeaders, /(^|;)content-length(;|$)/, 'multipart part size is signed too')
})

test('the 50 MB burner limit is reported for the error message', () => {
  const policy = resolveUploadPolicy('burner')
  const verdict = validateUploadSize(60 * MB, policy)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.ok === false && verdict.maxMB, 50)
})

test('urlTtl di-clamp ke [60 s, 15 mnt]', () => {
  assert.equal(clampUploadUrlTtl(1), UPLOAD_URL_TTL_MIN_SECONDS)
  assert.equal(clampUploadUrlTtl(31_536_000), UPLOAD_URL_TTL_MAX_SECONDS)
  assert.equal(clampUploadUrlTtl('120'), 120)
  assert.equal(clampUploadUrlTtl(undefined), 300, 'default stays 5 minutes')
  assert.equal(clampUploadUrlTtl('abc'), 300)
  assert.equal(clampUploadUrlTtl(Number.NaN), 300)
})

test('fileRetention is capped at 30 days and unreasonable values become 0', () => {
  assert.equal(clampFileRetentionSeconds(60), 60)
  assert.equal(clampFileRetentionSeconds(365 * 24 * 60 * 60), UPLOAD_RETENTION_MAX_SECONDS)
  assert.equal(clampFileRetentionSeconds(0), 0)
  assert.equal(clampFileRetentionSeconds(-5), 0)
  assert.equal(clampFileRetentionSeconds('nope'), 0)
  assert.equal(clampFileRetentionSeconds(undefined), 0)
})

const USER = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-2222-4333-8444-555555555555'
const KEY = 'attachments/0f8fad5b-d9cb-469f-a165-70867728950e'
const SECRET = 'test-r2-key-secret'

test('[T2] random upload key: no userId and no extension', () => {
  const key = buildObjectKey('attachments', USER)
  assert.equal(key, `attachments/${USER}`)
  assert.doesNotMatch(key.split('/')[1]!, /[.]/)
  const random = buildObjectKey('attachments')
  assert.match(random, /^attachments\/[0-9a-f-]{36}$/)
  assert.equal(isValidObjectKey(random), true)
})

test('key shape: known folder + uuid, no traversal/stray segments/extension', () => {
  assert.equal(isValidObjectKey(KEY), true)
  assert.equal(isValidObjectKey('burner/0f8fad5b-d9cb-469f-a165-70867728950e'), true)
  assert.equal(
    isValidObjectKey(`avatars/${USER}-abc.jpg`),
    false,
    'the old extension format is rejected'
  )
  assert.equal(isValidObjectKey('secrets/0f8fad5b-d9cb-469f-a165-70867728950e'), false)
  assert.equal(isValidObjectKey('attachments/../0f8fad5b-d9cb-469f-a165-70867728950e'), false)
  assert.equal(isValidObjectKey('attachments/x/0f8fad5b-d9cb-469f-a165-70867728950e'), false)
  assert.equal(isValidObjectKey('attachments/'), false)
  assert.equal(isValidObjectKey(42), false)
})

test('[T2] HMAC token: only its issued (userId, key) pair passes', () => {
  const token = objectKeyToken(USER, KEY, SECRET)
  assert.equal(verifyObjectKeyToken(USER, KEY, token, SECRET), true)
  assert.equal(verifyObjectKeyToken(OTHER, KEY, token, SECRET), false, 'other users rejected')
  assert.equal(verifyObjectKeyToken(USER, `${KEY}0`, token, SECRET), false, 'other keys rejected')
  assert.equal(verifyObjectKeyToken(USER, KEY, undefined, SECRET), false, 'no token rejected')
  assert.equal(verifyObjectKeyToken(USER, KEY, 'x'.repeat(token.length), SECRET), false)
  assert.equal(verifyObjectKeyToken(USER, KEY, token, 'secret-lain'), false)
})

test('pending uploads expire after seven days; confirmed permanent rows have no deleteAt', () => {
  const now = new Date('2026-12-01T00:00:00.000Z')
  assert.equal(
    pendingUploadDeleteAt(now).getTime() - now.getTime(),
    PENDING_UPLOAD_TTL_SECONDS * 1000
  )
  assert.equal(finalUploadDeleteAt(0, now), null)
  assert.equal(finalUploadDeleteAt(60, now)?.getTime(), now.getTime() + 60_000)
})

test('multipart session token binds key, size, checksum and owner', () => {
  const checksum = 'a'.repeat(64)
  const session = {
    ownerId: USER,
    key: KEY,
    uploadId: 'upload-1',
    fileSize: 16 * MB,
    partSize: 8 * MB,
    checksum,
    fileRetention: 0,
    folder: 'attachments' as const
  }
  const token = signMultipartSession(session, SECRET)
  assert.deepEqual(verifyMultipartSession(token, SECRET), session)
  assert.equal(verifyMultipartSession(token, 'other-secret'), null)
  assert.equal(verifyMultipartSession(`${token}x`, SECRET), null)
  const last = token.at(-1) === 'a' ? 'b' : 'a'
  assert.equal(verifyMultipartSession(`${token.slice(0, -1)}${last}`, SECRET), null)
})

test('multipart part sizes cover the final short part and reject outside part numbers', () => {
  const partSize = 8 * MB
  const fileSize = 17 * MB
  assert.equal(multipartPartCount(fileSize, partSize), 3)
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 1), partSize)
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 3), 1 * MB)
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 0), null)
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 4), null)
})
