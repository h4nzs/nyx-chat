// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  resolveR2Endpoint,
  putR2Object,
  headR2Object,
  getPresignedDownloadUrl,
  getPresignedUploadUrl,
  deleteR2File,
  deleteObjectsFailure
} from '../src/utils/r2.js'

test('no R2_ENDPOINT: Cloudflare R2 endpoint from the account id', () => {
  assert.equal(
    resolveR2Endpoint({ r2Endpoint: '', r2AccountId: 'abc123' }),
    'https://abc123.r2.cloudflarestorage.com'
  )
})

test('R2_ENDPOINT eksplisit menang (MinIO)', () => {
  assert.equal(
    resolveR2Endpoint({ r2Endpoint: 'http://127.0.0.1:9000', r2AccountId: 'abc123' }),
    'http://127.0.0.1:9000'
  )
})

test('trailing slash is dropped so path-style does not yield //bucket', () => {
  assert.equal(
    resolveR2Endpoint({ r2Endpoint: 'http://minio:9000///', r2AccountId: '' }),
    'http://minio:9000'
  )
})

test('spaces around values do not enter the endpoint', () => {
  assert.equal(
    resolveR2Endpoint({ r2Endpoint: '  http://minio:9000  ', r2AccountId: '' }),
    'http://minio:9000'
  )
})

test('a partial DeleteObjects must be visible as an error, not success', () => {
  assert.equal(deleteObjectsFailure(undefined), null)
  assert.equal(deleteObjectsFailure([]), null)
  const error = deleteObjectsFailure([
    { Key: 'attachments/a', Code: 'AccessDenied' },
    { Key: 'attachments/b', Code: 'InternalError' }
  ])
  assert.ok(error instanceof Error)
  assert.match(error.message, /2 objects/)
  assert.match(error.message, /attachments\/a/)
})

const minioSmoke = process.env.NYX_R2_SMOKE === '1'

test(
  'S3-compatible (MinIO/rclone): presign PUT/GET, HEAD, and DELETE really work',
  {
    skip: minioSmoke ? false : 'set NYX_R2_SMOKE=1 + R2_ENDPOINT/credentials to run'
  },
  async () => {
    const key = `smoke/${randomUUID()}.txt`
    const presignedKey = `smoke/${randomUUID()}-presigned.txt`
    const body = 'nyx-r2-smoke'
    const contentType = 'text/plain'

    if (process.env.NYX_R2_SMOKE_CREATE_BUCKET === '1') {
      const { CreateBucketCommand } = await import('@aws-sdk/client-s3')
      const { s3Client } = await import('../src/utils/r2.js')
      try {
        await s3Client.send(new CreateBucketCommand({ Bucket: process.env.R2_BUCKET_NAME }))
      } catch (error) {
        const name = (error as { name?: string }).name
        if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error
      }
    }

    try {
      await putR2Object(key, new TextEncoder().encode(body), contentType)
      assert.deepEqual(await headR2Object(key), { contentLength: body.length })

      const download = await fetch(await getPresignedDownloadUrl(key))
      assert.equal(download.status, 200)
      assert.equal(await download.text(), body)

      const uploadUrl = await getPresignedUploadUrl(presignedKey, contentType, 300, body.length)
      const upload = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body
      })
      assert.equal(upload.status, 200)
      assert.deepEqual(await headR2Object(presignedKey), { contentLength: body.length })

      const uploaded = await fetch(await getPresignedDownloadUrl(presignedKey))
      assert.equal(await uploaded.text(), body)
    } finally {
      await deleteR2File(key)
      await deleteR2File(presignedKey)
    }

    assert.equal(await headR2Object(key), null)
    assert.equal(await headR2Object(presignedKey), null)
  }
)
