# 39 — Disaster recovery runbook

> **Honest status (2026-10-29):** KT log recovery drill **v2 is automatic again**
> — `scripts/kt-v2-restore-drill.sh` (11 steps, CI job `kt-recovery-v2`), and
> is fully running on this self-hosted machine (§39.6). Drill v1 remains removed
> shared log v1 (`docs/38`); the new is a replacement, not a revival.
> **Postgres** recovery drill has also been run 2026-10-29 (§39.4, cluster
> `initdb` itself), and since 2026-10-29 **client recovery** (`.nyxbak`) tested
> above the completely restored dump (§39.4b). Those who **still** haven't:
> recovery from real `.age` bundle — both Postgres and KT (§39.4 final,
> §39.5c) — because both require `age-identity` to be held only by the operator.
>
> This document is intentionally short and contains instructions, not narrative. Which can't
> verified (who holds what access) is marked `TODO(operator)`.

## 39.1 Prinsip

1. **Backup is not recovery.** Only drills that have previously passed are counted.
2. **Lost keys cannot be recovered from data.** Keyless KT logs
   the logs are still readable, but cannot be trusted/grown; pepper
   at-rest without a copy makes the identifier in the DB irreversible.
3. **Recovery order**: secret → DB → service → KT → **auditor** → verify
   client. The auditor is not a complement: in mode 3 the log refuses to present that evidence
   can be verified before the auditor signs the head (§39.5d finding 1).
   Restoring the DB first without secrets just results in missing data
   can be decrypted by the client.

## 39.2 Target

| Aspect | Target | It means |
|---|---|---|
| RPO (maximum data loss) | 24 hours | daily dump + daily KT snapshot |
| RTO (recovery time) | 4 hours | Single VPS, all components on one host |
| Point of no recovery | log key KT, `NYX_AT_REST_PEPPER`, `BACKUP_KEY_SECRET` | **encrypted** offsite copy required |

## 39.3 Confidential inventory

| Secret | Production location | Consequences if lost | Offsite copy |
|---|---|---|---|
| `NYX_AT_REST_PEPPER` | `/root/nyx-app/.env` | at-rest identifier cannot be reversed; New user's KT search key cannot be lowered | **not yet** |
| `JWT_SECRET` | `/root/nyx-app/.env` | all sessions are dead (can re-login) | no need |
| `BACKUP_KEY_SECRET` | `/root/nyx-app/.env` (fallback `JWT_SECRET`) | old R2 backup object **no longer found** when `JWT_SECRET` is rotated — do not rotate without copying first | not necessary, but don't rotate it carelessly |
| KT v2 log key (`signing-key` ML-DSA, `prefix-key`, `opening-key`) | `/etc/nyx/kt-v2/config.yaml` + `/etc/nyx/kt-v2/nyx-kt-query.env` | logs cannot be grown/re-signed; history cannot be verified | **not yet** |
| DB password | `/root/.nyx_db_pass` (0600) | can be reset via `ALTER ROLE` as superuser | no need |
| `TURN_STATIC_AUTH_SECRET` | `/root/nyx-app/.env` | new TURN credentials are invalid; call failed | no need |
| R2 / Cloudflare / domains / GitHub | operator account | deploy & stop cloud backup | `TODO(operator)` |

Rule: none of the above items can only exist on a host
the same as the data. Minimum: one encrypted copy (age/GPG) in storage
carrier, outside the VPS and outside the same Cloudflare account.

## 39.4 Drill A — Postgres

**Already running 2026-10-29** (form *throwaway cluster*, no sudo, no
touching production database) — proof in §39.6. The recipe below is the one used.

Why own cluster, not `createdb` in production cluster: on self-hosted machine
application role (`nyx_user`) does not have `CREATEDB` and `sudo -u postgres` needs
password, while `initdb`/`pg_ctl` is available as a normal user. The effect
better: zero chance of touching `nyx_app`, and `pg_restore` running as
superuser cluster drill so that `--no-owner` doesn't crash into a non-existent role.

