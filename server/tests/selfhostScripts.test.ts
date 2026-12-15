// Copyright (c) 2026 [han]. All rights reserved.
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
  assert.equal(probe.status, 0, `bash -n ${file} gagal: ${probe.stderr}`);
  return true;
}

test('backup.sh mencatat anchor tree size + root log KT v2 ke meta bundle', () => {
  assert.match(backupScript, /\/head/, 'backup.sh harus membaca /head');
  assert.match(backupScript, /"treeSize"/, 'backup.sh harus mengekstrak treeSize');
  assert.match(backupScript, /"root"/, 'backup.sh harus mengekstrak root');
  assert.match(backupScript, /echo "ktV2TreeSize=\$kt_v2_tree_size"/, 'meta harus memuat ktV2TreeSize');
  assert.match(backupScript, /echo "ktV2Root=\$kt_v2_root"/, 'meta harus memuat ktV2Root');
  assert.match(backupScript, /ktV2HeadUnavailable=1/);
  assert.match(backupScript, /PERINGATAN: head log KT v2 tidak terbaca/);
});

test('restore.sh membaca anchor, meneruskannya ke verifier, dan memperingatkan bundle lama', () => {
  assert.match(restoreScript, /sed -n 's\/\^ktV2TreeSize=\/\/p'/, 'restore harus membaca ktV2TreeSize');
  assert.match(restoreScript, /sed -n 's\/\^ktV2Root=\/\/p'/, 'restore harus membaca ktV2Root');

  assert.match(restoreScript, /PERINGATAN: bundle ini TIDAK memuat anchor log KT v2/);
  assert.match(restoreScript, /-expect-size/);
  assert.match(restoreScript, /-expect-root/);
  const mismatchBlock = restoreScript.slice(restoreScript.indexOf('if ! kt_anchor_check'));
  assert.match(mismatchBlock, /exit 1/, 'mismatch anchor harus menghentikan restore');
  assert.doesNotMatch(
    mismatchBlock.slice(0, mismatchBlock.indexOf('exit 1')),
    /echo "restore selesai"/,
    'pesan sukses tidak boleh dicetak sebelum anchor cocok'
  );
});

test('kedua skrip self-host lolos pemeriksaan sintaks bash', () => {
  const backup = bashSyntaxOk(BACKUP);
  const restore = bashSyntaxOk(RESTORE);
  if (backup === null || restore === null) {
    return;
  }
  assert.equal(backup, true);
  assert.equal(restore, true);
});
