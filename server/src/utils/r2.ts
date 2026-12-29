// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
  ListMultipartUploadsCommand,
  PutObjectCommandInput
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { env } from '../config.js'

export function resolveR2Endpoint(input: { r2Endpoint?: string; r2AccountId?: string }): string {
  const explicit = (input.r2Endpoint || '').trim().replace(/\/+$/, '')
  if (explicit) return explicit
  return `https://${input.r2AccountId || ''}.r2.cloudflarestorage.com`
}

export const s3Client = new S3Client({
  region: env.r2Endpoint ? 'us-east-1' : 'auto',
  endpoint: resolveR2Endpoint(env),
  credentials: {
    accessKeyId: env.r2AccessKeyId,
    secretAccessKey: env.r2SecretAccessKey
  },
  forcePathStyle: true
})

export const r2Configured = (): boolean =>
  Boolean(
    (env.r2AccountId || env.r2Endpoint) &&
    env.r2AccessKeyId &&
    env.r2SecretAccessKey &&
    env.r2BucketName
  )

// contentLength is signed into the presign, so R2 rejects a body of another size.
export const getPresignedUploadUrl = async (
  key: string,
  contentType: string,
  urlTtl: number = 600,
  contentLength?: number,
  deleteAt?: Date
) => {
  const commandInput: PutObjectCommandInput = {
    Bucket: env.r2BucketName,
    Key: key,
    ContentType: contentType,
    ChecksumAlgorithm: undefined
  }

  if (typeof contentLength === 'number' && contentLength > 0) {
    commandInput.ContentLength = contentLength
  }

  // No Expires header: the SDK would sign it and the browser never sends it.
  if (deleteAt) {
    commandInput.Metadata = {
      'delete-at': deleteAt.toISOString()
    }
  }

  const command = new PutObjectCommand(commandInput)

  const url = await getSignedUrl(s3Client, command, {
    expiresIn: urlTtl,
    signableHeaders: new Set(['content-type'])
  })

  return url
}

export const getPresignedDownloadUrl = async (key: string, urlTtl: number = 300) => {
  const command = new GetObjectCommand({
    Bucket: env.r2BucketName,
    Key: key
  })

  return await getSignedUrl(s3Client, command, { expiresIn: urlTtl })
}

export const putR2Object = async (
  key: string,
  body: Uint8Array,
  contentType = 'application/octet-stream'
) => {
  const command = new PutObjectCommand({
    Bucket: env.r2BucketName,
    Key: key,
    Body: body,
    ContentType: contentType
  })

  return await s3Client.send(command)
}

export const listR2Objects = async (
  prefix: string
): Promise<Array<{ key: string; lastModified?: Date; size?: number }>> => {
  const out: Array<{ key: string; lastModified?: Date; size?: number }> = []
  let continuationToken: string | undefined

  do {
    const page = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: env.r2BucketName,
        Prefix: prefix,
        ContinuationToken: continuationToken
      })
    )
    for (const object of page.Contents ?? []) {
      if (object.Key) {
        out.push({ key: object.Key, lastModified: object.LastModified, size: object.Size })
      }
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (continuationToken)

  return out
}

export const headR2Object = async (key: string): Promise<{ contentLength: number } | null> => {
  try {
    const head = await s3Client.send(
      new HeadObjectCommand({
        Bucket: env.r2BucketName,
        Key: key
      })
    )
    return { contentLength: typeof head.ContentLength === 'number' ? head.ContentLength : 0 }
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    const name = (error as { name?: string }).name
    if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return null
    throw error
  }
}

export const deleteR2File = async (key: string) => {
  const command = new DeleteObjectCommand({
    Bucket: env.r2BucketName,
    Key: key
  })

  return await s3Client.send(command)
}

export interface DeleteObjectsFailure {
  Key?: string
  Code?: string
}

// Delete ledger rows only when every object really went; otherwise the blob is orphaned.
export function deleteObjectsFailure(
  errors: DeleteObjectsFailure[] | undefined | null
): Error | null {
  if (!errors || errors.length === 0) return null
  const keys = errors
    .map((error) => error.Key)
    .filter((key): key is string => typeof key === 'string' && key.length > 0)
    .slice(0, 5)
  return new Error(
    `R2 delete failed for ${errors.length} objects${keys.length ? `: ${keys.join(', ')}` : ''}`
  )
}