```bash
DRILL=/tmp/nyx-pg-drill
rm -rf "$DRILL" && mkdir -p "$DRILL"
initdb -D "$DRILL/data" -U drill --auth=trust --no-instructions
pg_ctl -D "$DRILL/data" -l "$DRILL/pg.log" \
  -o "-p 15432 -k $DRILL -c listen_addresses=127.0.0.1" start

# 1. Dump the SAME way as the daily backup (`pg_dump -Fc`)
cd ~/nyx-chat/server && set -a && . ./.env && set +a
pg_dump "${DATABASE_URL%%\?*}" -Fc -f "$DRILL/prod.dump"

# 2. Restore to the new database in the drill cluster
createdb -h 127.0.0.1 -p 15432 -U drill nyx_restore_drill
pg_restore --no-owner --no-privileges -h 127.0.0.1 -p 15432 -U drill \
  -d nyx_restore_drill "$DRILL/prod.dump"

# 3. Verify content — not just "restore exit 0"
DRILL_URL="postgres://drill@127.0.0.1:15432/nyx_restore_drill"
psql "$DRILL_URL" -c 'SELECT count(*) FROM information_schema.tables WHERE table_schema = $$public$$;'
psql "$DRILL_URL" -c 'SELECT (SELECT count(*) FROM "User") users, (SELECT count(*) FROM "Device") devices,
                             (SELECT count(*) FROM "Message") messages, (SELECT max("createdAt") FROM "Message") last_message;'

# 4. Prove that APPLICATIONS can use it, not just psql: the Prisma client
#    the same as the one used by the server (adapter-pg), read directly.
DATABASE_URL="$DRILL_URL" server/node_modules/.bin/tsx -e \
  "import {prisma} from './server/src/lib/prisma.js'; console.log(await prisma.user.count());"

# 5. Clean (cluster contains production data — don't leave it behind)
pg_ctl -D "$DRILL/data" -m fast stop && rm -rf "$DRILL"
```

Pass criteria: number of tables equal to production, `User`/`Device`/`Message`
the same (difference is only activity since the dump), `max(createdAt)` makes sense, and the client
The app prism reads the line — not just `psql`.

**What's not covered:** the tested dump is `pg_dump` **fresh**, not an archive
`nyx-backup-*.tar.gz.age` on R2. Opening the archive requires the `age-identity` operator,
so the "encrypted bundle can be opened and its contents can be recovered" part remains
unproved (same as `--bundle` in §39.5c).

## 39.4b Drill client — `.nyxbak` above real dump

Final step of sequence §39.1: once the DB recovers, can **client** do so too
recovered? As of 2026-10-29 the answer was never tested — `backupRestore.test.ts`
using a fake crypto store and backend, so all that is proven is the mapping logic.

```bash
bash scripts/client-restore-drill.sh          # ~20 sec, not touching live DB
gh workflow run drills.yml                    # automatic path: job `client-restore`
                                              # (mingguan, Senin 04:00 UTC)
```

What is executed (all steps ❌ fail script):

| # | Step | Printed proof |
|---|---|---|
| 0 | **Scope guard**: SQLite and attachment tables must be in `BACKUP_TABLE_ORDER`; fixture must have messages/conversations; the source seeds two attachments | `archive contains SQLite tables (...) of 25 tables`, `archive contains attachment tables (mediaKeys, attachments)` |
| 1 | Tools + `server/.env` source | `all tools available` |
| 2 | `pg_dump -Fc` from source database (same way as daily backup) | size + duration + `users\|conversations\|messages\|devices` |
| 3 | The `initdb` cluster itself (port 15433), is **not** a live database | Postgres version + address |
| 4 | `pg_restore --no-owner --no-privileges` to new DB | duration, exit 0 |
| 5 | Contents: number of tables + number of rows = source | `tables: 17 (source 17)` |
| 6 | Client fixtures are exported from the restore results (id, ciphertext, device public key) | fixture size |
| 7 | Source device (SQLite + two encrypted secretstream attachment files) → archive → replacement device (production SQLite store on top of drivers `node:sqlite`, KDF argon2id, XChaCha20-Poly1305, attachment frames type 8) | `header NYXB v1, N frame, M byte`, `archive carries attachment frames (type 8)` |
| 8 | Fill **25 tables** identical byte-for-byte (`Uint8Array`, `Date`, nested objects) + all `ENC1:` values intact + public key equal to dump + both restored attachment blobs cover the sample secretstream check | one row `OK` per table, `restored attachment sample verifies (secretstream)` |
| 9 | Cross-check with dump: all message/conversation ids exist, ciphertext exactly matches | `all N dump message ids exist on the client` |
| 10 | Re-export from replacement device: identical frame sequence + payload | `re-export: N frames, identical order + payload` |
| 11 | Negative control: wrong phrase and corrupted archive 1 byte **rejected**, 0 rows and 0 attachments written | the two `FAILED` lines do not appear = pass |

