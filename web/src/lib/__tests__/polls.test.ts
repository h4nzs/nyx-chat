// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'
import {
  applyPollTerminate,
  applyPollVote,
  computePollResults,
  createPollState,
  parsePollCreatePayload,
  parsePollTerminatePayload,
  parsePollVotePayload,
  POLL_OPTION_MAX_LENGTH,
  POLL_OPTIONS_MAX_COUNT,
  POLL_QUESTION_MAX_LENGTH
} from '../polls'

const makePoll = (allowMultiple = false) =>
  createPollState(
    {
      type: 'poll',
      question: 'Lunch?',
      options: ['Pizza', 'Sushi', 'Tacos'],
      allowMultiple
    },
    'author-1'
  )

describe('poll create validation', () => {
  it('parses a valid poll and trims text', () => {
    const payload = parsePollCreatePayload(
      JSON.stringify({
        type: 'poll',
        question: '  Lunch?  ',
        options: [' Pizza ', 'Sushi'],
        allowMultiple: true
      })
    )
    expect(payload).toEqual({
      type: 'poll',
      question: 'Lunch?',
      options: ['Pizza', 'Sushi'],
      allowMultiple: true
    })
  })

  it('rejects invalid question and option bounds', () => {
    const base = { type: 'poll', question: 'Q', options: ['A', 'B'], allowMultiple: false }
    expect(parsePollCreatePayload(JSON.stringify({ ...base, question: '' }))).toBeNull()
    expect(
      parsePollCreatePayload(
        JSON.stringify({ ...base, question: 'x'.repeat(POLL_QUESTION_MAX_LENGTH + 1) })
      )
    ).toBeNull()
    expect(parsePollCreatePayload(JSON.stringify({ ...base, options: ['A'] }))).toBeNull()
    expect(
      parsePollCreatePayload(
        JSON.stringify({
          ...base,
          options: Array.from({ length: POLL_OPTIONS_MAX_COUNT + 1 }, (_, i) => `O${i}`)
        })
      )
    ).toBeNull()
    expect(
      parsePollCreatePayload(
        JSON.stringify({
          ...base,
          options: ['A', 'x'.repeat(POLL_OPTION_MAX_LENGTH + 1)]
        })
      )
    ).toBeNull()
    expect(parsePollCreatePayload(JSON.stringify({ ...base, allowMultiple: 'yes' }))).toBeNull()
  })

  it('ignores non-poll and malformed JSON payloads', () => {
    expect(parsePollCreatePayload('hello')).toBeNull()
    expect(parsePollCreatePayload('{not json')).toBeNull()
    expect(parsePollCreatePayload(JSON.stringify({ type: 'poll_vote' }))).toBeNull()
  })
})

describe('poll vote rules', () => {
  it('accepts valid indexes and rejects duplicate/out-of-range indexes', () => {
    const poll = makePoll(true)
    const duplicate = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [0, 0],
      voteCount: 1
    })
    expect(duplicate).toBe(poll)
    const outOfRange = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [5],
      voteCount: 1
    })
    expect(outOfRange).toBe(poll)
    const empty = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [],
      voteCount: 1
    })
    const valid = applyPollVote(empty, 'v1', {
      userId: 'v1',
      optionIndexes: [0, 2],
      voteCount: 2
    })
    expect(valid.votes).toEqual([{ userId: 'v1', optionIndexes: [0, 2], voteCount: 2 }])
  })

  it('enforces single choice when allowMultiple is false', () => {
    const poll = makePoll(false)
    const rejected = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [0, 1],
      voteCount: 1
    })
    expect(rejected).toBe(poll)
    const single = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [1],
      voteCount: 1
    })
    expect(single.votes[0]?.optionIndexes).toEqual([1])
  })

  it('keeps only the latest vote per sender and rejects older voteCount', () => {
    let poll = makePoll(true)
    poll = applyPollVote(poll, 'v1', { userId: 'v1', optionIndexes: [0], voteCount: 10 })
    poll = applyPollVote(poll, 'v1', { userId: 'v1', optionIndexes: [1], voteCount: 20 })
    const stale = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [2],
      voteCount: 15
    })
    expect(stale).toBe(poll)
    const equal = applyPollVote(poll, 'v1', {
      userId: 'v1',
      optionIndexes: [2],
      voteCount: 20
    })
    expect(equal).toBe(poll)
    expect(poll.votes).toHaveLength(1)
    expect(poll.votes[0]).toMatchObject({ userId: 'v1', optionIndexes: [1], voteCount: 20 })
  })

  it('counts unique voters and ignores cleared votes in results', () => {
    let poll = makePoll(true)
    poll = applyPollVote(poll, 'v1', { userId: 'v1', optionIndexes: [0, 1], voteCount: 1 })
    poll = applyPollVote(poll, 'v2', { userId: 'v2', optionIndexes: [0], voteCount: 1 })
    poll = applyPollVote(poll, 'v3', { userId: 'v3', optionIndexes: [], voteCount: 1 })
    const results = computePollResults(poll)
    expect(results.totalVoters).toBe(2)
    expect(results.options.map((o) => o.count)).toEqual([2, 1, 0])
    expect(results.options.map((o) => o.percentage)).toEqual([100, 50, 0])
  })
})

describe('poll termination and control payloads', () => {
  it('allows only the author to terminate and ignores votes after termination', () => {
    const poll = makePoll(false)
    const denied = applyPollTerminate(poll, 'other-user')
    expect(denied).toBe(poll)
    const terminated = applyPollTerminate(poll, 'author-1')
    expect(terminated.terminated).toBe(true)
    const vote = applyPollVote(terminated, 'v1', {
      userId: 'v1',
      optionIndexes: [0],
      voteCount: 1
    })
    expect(vote).toBe(terminated)
  })

  it('validates vote and terminate control payloads', () => {
    expect(
      parsePollVotePayload(
        JSON.stringify({
          type: 'poll_vote',
          targetMessageId: 'm1',
          optionIndexes: [0],
          voteCount: 12
        })
      )
    ).toEqual({
      type: 'poll_vote',
      targetMessageId: 'm1',
      optionIndexes: [0],
      voteCount: 12
    })
    expect(
      parsePollVotePayload(
        JSON.stringify({
          type: 'poll_vote',
          targetMessageId: 'm1',
          optionIndexes: [0, 0],
          voteCount: 12
        })
      )
    ).toBeNull()
    expect(
      parsePollVotePayload(
        JSON.stringify({
          type: 'poll_vote',
          targetMessageId: 'm1',
          optionIndexes: [0],
          voteCount: -1
        })
      )
    ).toBeNull()
    expect(
      parsePollTerminatePayload(JSON.stringify({ type: 'poll_terminate', targetMessageId: 'm1' }))
    ).toEqual({ type: 'poll_terminate', targetMessageId: 'm1' })
    expect(parsePollTerminatePayload(JSON.stringify({ type: 'poll_terminate' }))).toBeNull()
  })
})
