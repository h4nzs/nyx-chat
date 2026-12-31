// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { PollState, PollVote } from '@nyx/shared'

export const POLL_QUESTION_MAX_LENGTH = 100
export const POLL_OPTION_MAX_LENGTH = 100
export const POLL_OPTIONS_MIN_COUNT = 2
export const POLL_OPTIONS_MAX_COUNT = 10

export interface PollCreatePayload {
  type: 'poll'
  question: string
  options: string[]
  allowMultiple: boolean
}

export interface PollVotePayload {
  type: 'poll_vote'
  targetMessageId: string
  optionIndexes: number[]
  voteCount: number
}

export interface PollTerminatePayload {
  type: 'poll_terminate'
  targetMessageId: string
}

export interface PollResults {
  totalVoters: number
  options: Array<{ index: number; count: number; percentage: number }>
}

function parseJsonObject(content: string | null | undefined): Record<string, unknown> | null {
  if (!content) return null
  const trimmed = content.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export function parsePollCreatePayload(
  content: string | null | undefined
): PollCreatePayload | null {
  const data = parseJsonObject(content)
  if (!data || data.type !== 'poll') return null
  if (typeof data.question !== 'string') return null
  if (!Array.isArray(data.options)) return null
  if (data.allowMultiple !== undefined && typeof data.allowMultiple !== 'boolean') return null

  const question = data.question.trim()
  if (question.length === 0 || question.length > POLL_QUESTION_MAX_LENGTH) return null

  if (
    data.options.length < POLL_OPTIONS_MIN_COUNT ||
    data.options.length > POLL_OPTIONS_MAX_COUNT
  ) {
    return null
  }

  const options: string[] = []
  for (const option of data.options) {
    if (typeof option !== 'string') return null
    const normalized = option.trim()
    if (normalized.length === 0 || normalized.length > POLL_OPTION_MAX_LENGTH) return null
    options.push(normalized)
  }

  return {
    type: 'poll',
    question,
    options,
    allowMultiple: data.allowMultiple === true
  }
}

export function parsePollVotePayload(content: string | null | undefined): PollVotePayload | null {
  const data = parseJsonObject(content)
  if (!data || data.type !== 'poll_vote') return null
  if (typeof data.targetMessageId !== 'string' || data.targetMessageId.length === 0) return null
  if (!Array.isArray(data.optionIndexes)) return null
  if (!data.optionIndexes.every((index) => Number.isInteger(index) && index >= 0)) return null
  const optionIndexes = data.optionIndexes as number[]
  if (new Set(optionIndexes).size !== optionIndexes.length) return null
  if (
    typeof data.voteCount !== 'number' ||
    !Number.isInteger(data.voteCount) ||
    data.voteCount < 0
  ) {
    return null
  }
  return {
    type: 'poll_vote',
    targetMessageId: data.targetMessageId,
    optionIndexes: optionIndexes.slice(),
    voteCount: data.voteCount
  }
}

export function parsePollTerminatePayload(
  content: string | null | undefined
): PollTerminatePayload | null {
  const data = parseJsonObject(content)
  if (!data || data.type !== 'poll_terminate') return null
  if (typeof data.targetMessageId !== 'string' || data.targetMessageId.length === 0) return null
  return { type: 'poll_terminate', targetMessageId: data.targetMessageId }
}

export function createPollState(payload: PollCreatePayload, authorId: string): PollState {
  return {
    question: payload.question,
    options: payload.options.slice(),
    allowMultiple: payload.allowMultiple,
    authorId,
    votes: [],
    terminated: false
  }
}

function normalizeVote(poll: PollState, userId: string, vote: PollVote): PollVote | null {
  if (typeof userId !== 'string' || userId.length === 0) return null
  if (
    typeof vote.voteCount !== 'number' ||
    !Number.isInteger(vote.voteCount) ||
    vote.voteCount < 0
  ) {
    return null
  }
  if (!Array.isArray(vote.optionIndexes)) return null
  if (!vote.optionIndexes.every((index) => Number.isInteger(index) && index >= 0)) return null
  if (new Set(vote.optionIndexes).size !== vote.optionIndexes.length) return null
  if (vote.optionIndexes.some((index) => index >= poll.options.length)) return null
  if (!poll.allowMultiple && vote.optionIndexes.length > 1) return null
  const optionIndexes = vote.optionIndexes.slice().sort((a, b) => a - b)
  return { userId, optionIndexes, voteCount: vote.voteCount }
}

export function applyPollVote(poll: PollState, userId: string, vote: PollVote): PollState {
  if (poll.terminated) return poll
  const normalized = normalizeVote(poll, userId, vote)
  if (!normalized) return poll
  const existing = poll.votes.find((entry) => entry.userId === userId)
  // Latest vote wins: equal or older counts are duplicates/out-of-order.
  if (existing && existing.voteCount >= normalized.voteCount) return poll
  const votes = poll.votes.filter((entry) => entry.userId !== userId)
  votes.push(normalized)
  votes.sort((a, b) => a.userId.localeCompare(b.userId))
  return { ...poll, votes }
}

export function applyPollTerminate(poll: PollState, userId: string): PollState {
  if (poll.terminated) return poll
  if (!userId || poll.authorId !== userId) return poll
  return { ...poll, terminated: true }
}

export function getUserVote(poll: PollState, userId: string): PollVote | undefined {
  return poll.votes.find((vote) => vote.userId === userId)
}

export function computePollResults(poll: PollState): PollResults {
  const counts = poll.options.map(() => 0)
  let totalVoters = 0
  for (const vote of poll.votes) {
    const validIndexes = vote.optionIndexes.filter(
      (index) => Number.isInteger(index) && index >= 0 && index < counts.length
    )
    if (validIndexes.length === 0) continue
    totalVoters += 1
    for (const index of validIndexes) counts[index] = (counts[index] ?? 0) + 1
  }
  return {
    totalVoters,
    options: counts.map((count, index) => ({
      index,
      count,
      percentage: totalVoters > 0 ? Math.round((count / totalVoters) * 100) : 0
    }))
  }
}
