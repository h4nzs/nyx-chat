// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Report-reveal verification (docs/45 8F): the server only learns the sender
// account when a recipient presents a signed NYX-SS1 sender assertion.

import {
  ML_DSA_65_PUBLIC_KEY_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  SEALED_SENDER_KINDS,
  sealedSenderBase64UrlToBytes,
  verifySealedSenderAssertion,
  type SealedSenderKind
} from '@nyx/shared'

export interface RevealedSenderAssertion {
  kind: string
  conversationId: string
  recipientHandle: string
  content: string
  bucket: number
  senderUserId: string
  senderSigningKeyV2: string
  sig: string
}

export type ReportRevealResult =
  | { ok: true; senderUserId: string }
  | { ok: false; error: 'SEALED_SENDER_SIGNATURE_INVALID' }

export interface ReportRevealDb {
  device: {
    findFirst(args: {
      where: { userId: string; signingKeyV2: Buffer }
      select: { id: true }
    }): Promise<{ id: string } | null>
  }
}

export interface ReportRevealStore extends ReportRevealDb {
  report: {
    create(args: {
      data: {
        kind: 'USER'
        reporterSealed: string
        reportedSealed: string
        detailsSealed: string
        expiresAt: Date
      }
      select: { id: true; createdAt: true }
    }): Promise<{ id: string; createdAt: Date }>
  }
}

export type RevealedReportResult =
  | { ok: true; report: { id: string; createdAt: Date } }
  | { ok: false; error: 'SEALED_SENDER_SIGNATURE_INVALID' }

function decodeStrict(value: string): Uint8Array | null {
  try {
    return sealedSenderBase64UrlToBytes(value)
  } catch {
    return null
  }
}

export function verifyRevealedSenderAssertion(input: RevealedSenderAssertion): ReportRevealResult {
  if (!SEALED_SENDER_KINDS.includes(input.kind as SealedSenderKind)) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }
  if (
    typeof input.conversationId !== 'string' ||
    input.conversationId.length === 0 ||
    input.conversationId.length > 64
  ) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }
  if (typeof input.content !== 'string' || input.content.length === 0) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }
  if (!Number.isSafeInteger(input.bucket) || input.bucket < 0) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }
  if (
    typeof input.senderUserId !== 'string' ||
    input.senderUserId.length === 0 ||
    input.senderUserId.length > 64
  ) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }

  const signingKey = decodeStrict(input.senderSigningKeyV2)
  const signature = decodeStrict(input.sig)
  if (
    !signingKey ||
    signingKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES ||
    !signature ||
    signature.length !== ML_DSA_65_SIGNATURE_BYTES
  ) {
    return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  }
  const valid = verifySealedSenderAssertion(
    {
      kind: input.kind as SealedSenderKind,
      conversationId: input.conversationId,
      recipientHandle: input.recipientHandle,
      content: input.content,
      bucket: input.bucket
    },
    signature,
    signingKey
  )
  if (!valid) return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  return { ok: true, senderUserId: input.senderUserId }
}

// A self-signed assertion only proves possession of its key. The report may
// name senderUserId only when that account owns a device with this key.
export async function isRevealedSenderKeyBound(
  db: ReportRevealDb,
  input: { senderUserId: string; senderSigningKeyV2: string }
): Promise<boolean> {
  const signingKey = decodeStrict(input.senderSigningKeyV2)
  if (!signingKey || signingKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) return false
  try {
    const row = await db.device.findFirst({
      where: { userId: input.senderUserId, signingKeyV2: Buffer.from(signingKey) },
      select: { id: true }
    })
    return row !== null
  } catch {
    return false
  }
}

export async function createRevealedSenderReport(
  db: ReportRevealStore,
  input: RevealedSenderAssertion & { reason?: string },
  options: {
    reporterId: string
    expiresAt: Date
    seal: (value: string) => Promise<string>
  }
): Promise<RevealedReportResult> {
  const verified = verifyRevealedSenderAssertion(input)
  if (!verified.ok) return verified
  const keyBound = await isRevealedSenderKeyBound(db, {
    senderUserId: verified.senderUserId,
    senderSigningKeyV2: input.senderSigningKeyV2
  })
  if (!keyBound) return { ok: false, error: 'SEALED_SENDER_SIGNATURE_INVALID' }
  const report = await db.report.create({
    data: {
      kind: 'USER',
      reporterSealed: await options.seal(options.reporterId),
      reportedSealed: await options.seal(verified.senderUserId),
      detailsSealed: await options.seal(input.reason?.trim() || 'Sealed sender report'),
      expiresAt: options.expiresAt
    },
    select: { id: true, createdAt: true }
  })
  return { ok: true, report }
}