**Revised 2026-11-23 — drill moved to SQLite.** Since B3 storage units
The client is SQLite, not Dexie, so drill no longer fakes Dexie tables:
`web/scripts/client-restore-drill.ts` unlocks the device with
`initializeStorageSchema` + `createSqliteKvStore`/`createSqliteMessageStore` on top of
the `node:sqlite` driver (`web/scripts/lib/nodeSqliteDriver.ts`, database
`:memory:`), then use `createFramedBackup`/`openFramedBackupWithPhrase` +
`assertRestorableBackupTables` which is the same as production. Adapter
`readTablesFromDexie`/`writeTablesToDexie` removed from `backupRestore.ts`.
Coverage also increases to **23 tables** due to `sqliteMeta`/`sqliteKv`/`sqliteMessages`
now contains; dependency `dexie` is no longer present in the application.
Retested 2026-11-23: `bash scripts/client-restore-drill.sh` exit 0.

**Revised 2026-12-20 — attachments in `.nyxbak` (Phase 4).** The drill now
seeds two encrypted secretstream attachments (random media keys) on the source,
exports `mediaKeys`/`attachments` as frame type 8, restores them into the
replacement device, checks the sample blob secretstream tag, and re-exports
deterministically; wrong phrase/corrupted archive must leave 0 attachments.
Total table coverage is now **25 tables** (`BACKUP_TABLE_ORDER`). Run against a
synthetic fixture the TS drill passed; the full Postgres shell run was not
repeated here.

Client rows **not authored**: the form of each table is copied from its author in
code — `keychainDb.ts` (identity, group state, missed DR lock, pending
header, story key), `shadowVaultDb.ts` (`pqDrSessionsV2`, `messageKeys`),
`offlineQueueDb.ts`, `store/profile.ts` (`profileCache`), `lib/contactStore.ts`.
Including the subtle one: `identityKeys.key` is the base64 public key (not
`Uint8Array`), `groupSkippedKeys` berkunci string `key`, `pendingHeaders.header`
nested object, `offlineQueue.tempId` number.

Workspace in `NYX_CLIENT_DRILL_DIR` (default `/tmp/nyx-client-restore-drill`),
port `NYX_CLIENT_DRILL_PORT` (default 15433), removed by `trap` included when
failed — cluster loaded dumped data.

**Proving the harness is not blind** (required when modifying the script):
run it with an intentionally tampered copy of TS, and the drill should be red.

```bash
# The sabotage copy must live in `web/scripts/`: TS files in /tmp cannot
# resolves drill script's relative import `../src/lib/...`.
d=web/scripts/.drill-blast.ts
sed 's|content: message.content,|content: (message.content ?? "") + "x",|' \
  web/scripts/client-restore-drill.ts > "$d"
NYX_CLIENT_DRILL_TS="$PWD/$d" bash scripts/client-restore-drill.sh; echo "exit=$?"
# → FAILED message ciphertext different from dump ; exit=1
rm -f "$d"

# The coverage guard must also be able to red: remove one table from SCHEMA.
d=web/scripts/.drill-cakupan.ts
sed "/  storyKeys: 'storyId',/d" web/scripts/client-restore-drill.ts > "$d"
NYX_CLIENT_DRILL_TS="$PWD/$d" bash scripts/client-restore-drill.sh; echo "exit=$?"
# → FAILED table coverage NOT complete — drill 19 vs backup 20: missing storyKeys ; exit=1
rm -f "$d"
```

Note from that control: line-by-line comparison **does** capture
Systematic shift (both sides shift), just cross-check with dump
who caught him. That's why step 9 is there, and don't delete it for the sake of speed.

