// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// The client mints the token; the server stores only HMAC(pepper, conversationId || commitment).

import { createHash } from 'node:crypto'
import { pepperedIdentifier } from './atRestSecrets.js'
import { hashGroupToken } from './groupTokens.js'
import { rateLimitKey, type EvalLikeClient } from './redisResilience.js'

export const PP_SUITE = 'nyx-pp-token-v1'
export const PP_TOKEN_TTL_SEC = 24 * 60 * 60
export const PP_MAX_ISSUE_PER_REQUEST = 10
export const PP_ISSUE_LIMIT = { limit: 30, windowSeconds: 60 * 60 } as const
export const PP_TOKEN_BYTES = 32
export const PP_COMMITMENT_BYTES = 32
// Mailbox send proofs rotate daily (opaque handle + epoch), so redemption needs
// no conversation id. The client and server compute the same UTC day index.
export const PP_MAILBOX_EPOCH_MS = 24 * 60 * 60 * 1000
export function ppMailboxEpoch(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / PP_MAILBOX_EPOCH_MS)
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function fromB64url(value: unknown, expectedBytes: number): Uint8Array | null {
  if (typeof value !== 'string' || !B64URL_RE.test(value)) return null
  try {
    const bytes = new Uint8Array(Buffer.from(value, 'base64url'))
    return bytes.length === expectedBytes ? bytes : null
  } catch {
    return null
  }
}

export function ppCommitmentForToken(token: unknown): Uint8Array | null {
  const bytes = fromB64url(token, PP_TOKEN_BYTES)
  if (!bytes) return null
  return new Uint8Array(createHash('sha256').update(bytes).digest())
}

export function decodePpCommitment(commitment: unknown): Uint8Array | null {
  return fromB64url(commitment, PP_COMMITMENT_BYTES)
}

function ppTag(conversationId: string, commitment: Uint8Array): string {
  // The key binds the token to the conversation; no raw token ever persists.
  return pepperedIdentifier(`pp-token:${conversationId}:${b64url(commitment)}`)
}

export interface PpIssueRedis {
  set(key: string, value: string, options: { EX: number; NX: true }): Promise<string | null>
}

export async function ppIssueCommitments(
  redis: PpIssueRedis,
  conversationId: string,
  commitments: readonly string[]
): Promise<number> {
  if (commitments.length === 0 || commitments.length > PP_MAX_ISSUE_PER_REQUEST) {
    throw new Error('PP_INVALID_COMMITMENT_COUNT')
  }

  const seen = new Set<string>()
  let accepted = 0
  for (const value of commitments) {
    const commitment = decodePpCommitment(value)
    if (!commitment) throw new Error('PP_INVALID_COMMITMENT')
    const key = `pp:issued:${ppTag(conversationId, commitment)}`
    if (seen.has(key)) return accepted
    seen.add(key)
    const stored = await redis.set(key, '1', { EX: PP_TOKEN_TTL_SEC, NX: true })
    if (!stored) return accepted
    accepted += 1
  }
  return accepted
}

export type PpRedeemResult = 'ok' | 'spent' | 'invalid'

export interface PpRedeemRedis extends PpIssueRedis {
  get(key: string): Promise<string | null>
}

export async function ppRedeemToken(
  redis: PpRedeemRedis,
  conversationId: string,
  token: string
): Promise<PpRedeemResult> {
  const commitment = ppCommitmentForToken(token)
  if (!commitment) return 'invalid'

  const tag = ppTag(conversationId, commitment)
  if (!(await redis.get(`pp:issued:${tag}`))) return 'invalid'

  const stored = await redis.set(`pp:spent:${tag}`, '1', { EX: PP_TOKEN_TTL_SEC, NX: true })
  return stored === 'OK' ? 'ok' : 'spent'
}

// Send proofs are epoch-bound: a proof minted for epoch N is rejected after rotation,
// and its spent key is scoped to that epoch so a replay in the same epoch fails.
function ppSendTag(conversationId: string, commitment: Uint8Array, epoch: number): string {
  return pepperedIdentifier(`pp-send:${conversationId}:${epoch}:${b64url(commitment)}`)
}

export async function ppIssueSendCommitments(
  redis: PpIssueRedis,
  conversationId: string,
  epoch: number,
  commitments: readonly string[]
): Promise<number> {
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('PP_INVALID_EPOCH')
  if (commitments.length === 0 || commitments.length > PP_MAX_ISSUE_PER_REQUEST) {
    throw new Error('PP_INVALID_COMMITMENT_COUNT')
  }

  const seen = new Set<string>()
  let accepted = 0
  for (const value of commitments) {
    const commitment = decodePpCommitment(value)
    if (!commitment) throw new Error('PP_INVALID_COMMITMENT')
    const key = `pp:send-issued:${ppSendTag(conversationId, commitment, epoch)}`
    if (seen.has(key)) return accepted
    seen.add(key)
    const stored = await redis.set(key, '1', { EX: PP_TOKEN_TTL_SEC, NX: true })
    if (!stored) return accepted
    accepted += 1
  }
  return accepted
}

