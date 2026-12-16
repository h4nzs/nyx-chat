// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  MAX_JITTER_MS,
  applyGroupReleaseJitter,
  groupReleaseJitterMs,
} from '../src/utils/releaseJitter.js';

function env(ms: string | undefined): NodeJS.ProcessEnv {
  return ms === undefined ? {} : { GROUP_RELEASE_JITTER_MS: ms };
}

test('policy: off by default, dirty values do not enable the feature', () => {
  assert.equal(groupReleaseJitterMs(env(undefined)), 0, 'no env = off');
  assert.equal(groupReleaseJitterMs(env('')), 0);
  assert.equal(groupReleaseJitterMs(env('0')), 0);
  assert.equal(groupReleaseJitterMs(env('negatif')), 0);
  assert.equal(groupReleaseJitterMs(env('-500')), 0);
  assert.equal(groupReleaseJitterMs(env('NaN')), 0);
});

test('policy: valid values used, excess values clipped to the hard limit', () => {
  assert.equal(groupReleaseJitterMs(env('250')), 250);
  assert.equal(groupReleaseJitterMs(env(' 40 ')), 40);
  assert.equal(groupReleaseJitterMs(env('60000')), MAX_JITTER_MS, 'a wrong env must not hold messages for a minute');
  assert.equal(groupReleaseJitterMs(env('12.9')), 12, 'pecahan dipotong');
});

test('jitter: 1:1 is never delayed and metrics are untouched', async () => {
  const observed: number[] = [];
  const delay = await applyGroupReleaseJitter(false, {
    env: env('500'),
    random: () => 0.99,
    observe: (ms) => observed.push(ms),
    sleep: async () => {
      throw new Error('sleep must not be called for 1:1');
    },
  });
  assert.equal(delay, 0);
  assert.deepEqual(observed, [], 'no work means no false observation');
});

test('jitter: groups are delayed within limits and recorded', async () => {
  const slept: number[] = [];
  const observed: number[] = [];
  const delay = await applyGroupReleaseJitter(true, {
    env: env('250'),
    random: () => 0.5,
    observe: (ms) => observed.push(ms),
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  assert.equal(delay, 125, 'floor(0.5 * (250 + 1)) = 125');
  assert.deepEqual(slept, [delay], 'sleeps exactly for the delay');
  assert.deepEqual(observed, [delay], 'metric = the delay used');
  assert.ok(delay >= 0 && delay <= 250);
});

test('jitter: random()=1 does not produce max+1', async () => {
  const delay = await applyGroupReleaseJitter(true, {
    env: env('100'),
    random: () => 1,
    observe: () => {},
    sleep: async () => {},
  });
  assert.equal(delay, 100, 'the upper limit is really the limit');
});

test('jitter: delay 0 is still observed (feature on, just no wait)', async () => {
  const observed: number[] = [];
  let slept = false;
  const delay = await applyGroupReleaseJitter(true, {
    env: env('100'),
    random: () => 0,
    observe: (ms) => observed.push(ms),
    sleep: async () => {
      slept = true;
    },
  });
  assert.equal(delay, 0);
  assert.equal(slept, false, 'does not call sleep for 0 ms');
  assert.deepEqual(observed, [0], 'an enabled feature must be visible in the histogram');
});

test('wiring: jitter runs on the REST send path, groups only, after the response', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (p: string) => readFileSync(path.join(here, p), 'utf8');

  const rest = read('../src/routes/messages.ts');
  const responseIndex = rest.indexOf('res.status(201).json({ ...safeMessage, held: heldForRecipients })');
  const restJitter = rest.indexOf('await applyGroupReleaseJitter(conversation.groupState != null)');
  assert.ok(responseIndex > 0 && restJitter > responseIndex, 'REST: jitter after the 201 response');
  assert.match(rest, /select: \{ id: true, groupState: \{ select: \{ groupEpoch: true \} \} \}/, 'REST: group status is read from groupState (not guessed)');

  const helper = read('../src/utils/releaseJitter.ts');
  assert.match(
    helper,
    /export async function applyGroupReleaseJitter\(\s*isGroup: boolean/,
    'the helper only accepts a group flag, no access to message content'
  );
});

test('jitter: feature off = no delay & no observation', async () => {
  const observed: number[] = [];
  const delay = await applyGroupReleaseJitter(true, {
    env: env(undefined),
    random: () => 0.9,
    observe: (ms) => observed.push(ms),
    sleep: async () => {
      throw new Error('sleep must not be called when the feature is off');
    },
  });
  assert.equal(delay, 0);
  assert.deepEqual(observed, []);
});
