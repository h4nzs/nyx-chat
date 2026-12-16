// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { custodyStatus, readCustodySecret } from '../src/utils/keyCustody.js';

const ENV_VAR = 'NYX_TEST_CUSTODY_SECRET';
const FILE_VAR = 'NYX_TEST_CUSTODY_FILE';

function withCustodyEnv<T>(env: string | undefined, file: string | undefined, fn: () => T): T {
  const prevEnv = process.env[ENV_VAR];
  const prevFile = process.env[FILE_VAR];
  if (env === undefined) delete process.env[ENV_VAR];
  else process.env[ENV_VAR] = env;
  if (file === undefined) delete process.env[FILE_VAR];
  else process.env[FILE_VAR] = file;
  try {
    return fn();
  } finally {
    if (prevEnv === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = prevEnv;
    if (prevFile === undefined) delete process.env[FILE_VAR];
    else process.env[FILE_VAR] = prevFile;
  }
}

const opts = { envVar: ENV_VAR, fileVar: FILE_VAR };

test('custody: env is used first, then the file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nyx-custody-'));
  const file = path.join(dir, 'keyring.json');
  writeFileSync(file, '{"active":"k1"}', { mode: 0o600 });

  try {
    const fromEnv = withCustodyEnv('  {"active":"env"}  ', file, () => readCustodySecret(opts));
    assert.equal(fromEnv.provider, 'env');
    assert.equal(fromEnv.source, ENV_VAR);
    assert.equal(fromEnv.material, '{"active":"env"}', 'materi di-trim');

    const fromFile = withCustodyEnv(undefined, file, () => readCustodySecret(opts));
    assert.equal(fromFile.provider, 'file');
    assert.equal(fromFile.source, file, 'the source is reported as a path (not a secret)');
    assert.equal(fromFile.material, '{"active":"k1"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custody: unconfigured / missing file = "none" without throwing', () => {
  const none = withCustodyEnv(undefined, undefined, () => readCustodySecret(opts));
  assert.deepEqual(none, { material: null, provider: 'none', source: null });

  const missing = withCustodyEnv(undefined, '/tmp/nyx-custody-missing.json', () => readCustodySecret(opts));
  assert.equal(missing.provider, 'none');
  assert.equal(missing.material, null);

  const emptyEnv = withCustodyEnv('   ', undefined, () => readCustodySecret(opts));
  assert.equal(emptyEnv.provider, 'none', 'empty env is not considered configured');
});

test('custody: an empty file is not considered configured', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nyx-custody-'));
  const file = path.join(dir, 'empty.json');
  writeFileSync(file, '\n  \n', { mode: 0o600 });
  try {
    const read = withCustodyEnv(undefined, file, () => readCustodySecret(opts));
    assert.equal(read.provider, 'none');
    assert.equal(read.material, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custody: status only says present/absent + source, not the material', () => {
  const status = withCustodyEnv('super-secret-material-1234', undefined, () => custodyStatus(opts));
  assert.deepEqual(status, { provider: 'env', configured: true, source: ENV_VAR });
  assert.doesNotMatch(JSON.stringify(status), /super-secret-material/, 'secret values never leak');
});