export async function ppRedeemSendToken(
  redis: PpRedeemRedis,
  conversationId: string,
  epoch: number,
  token: string
): Promise<PpRedeemResult> {
  if (!Number.isSafeInteger(epoch) || epoch < 0) return 'invalid'
  const commitment = ppCommitmentForToken(token)
  if (!commitment) return 'invalid'

  const tag = ppSendTag(conversationId, commitment, epoch)
  if (!(await redis.get(`pp:send-issued:${tag}`))) return 'invalid'

  const stored = await redis.set(`pp:send-spent:${tag}`, '1', { EX: PP_TOKEN_TTL_SEC, NX: true })
  return stored === 'OK' ? 'ok' : 'spent'
}

// Sealed mailbox send proofs take the opaque recipient handle instead of a
// conversation id, plus the UTC-day epoch. Replay keys are handle+epoch+commitment.
const MAILBOX_HANDLE_RE = /^[A-Za-z0-9_-]{43}$/
function ppMailboxSendTag(recipientTag: string, commitment: Uint8Array, epoch: number): string {
  return pepperedIdentifier(`pp-mailbox-send:${recipientTag}:${epoch}:${b64url(commitment)}`)
}

export function resolveMailboxSendEpoch(
  nowMs: number = Date.now(),
  claimedEpoch?: number
): { ok: true; epoch: number } | { ok: false; error: 'PP_EPOCH_MISMATCH' } {
  const epoch = ppMailboxEpoch(nowMs)
  if (claimedEpoch !== undefined && claimedEpoch !== epoch) {
    return { ok: false, error: 'PP_EPOCH_MISMATCH' }
  }
  return { ok: true, epoch }
}

export async function ppIssueHandleSendCommitments(
  redis: PpIssueRedis,
  recipientTag: string,
  epoch: number,
  commitments: readonly string[]
): Promise<number> {
  if (!MAILBOX_HANDLE_RE.test(recipientTag)) throw new Error('PP_INVALID_HANDLE')
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('PP_INVALID_EPOCH')
  if (commitments.length === 0 || commitments.length > PP_MAX_ISSUE_PER_REQUEST) {
    throw new Error('PP_INVALID_COMMITMENT_COUNT')
  }

  const seen = new Set<string>()
  let accepted = 0
  for (const value of commitments) {
    const commitment = decodePpCommitment(value)
    if (!commitment) throw new Error('PP_INVALID_COMMITMENT')
    const key = `pp:mailbox-send-issued:${ppMailboxSendTag(recipientTag, commitment, epoch)}`
    if (seen.has(key)) return accepted
    seen.add(key)
    const stored = await redis.set(key, '1', { EX: PP_TOKEN_TTL_SEC, NX: true })
    if (!stored) return accepted
    accepted += 1
  }
  return accepted
}

export type PpConsumeResult = 'ok' | 'spent' | 'invalid' | 'rate_limited'

export type PpConsumeRedis = EvalLikeClient

// One atomic check + per-tag rate limits + redeem, so two concurrent sends cannot
// both observe an unspent proof or race past the quota.
export const PP_CONSUME_HANDLE_SEND_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 'invalid'
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 'spent'
end
local n = tonumber(ARGV[1])
local limited = false
for i = 3, 2 + n do
  local current = redis.call('INCR', KEYS[i])
  if current == 1 then
    redis.call('EXPIRE', KEYS[i], ARGV[2])
  end
  if current > tonumber(ARGV[3]) then
    limited = true
  end
end
if limited then
  return 'rate_limited'
end
for i = 3 + n, 2 + 2 * n do
  local current = redis.call('INCR', KEYS[i])
  if current == 1 then
    redis.call('EXPIRE', KEYS[i], ARGV[4])
  end
  if current > tonumber(ARGV[5]) then
    limited = true
  end
end
if limited then
  return 'rate_limited'
end
local stored = redis.call('SET', KEYS[2], '1', 'NX', 'EX', tonumber(ARGV[6]))
if not stored then
  return 'spent'
end
return 'ok'
`

export async function ppConsumeHandleSendToken(
  redis: PpConsumeRedis,
  input: {
    recipientTag: string
    epoch: number
    token: string
    tags: readonly string[]
    postLimit: { limit: number; windowSeconds: number }
    dailyLimit: { limit: number; windowSeconds: number }
  }
): Promise<PpConsumeResult> {
  if (!MAILBOX_HANDLE_RE.test(input.recipientTag)) return 'invalid'
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) return 'invalid'
  const commitment = ppCommitmentForToken(input.token)
  if (!commitment) return 'invalid'

  const uniqueTags = [...new Set(input.tags)]
  if (uniqueTags.length === 0 || uniqueTags.some((tag) => !MAILBOX_HANDLE_RE.test(tag))) {
    return 'invalid'
  }

  const tag = ppMailboxSendTag(input.recipientTag, commitment, input.epoch)
  const keys = [
    `pp:mailbox-send-issued:${tag}`,
    `pp:mailbox-send-spent:${tag}`,
    ...uniqueTags.map((value) => rateLimitKey(hashGroupToken(value), 'mailbox_post')),
    ...uniqueTags.map((value) => rateLimitKey(hashGroupToken(value), 'mailbox_post_daily'))
  ]
  const result = await redis.eval(PP_CONSUME_HANDLE_SEND_LUA, {
    keys,
    arguments: [
      String(uniqueTags.length),
      String(input.postLimit.windowSeconds),
      String(input.postLimit.limit),
      String(input.dailyLimit.windowSeconds),
      String(input.dailyLimit.limit),
      String(PP_TOKEN_TTL_SEC)
    ]
  })
  if (result === 'ok' || result === 'spent' || result === 'rate_limited') return result
  return 'invalid'
}
