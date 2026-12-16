// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BACKUP = path.join(ROOT, 'deploy/selfhost/scripts/backup.sh');
const RESTORE = path.join(ROOT, 'deploy/selfhost/scripts/restore.sh');

const backupScript = readFileSync(BACKUP, 'utf8');
const restoreScript = readFileSync(RESTORE, 'utf8');

function bashSyntaxOk(file: string): boolean | null {
  const probe = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
  if (probe.error && (probe.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  assert.equal(probe.status, 0, `bash -n ${file} failed: ${probe.stderr}`);
  return true;
}

test('backup.sh records the KT v2 log anchor tree size + root in the bundle meta', () => {
  assert.match(backupScript, /\/head/, 'backup.sh must read /head');
  assert.match(backupScript, /"treeSize"/, 'backup.sh must extract treeSize');
  assert.match(backupScript, /"root"/, 'backup.sh must extract root');
  assert.match(backupScript, /echo "ktV2TreeSize=\$kt_v2_tree_size"/, 'meta must include ktV2TreeSize');
  assert.match(backupScript, /echo "ktV2Root=\$kt_v2_root"/, 'meta must include ktV2Root');
  assert.match(backupScript, /ktV2HeadUnavailable=1/);
  assert.match(backupScript, /KT v2 log head could not be read/);
});

test('restore.sh reads the anchor, forwards it to the verifier, and warns about an old bundle', () => {
  assert.match(restoreScript, /sed -n 's\/\^ktV2TreeSize=\/\/p'/, 'restore must read ktV2TreeSize');
  assert.match(restoreScript, /sed -n 's\/\^ktV2Root=\/\/p'/, 'restore must read ktV2Root');

  assert.match(restoreScript, /does NOT contain the KT v2 log anchor/);
  assert.match(restoreScript, /-expect-size/);
  assert.match(restoreScript, /-expect-root/);
  const mismatchBlock = restoreScript.slice(restoreScript.indexOf('if ! kt_anchor_check'));
  assert.match(mismatchBlock, /exit 1/, 'an anchor mismatch must stop restore');
  assert.doesNotMatch(
    mismatchBlock.slice(0, mismatchBlock.indexOf('exit 1')),
    /echo "restore complete"/,
    'the success message must not print before the anchor matches'
  );
});

test('both self-host scripts pass bash syntax checks', () => {
  const backup = bashSyntaxOk(BACKUP);
  const restore = bashSyntaxOk(RESTORE);
  if (backup === null || restore === null) {
    return;
  }
  assert.equal(backup, true);
  assert.equal(restore, true);
});