**What's not proven:** the archive **isn't** exported from the browser profile
real (no user profiles in the drill machine). The local row is formed from
dump with the form used by the client, so what is proven is round-trip
for all 25 tables + id/ciphertext association with dump — not click "Export"
at UI. Two things that structurally this drill cannot prove: tables
The state group is filled in on a single conversation dump actually 1:1 (drill test
frame + round-trip mapping, not group semantics), and dummy private keys in
drill is not a key that can actually decrypt ciphertext from a real account.
UI buttons still need to be tried manually once in the browser before calculating
client recovery is "fully tested".

## 39.4c Client drill findings (run 2026-10-29)

1. **`server/.env` should not be raw `source` in the drill script.** That file
   define `PORT=4000` (currently live API); named drill variable
   `PORT` is overwritten and the Postgres cluster tries to bind to the API port →
   `could not create listen socket for "127.0.0.1"`. Now the script uses
   `DRILL_PORT` and reads `DATABASE_URL` in **subshell** (`63` variable `.env`
   does not leak into the drilling process). The same pattern applies to other drill scripts.
2. **`createFramedBackup` defaults to exporting ALL 20 tables.** Store that
   don't have everything (drill, CLI tools) dead with
   `InvalidTableError: Table ratchetSessions does not exist`. Not a production bug
   (Dexie app has 20 tables), but API trap: non-app callers
   **required** pass `tables`.
3. **"Re-export byte-identical" is not a valid property.** Each frame consumes
   The nonce is random, so two exports of the same data never have the same bytes.
   Correct determinism is tested on the **sequence of frames + payload** (step 10).
   Don't "fix" the test by demanding byte equality.
4. **Line-by-line comparison is not sufficient.** When the harness is tampered with
   shifting the ciphertext at the source, both sides also shift and step 8 remains
   green — the red one is just cross-check with dump (step 9). Because of that
   This step is mandatory, not a decoration.
5. **Line forms should be copied from the author, not guessed.** First version
   drill writes `identityKeys.publicKey` as `Uint8Array`; the real thing
   written `keychainDb.ts:749` is `{ userId, key: <base64> }`. Fixed drills
   "pass" because the archive only moves opaque bytes — so drill with shape
   falsely prove round-trip for data that never existed on the client. Moment
   coverage is increased to 20 tables, each shape taken from the caller `.put()`
   real ones (`keychainDb.ts`, `shadowVaultDb.ts`, `offlineQueueDb.ts`,
   `store/profile.ts`, `lib/contactStore.ts`).

## 39.4d Rerun 2026-10-30 — drill rejected empty database

The same drill is run again on the dev machine. What needs to be noted is this
its first result: DB dev is empty (`0|0|0|0`), so after `pg_restore` the fixture
empty and the drill stops with **`FAIL empty fixture — nothing can proven`** (exit 1). Here's the guard working: "pass" with zero rows will be
be false evidence.

To actually test the pipeline, the source DB is filled temporarily (1 user, 1
device `cryptoVersion 2`, 2 conversations, 60 messages `ENC1:`), then the drill is repeated:

- `pg_dump` 172 KB → `initdb` cluster (Postgres 18.6, :15433) → `pg_restore`
410 ms, **17/17 tables**, number of rows identical to source;
- fixture from restore results = 2 conversations + 60 messages + 1 device →
  **20/20 table** identical byte-for-byte, **387 intact `ENC1:` values**, public key
  identical devices, entire message/conversation id + ciphertext match dump;
- re-exported **20 frames, identical order + payload (54,260 bytes)**;
- negative control remains red: incorrect phrase and 1 byte corrupted **rejected, 0 lines**;
- exit 0. Seed row is deleted afterwards, DB dev returns `0|0|0|0`.

Operator note: running drill on an empty DB **always** ends in red —
that's intentional, not a regression. For meaningful drills, aim
`DATABASE_URL` in `server/.env` to a dump copy (or fixture contents as above).

## 39.5 Drill B — Log KT v2

### 39.5a Auto drill (11 steps)

```bash
bash scripts/kt-v2-restore-drill.sh                  # ~2 minutes, no production services
timeout 600 bash scripts/kt-v2-restore-drill.sh      # CI is used (job kt-recovery-v2)
gh workflow run drills.yml                           # terjadwal mingguan (Senin 04:00 UTC)
```

