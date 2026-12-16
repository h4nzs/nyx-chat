// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import {
  SEARCH_BENCH_BUDGET,
  formatSearchBenchmark,
  generateSearchFixture,
  runSearchBenchmark,
} from '../searchBench';

const BENCH = process.env.NYX_BENCH === '1';
const MESSAGE_COUNT = BENCH ? 10_000 : 500;

describe('searchBench: fixture', () => {
  it('deterministic and sized as requested', () => {
    const a = generateSearchFixture({ messageCount: 50 });
    const b = generateSearchFixture({ messageCount: 50 });
    expect(a).toEqual(b);
    expect(a).toHaveLength(50);
    expect(new Set(a.map((m) => m.conversationId)).size).toBeGreaterThan(1);
  });

  it('includes a rare term in only a small subset of messages', () => {
    const messages = generateSearchFixture({ messageCount: 500, rareTerm: 'needle' });
    const withRare = messages.filter((m) => m.text.includes('needle'));
    expect(withRare.length).toBeGreaterThan(0);
    expect(withRare.length).toBeLessThan(messages.length / 10);
  });
});

describe(`searchBench: ${MESSAGE_COUNT}-message index`, () => {
  it('builds the index & searches within the docs/30 §30.10 gate budget', () => {
    const result = runSearchBenchmark({ messageCount: MESSAGE_COUNT });
    console.log(formatSearchBenchmark(result));

    expect(result.selectiveCandidates).toBeGreaterThan(0);
    expect(result.coldSearch.ms).toBeLessThan(SEARCH_BENCH_BUDGET.searchMs);
    expect(result.warmSearchMsPerQuery).toBeLessThan(SEARCH_BENCH_BUDGET.searchMs);
    expect(result.build.ms).toBeLessThan(SEARCH_BENCH_BUDGET.buildMs);
  });

  it('candidates for a selective query are far fewer than all messages', () => {
    const result = runSearchBenchmark({ messageCount: MESSAGE_COUNT });
    expect(result.selectiveCandidates).toBeLessThan(MESSAGE_COUNT / 10);
  });
});
