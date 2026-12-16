// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest'
import { isSameEraDistribution, isArchivedEraReplay, pickChainState } from '../groupEra'

describe('isSameEraDistribution', () => {
  const ERA_A_INITIAL = 'eraA-initial-key'
  const ERA_A_CURRENT = 'eraA-current-key'
  const ERA_B_INITIAL = 'eraB-initial-key'

  it('new state (null) → not a replay (the first era must be stored)', () => {
    expect(isSameEraDistribution(null, ERA_A_INITIAL, 0)).toBe(false)
  })

  it('BUG 2026-10-02: a replayed envelope (initialCK, N=0) on an advanced state is NOT treated as a new era', () => {
    const state = { CK: ERA_A_CURRENT, N: 5, eraCK: ERA_A_INITIAL }
    expect(isSameEraDistribution(state, ERA_A_INITIAL, 0)).toBe(true)
  })

  it('new era (different anchor) → NOT a replay', () => {
    const state = { CK: ERA_A_CURRENT, N: 5, eraCK: ERA_A_INITIAL }
    expect(isSameEraDistribution(state, ERA_B_INITIAL, 0)).toBe(false)
  })

  it('no era anchor (state has no eraCK yet): replay N=0 on an advanced state = same-era replay', () => {
    const state = { CK: ERA_A_CURRENT, N: 5 }
    expect(isSameEraDistribution(state, ERA_A_INITIAL, 0)).toBe(true)
  })

  it('no era anchor: envelope N>0 with a lower state = new era/advance (not a replay)', () => {
    const state = { CK: ERA_A_CURRENT, N: 2 }
    expect(isSameEraDistribution(state, 'whatever', 5)).toBe(false)
  })

  it('no era anchor: envelope N>0 with state ≥ envelope = replay', () => {
    const state = { CK: ERA_A_CURRENT, N: 5 }
    expect(isSameEraDistribution(state, 'whatever', 3)).toBe(true)
  })

  it('matching anchor at identical N>0 = replay', () => {
    const state = { CK: ERA_A_CURRENT, N: 5, eraCK: ERA_A_INITIAL }
    expect(isSameEraDistribution(state, ERA_A_INITIAL, 5)).toBe(true)
  })
})

describe('pickChainState (routing ala libsignal sender_key_state_for_chain_id)', () => {
  const live = {
    chainId: 'chainB__',
    eraCK: 'chainB__initialCK…',
    CK: 'chainB__currentCK…',
    N: 3
  }
  const archived = {
    chainId: 'chainA__',
    eraCK: 'chainA__initialCK…',
    CK: 'chainA__currentCK…',
    N: 9,
    archivedAt: 12345
  }

  it('new wrapper: explicit chainId → matches the active state', () => {
    expect(pickChainState([archived, live], { chainId: 'chainB__' })).toBe(live)
  })

  it('old era: chainId → archive state (does not guess the active state)', () => {
    expect(pickChainState([live, archived], { chainId: 'chainA__' })).toBe(archived)
  })

  it('unknown chainId → null (does NOT guess — source of cross-era MK bugs)', () => {
    expect(pickChainState([live, archived], { chainId: 'chainX__' })).toBeNull()
  })

  it('no chainId → null (legacy keyId is removed)', () => {
    expect(pickChainState([live, archived], {})).toBeNull()
  })
})

describe('isArchivedEraReplay', () => {
  it('an archived era = replay (do not overwrite the active era)', () => {
    expect(
      isArchivedEraReplay(
        [
          { chainId: 'chainA__', CK: 'a', archivedAt: 123 },
          { chainId: 'chainB__', CK: 'b' }
        ],
        'chainA__'
      )
    ).toBe(true)
  })

  it('active era (not archived) = not a replay', () => {
    expect(isArchivedEraReplay([{ chainId: 'chainB__', CK: 'b' }], 'chainB__')).toBe(false)
  })

  it('unknown chainId = not a replay', () => {
    expect(isArchivedEraReplay([{ chainId: 'chainB__', CK: 'b' }], 'chainX__')).toBe(false)
  })
})