Its own workspace (`NYX_KT_DRILL_DIR`, default `/tmp/nyx-kt-v2-restore-drill`),
own port (18087 gRPC auditor, 18088 write, 18089 read, 19468 metric), lock
random per run of the drill, and the binary is built to `$WORK/bin` via
`NYX_KT_V2_{,AUDITOR_,INIT_,CHECK_}BINARY` — service binary lives **never
hit**. The drill log/auditor key is born in the workspace and is not reused.

What is proven, sequentially (every step ❌ fails the script):

| # | Step | Printed proof |
|---|---|---|
| 1 | Write entry via **production writer path** (`server/scripts/kt-v2-drill-entries.ts` → `publishKeyTransparencyEntry` → gRPC `Update`) | `DRILL_ENTRY … treeSize=` |
| 2 | Verified snapshot; `latest.json.treeSize` **and** `root` = living tree, and manifest **honest** about auditor head (before auditor signs: `auditorTreeSize` is empty) | archive name + size/root |
| 3 | Pre-disaster evidence passed `transparency.VerifySearch` (Go) + head auditor available (mode 3), `/config` `abiVersion=2`, `TreeSize`/`Audit` answered | `OK verify-search treeSize=… anchor=…` |
| 4 | Disaster: drill process killed, live DB **deleted**, other archives pruned | — |
| 5 | Recovers **only** from `tar.gz` + `config.yaml`; `-check -expect-size -expect-root` matches the manifest; identical heads | `OK head treeSize=… root=…` |
| 6 | The recovered instance presents evidence that passed the verifier for the old entry | `OK verify-search …` |
| 7 | Grow by 1 entry then verify old entry against anchor `last=<pra-bencana>` (unbranched) | old size → new size |
| 8 | The v2 auditor completes one round — **including** the auditor who lost `auditor-state.json` | `OK kt-auditor once …` |
| 9 | Negative controls: false root, false expected value, false log key, archive tampered with 1 byte | all four were rejected |
| 10 | Rollback: recover from a snapshot **older** than the client/auditor has already seen, then log the behavior | `$WORK/rollback-report.txt` |
| 11 | `/metrics` instance recovered without hash/UUID label | series number `nyx_kt_query_*` |

Two things make "pass" mean: (a) the script was **deliberately tampered** (eg.
`-expect-root` replaced false root) must be red — it is done, see §39.6;
(b) no steps passed silently: steps that cannot be walked
status ❌/`NOT RUN` and script exit ≠ 0.

CI: job **`kt-recovery-v2`** (`.github/workflows/ci.yml`) runs the drill
the same without external services. Job `kt-recovery` v1 remains missing.

### 39.5b Manual procedure (if the drill cannot be run)

Path **self-host** (this machine, user systemd unit, state at `~/nyx-selfhost`) and
**VPS** (`deploy.yml`) is different — this drift is what is used to make runbooks
impossible followed as is:

| | self-host | VPS |
|---|---|---|
| key + config log | `~/nyx-selfhost/kt/v2/etc/config.yaml` (+`auditor.key`) | `/etc/nyx/kt-v2/config.yaml` |
| LevelDB | `~/nyx-selfhost/kt/v2/db/tree.db` | `/var/lib/nyx/kt-v2/` |
| snapshot archive | `~/nyx-selfhost/kt/v2/snapshots/` | `/var/lib/nyx/kt-v2-snapshots/` |
| state auditor | `~/nyx-selfhost/kt/v2/auditor-state.json` | `/var/lib/nyx/kt-auditor-v2/state.json` |
| unit | `systemctl --user … nyx-kt-query-v2` | `systemctl … nyx-kt-query-v2` |

The sequence **must** be like this (see finding #1 in §39.5d — drill proves
other sequences fail):