export const deleteR2Files = async (keys: string[]) => {
  if (keys.length === 0) return

  const command = new DeleteObjectsCommand({
    Bucket: env.r2BucketName,
    Delete: {
      Objects: keys.map((Key) => ({ Key })),
      Quiet: true
    }
  })

  const result = await s3Client.send(command)
  const failure = deleteObjectsFailure(result.Errors)
  if (failure) throw failure
  return result
}

export const createR2MultipartUpload = async (
  key: string,
  contentType: string,
  deleteAt?: Date
): Promise<string> => {
  const result = await s3Client.send(
    new CreateMultipartUploadCommand({
      Bucket: env.r2BucketName,
      Key: key,
      ContentType: contentType,
      Metadata: deleteAt ? { 'delete-at': deleteAt.toISOString() } : undefined
    })
  )
  if (!result.UploadId) throw new Error('R2_MULTIPART_UPLOAD_ID_MISSING')
  return result.UploadId
}

export const getPresignedUploadPartUrl = async (
  key: string,
  uploadId: string,
  partNumber: number,
  urlTtl: number,
  contentLength: number
): Promise<string> => {
  const command = new UploadPartCommand({
    Bucket: env.r2BucketName,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
    ContentLength: contentLength
  })
  return await getSignedUrl(s3Client, command, { expiresIn: urlTtl })
}

export interface R2UploadedPart {
  PartNumber: number
  ETag: string
  Size?: number
}

export const listR2MultipartParts = async (
  key: string,
  uploadId: string
): Promise<R2UploadedPart[]> => {
  const out: R2UploadedPart[] = []
  let marker: string | undefined
  do {
    const page = await s3Client.send(
      new ListPartsCommand({
        Bucket: env.r2BucketName,
        Key: key,
        UploadId: uploadId,
        PartNumberMarker: marker
      })
    )
    for (const part of page.Parts ?? []) {
      if (typeof part.PartNumber === 'number' && typeof part.ETag === 'string') {
        out.push({ PartNumber: part.PartNumber, ETag: part.ETag, Size: part.Size })
      }
    }
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined
  } while (marker)
  return out.sort((a, b) => a.PartNumber - b.PartNumber)
}

export const completeR2MultipartUpload = async (
  key: string,
  uploadId: string,
  parts: Array<{ PartNumber: number; ETag: string }>
) => {
  return await s3Client.send(
    new CompleteMultipartUploadCommand({
      Bucket: env.r2BucketName,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts.map((part) => ({ PartNumber: part.PartNumber, ETag: part.ETag }))
      }
    })
  )
}

export const abortR2MultipartUpload = async (key: string, uploadId: string) => {
  await s3Client.send(
    new AbortMultipartUploadCommand({
      Bucket: env.r2BucketName,
      Key: key,
      UploadId: uploadId
    })
  )
}

export async function abortStaleMultipartUploads(olderThan: Date): Promise<number> {
  let aborted = 0
  const failures: string[] = []
  let keyMarker: string | undefined
  let uploadIdMarker: string | undefined
  do {
    const page = await s3Client.send(
      new ListMultipartUploadsCommand({
        Bucket: env.r2BucketName,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker
      })
    )
    for (const upload of page.Uploads ?? []) {
      if (!upload.Key || !upload.UploadId) continue
      if (upload.Initiated && upload.Initiated.getTime() > olderThan.getTime()) continue
      try {
        await abortR2MultipartUpload(upload.Key, upload.UploadId)
        aborted += 1
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    uploadIdMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined
  } while (keyMarker)
  if (failures.length > 0) {
    throw new Error(`Failed to abort ${failures.length} stale multipart upload(s): ${failures[0]}`)
  }
  return aborted
}

const isNotFound = (error: unknown): boolean => {
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
  const name = (error as { name?: string }).name
  return status === 404 || name === 'NotFound' || name === 'NoSuchKey'
}

// Streams the stored ciphertext so a retried upload can be checked against the client digest.
export async function getR2ObjectSha256(
  key: string
): Promise<{ sha256: string; size: number } | null> {
  try {
    const result = await s3Client.send(
      new GetObjectCommand({
        Bucket: env.r2BucketName,
        Key: key
      })
    )
    if (!result.Body) return null
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
      const bytes = Buffer.from(chunk)
      hash.update(bytes)
      size += bytes.length
    }
    return { sha256: hash.digest('hex'), size }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}