1. `systemctl stop nyx-kt-query-v2 nyx-kt-auditor-v2` (LevelDB `flock`: one process).
2. Move the **intact** live DB directory to `<db>.pre-restore-<seconds>` (don't delete it).
3. Extract the latest `kt-snapshot-<timestamp>Z.tar.gz` to a new empty directory.
4. `nyx-kt-query-v2 -check -config <config> -db <extracted-copy>\ -expect-size <treeSize> -expect-root <root>` (numbers from `latest.json`). This
   exits ≠ 0 if the head does not match. **`-check` without the expected head is not proof**
   (finding #2): exit 0 just means LevelDB can be opened — and LevelDB recovers
   itself from a partial copy.
5. `systemctl start nyx-kt-query-v2`, then `curl 127.0.0.1:8089/healthz` should be
   reported the same figures.
6. **Run auditor** (`systemctl start nyx-kt-auditor-v2`, or
   `nyx-kt-auditor-v2 … -once`). Without this step, mode 3 refuses to present
   proof (`auditor tree head not provided even though auditing is required`).
7. Just ask the client to verify the search evidence; `curl /config` should
   `abiVersion: 2`.

### 39.5c Real bundle mode (operator run, not CI)

```bash
NYX_AGE_IDENTITY=~/.config/nyx-backup/age-identity \
  bash scripts/kt-v2-restore-drill.sh \
    --bundle ~/nyx-backups/nyx-backup-YYYYMMDDTHHMMSSZ.tar.gz.age
```

⚠️ This mode **unlocks logs**: it decrypts the bundle (age), extracts
`kt/kt-v2.tgz` (`db`, `snapshots`, `config.yaml`, `auditor.key`,
`auditor-state.json`), copy the DB to `/tmp`, perform steps 5–8, then
**delete** copy (`shred` if available). Unlocked key = log identity;
don't run it on a machine you don't trust, and don't share the output
(contains archive name + tree size, not key contents).

Bundle contents are checked before use: without `v2/etc/config.yaml`,
`v2/etc/auditor.key`, `v2/db`, or `auditor-state.json` script stops with
explicit message — itself **finding** (meaning `backup.sh` is not loading
something required step 5). As of 2026-10-29 `backup.sh` contains them all
(`kt/kt-v2.tgz` = whole `~/nyx-selfhost/kt/v2`), but **never
run** against real bundles.

### 39.5d Drill findings (run 2026-10-29, commit `8b83369f`)

1. **Files created before the auditor signs the head do not contain
   auditor head.** The recovered instance answered `auditor tree head not provided even though auditing is required` until the auditor is running again. Because of that
   recovery = DB → service → **auditor** → client verify, and snapshot
   production (daily) almost always includes a head auditor (signing each
   hours) — but don't rely on it: run the auditor after restore.

The trait is now **visible before the disaster**: manifest `latest.json`
   log `auditorName`/`auditorTreeSize`/`auditorTimestamp`, and log process
   writes warning when snapshot is created without auditor head (mode 3).
   `deploy/selfhost/scripts/restore.sh` has also run an auditor after
   log is ready, so step 6 in §39.5b is no longer a manual task that can be forgotten.
2. **`-check` is not an archive integrity gateway.** Archives tampered with by 1 byte fail
   extracted (`tar` exit ≠ 0), but LevelDB **recovers** itself from the remaining
   the file and `-check` exit 0 with `treeSize` being smaller. Which detects
   corruption is a comparison of `treeSize`/`root` to `latest.json` — not
   exit code.
3. **Rollback is rejected by the log itself, not by the client.** With anchors
   `last=6` and restored logs on `size=4`, `/search` answered **400
   `INVALID_ARGUMENT: last observed non-distinguished tree size is greater than current tree size`**, and the auditor with state `treeSize=6` failed at
   `Audit(start=6): OutOfRange: querying past end of log`. No reception
   silently on both paths — but **consequence**: written entry
   once the snapshot is gone, and clients whose anchors are newer can't
   using the recovered log until the log grows past the size of the old anchor.

Options for maintainers (this is the owner's decision, not the drill):
   - **(a) accept**: restore = lose post-snapshot entries; client who
     the newer anchor gets `unavailable` until the log catches up. Simple,
     but users see verification failure without explanation.
   - **(b) require drill-before-open**: after restore, run auditor and
     compare `treeSize`/`root` with the latest R2 object **before** opening
     traffic; if R2 is newer, use that R2 archive. Adding one step,
     eliminates surprises on the client side.
   - **(c) snapshot before destructive action**: each operation is risky
     (migration, `prune`, disk move) triggers a manual snapshot first,
     so rollback always comes from an archive that is ≥ the client's last state.

### 39.5e What is not proven by drill

- **Offsite log lock.** Drill uses config on the same machine; archive snapshots does
  not load the key (what does load is the backup bundle `--bundle`, and that mode
  never run). Disasters that delete hosts remain deleted ability to grow logs.
- **R2 upload path.** Drill uses local snapshots; `ktSnapshot.ts` (03:30, R2)
  not tested here.
- **Auditor independence.** The auditor runs on the same host as the API.
- **WASM cross-verification in drill.** Dynamic proof verified by
  Go verifier (`transparency.VerifySearch`), not by `keytrans-wasm-v2`:
  WASM module is loaded via Vite assets + glue wasm-bindgen, so use it from
  Bash scripts need their own loader. The agreement of the two implementations remains to be tested in
  CI via static fixture (`cmd/kt-v2-fixtures` → test Rust/WASM on job `build`).

### 39.5f Anchor tree size/root in self-hosted bundle (2026-10-30)

Previously `backup.sh` only logged host metadata, and `restore.sh` stated
success after `verify-boot.sh` — even though a partially corrupted LevelDB did
recover with a **smaller** tree and still exit 0 (§39.5d finding 2).
The bundle now carries the KT v2 log anchor:

- **`backup.sh`** read `GET /head` KT v2 read service (`NYX_KT_V2_READ_URL`,
default `http://127.0.0.1:8089`) **before** service is stopped, then write
  `ktV2TreeSize=<n>` and `ktV2Root=<hex>` to `meta.txt`. If the head doesn't
  it reads, the backup continues (Postgres is more important) and the bundle self-checks
  `ktV2HeadUnavailable=1` plus warning on stderr.
- **`restore.sh`** reads both values before dry-run, displays them, and
  **warn explicitly** if the old bundle does not contain it (restore
  still running, but the claim "recovered log = backed up log" is not made).
  After `verify-boot.sh`, the yield head recovers compared to passing
  `nyx-kt-v2-check head -expect-size … -expect-root …`;
if the binary is missing, the curl comparison is still performed and fails
  reading `/head` is reported as a warning (not a silent escape).
  Mismatch = `exit 1` + `systemctl --user stop nyx.target`: do not open service
  with a different tree from the archive.
- The contract is guarded `server/tests/selfhostScripts.test.ts` (meta keys, flag
`-expect-size`/`-expect-root`, old bundle warning, `exit 1` on mismatch,
  and `bash -n` both scripts).

**What has not been proven:** This path has not been executed against bundle `.age`
real on a real host (needs local `age-identity` + Postgres). Who passed
is a static contract + bash syntax, not end-to-end restore.

## 39.6 Status drill

| Drills | Last run | Evidence | Notes |
|---|---|---|---|
| **KT restore v2 (automatic, §39.5a)** | 2026-10-29 | commit `8b83369f` + `ee1de40b`: **two consecutive runs 11/11 ✅** (size 6 → 7, pre-disaster anchor still passes), 4 red negative controls, rollback recorded `client REJECTED / auditor REJECTED` | ran on the self-host machine; CI job `kt-recovery-v2` |
| Test the drill script itself | 2026-10-29 | script copy with `-expect-root` forged: `❌ root=0e2dbf10…, want 0000…` → stop at step 5 (exit 1) | the "pass" proof does not come from the blind harness |
| Drill finds a bug in itself | 2026-10-29 | 4th run fails at step 9: `cp: cannot stat …kt-snapshot-…` because `-snapshot-keep 3` prunes pre-disaster archive | fixed `ee1de40b` (archive copied out of snapshot directory) |
| KT restore v2 from bundle `.age` (§39.5c) | **never before** | — | need operator `age-identity` |
| **Postgres restore (auto-guide, §39.4)** | 2026-10-29 | cluster `initdb` on `/tmp` (Postgres 18.6, port 15432), `pg_dump -Fc` 393 KB from DB 12 MB → `pg_restore` 0.44 s without errors; **17/17 tables**, `User` 4/4, `Device` 4/4, `Message` 1/1, `max(createdAt)` identical `2026-10-28T09:15:00Z`, column `Device.signingKeyV2` exists, Prisma client **application** reads `users=4 devices=4 signingKeyV2=null:1` | cluster deleted after drill; archive `.age` untested |
| Postgres restore **from bundle `.age`** | **never before** | — | need `age-identity` operator (§39.4 end) |
| **Restore client from `.nyxbak` (§39.4b)** | 2026-10-29 | `pg_dump` 396 KB from source DB `4\|1\|1\|4` → cluster `initdb` (Postgres 18.6, :15433) → `pg_restore` 442 ms, **17/17 tables** + number of identical rows; fixture from restore results = 1 conversation + 1 message + 4 devices → **51 rows in 20/20 tables** → archive **20 frames / 51 188 bytes** → restore **51 records in 20 tables**, `progress 20/20`; each table is byte-for-byte identical, **45 `ENC1:` values ​​intact**, device public key identical, all message/conversation ids + ciphertext match dump, re-export **20 sequence frames + payload identical**; negative control phrase incorrect & 1 byte corrupted **rejected, 0 lines**; total **39 OK checks**, exit 0 | not yet from a real browser profile (§39.4b) |
| **Restore client + Postgres, rerun (§39.4d)** | 2026-10-30 | Dev DB empty → drill **red** `empty fixture`; after seed 1 user/1 device/2 conversations/60 messages: `pg_dump` 172 KB → `pg_restore` 410 ms 17/17 tables → fixture 20/20 tables identical, **387 `ENC1:` values ​​intact**, re-export 20 frames/54 260 bytes identical, negative control still rejected, exit 0 | seed is removed after run; DB returns empty |
| Test the client's own drill harness | 2026-10-29 | two sabotages: ciphertext shifted by 1 character → `FAILED message ciphertext differs from the dump`; table `storyKeys` dumped from `SCHEMA` → `FAILED table coverage is incomplete — drill 19 vs backup 20: missing storyKeys`; both exits 1 | coverage guard is also proven, not just a comment |
| Restore client **from UI** (Export button in real profile) | **never before** | — | need a browser session with a real account |
| Anchor KT v2 in self-hosted bundle (§39.5f) | 2026-10-30 | `server/tests/selfhostScripts.test.ts` 3/3: meta `ktV2TreeSize`/`ktV2Root`, `-expect-size`/`-expect-root` used, old bundle warning, mismatch → `exit 1`, `bash -n` OK | **not yet** run against real `.age` bundle |
| Rotate `JWT_SECRET` without losing backup R2 | **never before** | — | §39.3 |

## 39.7 If the maintainer is missing

`TODO(operator)` — fill in: who holds (a) VPS/SSH access, (b) account Cloudflare
+ R2, (c) domain registrar, (d) GitHub organization and CI secrets, (e) location
of the encrypted copy of the KT+pepper key, (f) 2FA recovery code. Without this
list, "bus factor 1" means the project stopped at the first disaster, no matter
how neat the code is.

## 39.8 Irama

- **Every PR**: drill v2 runs automatically (job CI `kt-recovery-v2`). Run
  also local (`bash scripts/kt-v2-restore-drill.sh`) when touching config/key,
  snapshot, or log write path — CI uses the drill's own config,
  not your instance config.
- **Quarterly**: Drill A (§39.4) + Client drill (§39.4b), record results in §39.6.
  Drill A takes ~2 minutes, drill client ~20 seconds, and the two don't touch
  production (own cluster `initdb`, removed at the end) — no reason go through it.
- **Any change to format `.nyxbak`** (`backupFormat`/`backupPayload`/
  `backupRestore`): execute §39.4b before merge. The old archive should remain
  open — this format is the only way to recover the client without the old device.
- **After each real restore** (disaster or practice): record the results in
  §39.6, including if step 6 (auditor) is missed — that's what makes the client
  saw `unavailable`, not missing logs.
- **Every schema change** (destructive `prisma db push`): take a manual dump
  before deploying. `deploy.yml` is now `workflow_dispatch` and `db push` properties
  fail-closed, but dumps are still mandatory because schema changes can be destructive.
- **Every secret rotation**: update §39.3 and offsite copy on the same day.
