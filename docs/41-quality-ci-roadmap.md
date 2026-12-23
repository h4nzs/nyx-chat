# 41 — Development health, audit, test, E2E, coverage, and CI roadmap

**Status:** live — updated November 12, 2026. **Replaces:**
`~/.opencode/plan/nyx-quality-ci-roadmap.md` (external plan, revision 2). This document is
**in the repo** so comments `[docs/41 §6.1]` in the code can be made resolved without
access to anyone's private directory. Part number on purpose maintained the same as the
old plan.

Unchanging principles:

1. Skipping a test is not proof of passing — the gate must be able to **fail**.
2. Coverage is a diagnostic tool, not a target; Critical modules are locked per-glob.
3. Critical tests should be deterministic — fix race, don't raise `retries`.
4. Don't build gates above the red baseline.
5. Don't claim "tested" without proof that can be read back from the log/spec.
6. Small changes, measurable, can be rolled back.

## 41.1 Short status

| Area | Status | Artifact |
|---|---|---|
| Phase 0 — green E2E | ✅ completed **and proven in CI** — run [42351711379](https://github.com/h4nzs/nyx-chat/actions/runs/42351711379), 12/12 green jobs including both E2E jobs | `web/e2e/settings.spec.ts` (new post-eject page), `web/e2e/auth.spec.ts` (logout proof + state cleanup), `1fb27815` (prefix `/api/ohttp` in test stack) |
| §6.1 web coverage | ✅ finished | `web/vite.config.ts` (`test.coverage`), `pnpm --filter nyx-web run test:coverage` |
| §6.2 server coverage | ✅ finished | `server/scripts/test-coverage.mjs` |
| §6.3 changed-lines | ✅ complete (web; non-blocking) | `scripts/check-changed-lines.mjs`, step in job `unit` |
| §6.4 `groupLifecycle.spec.ts` + `groupEra.spec.ts` + `groupFaults.spec.ts` | ✅ (HTTP contract + crypto era + 4/4 scenario) | `web/e2e/groupLifecycle.spec.ts`: 3 browser contexts, create group, add members, gate token, admin rotation, kick rotate token era, purge 409/204; **passed 4.1 minutes**. Found a bug: DELETE without body → `req.body` undefined → valid kick 500 (fixed in `routes/conversations.ts`). `web/e2e/groupEra.spec.ts` closes that limit: two real accounts, group created via modal UI, initial era message, epoch rotation from info panel (`POST /:id/epoch` → `rotateGroupKey` → mailbox), then old era **and** new era remain readable after reload; **passed 4.6 minutes**. `web/e2e/groupFaults.spec.ts`: socket breaks during rotation and reloads in the middle of rotation; **pass 2.8 minutes** — three scenarios: socket breaks during rotation, reloads in the middle of rotation, and member mailboxes are held during new era distribution; discovered two product bugs, both fixed (`App.tsx` hanging socket connection on `accessToken` JS resulting in session cookie getting stuck on `connecting` after reload; broken rotation leaving `pendingToken` never completed). The fourth scenario (`group:fulfilled_key` before `metadata:updated`) is proven at the unit level (`groupMailbox.test.ts`). |
| §6.5 required-tests gate | ✅ finished | `web/e2e/required-tests.json`, `web/e2e/verify-required-tests.mjs`, 2 steps in `ci.yml` |
| §6.6 MinIO success path R2 | ✅ run local + CI | `R2_ENDPOINT` in `server/src/config.ts` + `resolveR2Endpoint` (`utils/r2.ts`); 4 contract tests + 1 opt-in test `NYX_R2_SMOKE=1`; presign→PUT→HEAD→GET→DELETE real pass against `rclone serve s3` (full SigV4, 5/5). Job `unit` runs `rclone serve s3` v1.75.2 (`NYX_R2_SMOKE_CREATE_BUCKET=1`) without adding required check |
| §6.7 PIR two servers | ✅ WP1–WP9 | decision 2026-11-09: ChalametPIR (no proof) replaced **XOR-PIR two servers + sharding** — lie detection from one honest server, no proof and no hint. Contracts, shard builder, A/B sidecar, two-server proxy (`PIR_SERVERS`), and XOR client (two OHTTP relays + manifest verification) are in place; The old path has been deleted. Template units + metrics/ops alerts are also available (WP7). E2E two servers + vector cross-impl already (WP8, drill CI `pir-e2e`); WP9 = cleaning of remaining old paths + `STATUS.md` (completed). Performance measured manually via `scripts/bench/pir-query.mjs` (2026-11-11: p95 3.8 ms; 2026-12-20 local rerun: p50 4.168 ms / p95 11.252 ms / p99 16.744 ms, 2,560 B/query, RSS 1.60× on 8 MiB shard; research target p95 ≤10 ms missed on shared host, regression limits passed — see §41.9 and `docs/42`). |
| §6.8 KT live E2E | ✅ ABI 2 | `web/e2e/ktLive.spec.ts`: config `abiVersion: 2` + key ML-DSA-65, `/head`, anchor `distinguished`, public proof `POST /search`; **1.4 minute pass** against local KT v2. Interop `cmd/kt-client` remains an advanced item. |
| §7.1 WebKit/Firefox smoke | 🟡 production harness; WebKit 2 pass + 2 skip, open Safari risks | `firefox`/`webkit` in `playwright.browsers.config.ts` (production build + `vite preview` since November 26, 2026, because ESM dev Vite worker was rejected COEP WebKit), job `browsers` in `nightly.yml`. **First green run November 13, 2026** (`43433660755`, head `ee2c0f2f`, job 12.6 min): Firefox **4/4 (4.7 m)** and WebKit **4/4 (4.8 m)** for `auth.spec` + `settings.spec`, then a11y **3/3 (1.4 m)** on the same job. The next two nightly reds on the same job (`43574679145`, `43694895316`) because the Settings scan read the "SANDBOXED" badge which was `animate-pulse` (keyframe opacity 1 → 0.5); the animation was removed on `72629e60`, then nightly **`43829117924`** (head `72629e60`, job **6.0 min**) green 5/5 — Firefox 4/4, WebKit 4/4, a11y 3/3. Since the contract is "7 consecutive green days", the clock is recalculated from **16 November 2026** (no sooner than 23 November 2026). `transport`/`chat` fixed on `e2e-chrome`: WebTransport missing on Firefox/WebKit headless |
| §7.2 contract test HTTP | ✅ opt-in | `server/tests/httpContract.test.ts` (**7 sub-tests**: helmet, JSON 400, CSRF 403, body 413, csrf-token, CORS, **429**) + job `http-contract`; uses `fetch` + `app.listen(0)`, not supertest, and doesn't run on unit suite because it requires Redis/Postgres |
| §7.3 nightly fuzz/k6 | ✅ full green | `.github/workflows/nightly.yml`: 1 hour web fuzz (60.4 m), 1 hour sidecar fuzz (61.1 m), k6 100 VU ephemeral (5.8 m), contract HTTP (39 s), smoke Firefox/WebKit + a11y (6.0 m). **5/5 green jobs** in run **`43829117924`** (16 November 2026, head `72629e60`); as of November 29, 2026 **6/6 green jobs** in run **`46276244195`** (head `de49a787`, PWA entered); previous run `43433660755` (13 November 2026, head `ee2c0f2f`) was also 5/5, while `43574679145` and `43694895316` were red only in job smoke (see §7.1) |
| §7.4 flake gate + quarantine | ✅ gate | `web/e2e/quarantine.json` + `evaluateQuarantine` in `verify-required-tests.mjs` (owner/reason/expires mandatory; expired/still-running test missing = failed); self-test 18/18 |
| §7.5 E2E backup/restore | ✅ Playwright | `web/e2e/backupRestore.spec.ts`: export `.nyxbak` (**magic `NYXB`**, real download) then restore with recovery phrase read from onboarding; **pass 2.1 minutes**. Weekly drills remain. |
| §8 a11y (rest not yet) | 🟡 a11y (5 pages) | `web/e2e/a11y.spec.ts`: login, register/landing, **Settings in sessions**, and a combined test of chat + privacy status + modal story; found violations were fixed in the UI (select/input label, swatch button name, Register button contrast, `DefaultAvatar` contrast). The final contrast flake is not a color but an animation: the "SANDBOXED" badge uses `animate-pulse` which lowers the opacity to 0.5, so that the ax sometimes reads half contrast (red `43694895316`, green `43433660755` with identical color classes). The animation was removed in `72629e60` (hover still indicates interactive, test checks contrast instead of animation); 3 consecutive runs of green (1.7 / 1.5 / 1.3 minutes) and nightly green `43829117924`. 2026-11-24: fourth test session scanning chat, privacy status, and modal story in one registration (third registration in a row stuck at `REGISTRATION_BURST_LIMIT`); Fixed findings: notification bell button name, contrast empty-state chat + Refresh privacy button, sr-only on story button itself. 2026-11-26: subpages `/settings/keys` and `/settings/sessions` also scanned; Fixed findings: key rotation description contrast, `CURRENT` badge contrast, and unnamed back link. Production PWA is now `web/e2e/pwa.spec.ts` (active SW + login shell when offline, configure yourself). 2026-11-26: group flow (create → info panel → Add Participant) scanned; finding of unnamed close/edit/switch/menu button and title/timestamp/Add Participants contrast fixed. Visual, perf, and mutation yet |
| §9.1 branch protection | ✅ active | 15 required contexts (13 jobs `ci.yml`, including `E2E stack`, + 2 CodeQL) |
| §9.2 Dependabot lockfile | ✅ finished | `.github/workflows/dependabot-lockfile.yml` |
| §9.4 CI hygiene | ✅ finished | `concurrency` + `timeout-minutes` 13 jobs + artifact on failure |
| §10.1 / Phase F — multi-host topology | ✅ documents + unit + sim (no second host yet) | `docs/10` §10.1: data class, 10 co-location rules, tier 4/5/8–9-host; `docs/10` §10.1 tier 5-host + §10.1.1 WireGuard/firewall/Redis auth interconnect + §10.1.2 agent remote-write. New units: `ops/systemd/nyx-prometheus-agent.service` + `ops/prometheus/agent.yml`/`central.yml`, plus host side ops `nyx-prometheus-central`/`nyx-alertmanager`/`nyx-ntfy-relay`/`nyx-grafana` (+`ops/grafana/ops-host/`; step mount on `ops/systemd/README.md`); alert `NyxMetricsSourceSilent` closes mute host case (dead agent does not generate `up == 0`). `deploy/sim`: label `nyx.host`, auditor without `ktdata`, separate PIR A/B volume, profile `SIM_SPLIT_ORIGIN=1`, assertion `smoke.sh`. Config WG + nftables per host raised `scripts/mesh/gen.sh` from `scripts/mesh/{hosts,links}.tsv` (tested: 5 hosts, `nft -c` in network namespace, NAT mode warns incoming links). Drill 50 pass rules (including `NyxRelayDown`). Separate WSS relay processes (`server/src/realtime/relay.ts`, `WSS_GATEWAY=relay`, pm2 `nyx-relay`, exporter `:9466`) exist 11-2026-29 and use the same gateway (parity locked `relayGateway.test.ts`); cutover/rollback in `docs/10` §10.10.0. `deploy/sim` is now running `relay` as service `core` with nginx `/socket.io` → `relay:4001`, so the E2E stack is actually testing this cutover (not the gateway still attached to the API). **Unverified**: real two-host stack, WireGuard mesh running, cross-machine remote-write, `--keys` lane (dev machine without `wg`) |

## 41.2 Measured baseline (5 November 2026)

The numbers below are taken from the repo, not from memory. The last column is the method
measure it again.

| Items | Value | How to measure |
|---|---|---|
| Job `ci.yml` | 15 | `python3 -c "import yaml;print(len(yaml.safe_load(open('.github/workflows/ci.yml'))['jobs']))"` |
| Workflow total | 12 | `ls .github/workflows/` |
| Spec E2E | 32 | `ls web/e2e/*.spec.ts | wc -l` |
| Web test file | 153 | `find web/src -name '*.test.ts*' | wc -l` |
| Server test files | 102 (13 Nov 2026) | explicit list `server/package.json` |
| Go KT Test | 58 | `cd server/kt-query && ./build.sh test` |
| Alert rules | 50 | `grep -c '^\s*- alert:' ops/prometheus/alerts.yml` |
| Required contexts `main` | 15 | `gh api repos/h4nzs/nyx-chat/branches/main/protection` |
| Manifest E2E | chromium 18 / chrome 30 `mustPass`, `minTotal` 33 | `web/e2e/required-tests.json` |
| PR core suite | 18 tests in 15 specs (`web/e2e/core-specs.json`), 2 parallel shards | `pnpm --filter nyx-web run test:e2e:core` |
| E2E job duration | 19.5 m (`chromium`) / 17.2 m (`chrome`) on run `43692225973` before sharding; limit 40/45 m | run Actions page |
| Dependabot alert opens | **0** as of 30 Nov 2026 (4 old `rustls` already closed) | `gh api .../dependabot/alerts?state=open` |

## 41.3 Phase 0 — green main (proved green in CI)

> Repair E2E (`82b94359`, `04fd58af`) has been pushed and run CI
> [42351711379](https://github.com/h4nzs/nyx-chat/actions/runs/42351711379)
> (commit `dabeb44c`) closes this phase: **12/12 green jobs**, incl.
> `E2E (Playwright, Chromium)` and `E2E (full Chrome — WebTransport/QUIC active)`.
> Further improvements that were also evident in that run: single quote on
> expression `concurrency` (`e7953b80`), S3 smoke uses `rclone serve s3`
> replaces the no longer distributed MinIO image (`805c06fe`), and name
> env `NYX_RCLONE_VERSION` to avoid reading rclone as flag `--version`
> (`dabeb44c`).

- `settings.spec.ts` checks protected routes via **new page in context
  same**, not `goto()` on the page running `window.location.replace('/')`
  (that's what used to produce `net::ERR_ABORTED`), and without that `catch(() => {})`
  create a vacuum assertion.
- `auth.spec.ts` proves logout actually revokes the session before re-logging in,
  and clearing the local state of the stable page (race "Execution context
  was destroyed").
- OHTTP: the root of the problem is not the token/trust-proxy but **prefix `/api/ohttp`
  missing in test stack** (`1fb27815`); spec now reads relay status instead
  just wait for the result text.

## 41.4 P0 — signal foundation

### 6.1 Web coverage — complete

`web/vite.config.ts` → `test.coverage`: provider v8, reporter `text`,
`json-summary`, `html`, `lcov`, `reportOnFailure: true`. Floor applies **per
file** (Vitest glob behavior) for `spqr*`, `kt*`, `group*`, `privacy*`,
`keychainDb`, and `messagePipeline`.

**Numbers per glob — measured value, floor, and reason for each exception — are in
`docs/11` §11.1d, sole source.** Do not copy the table here lest
no two lists can diverge. The principle remains: global
(lines/functions/branches/statements) is deliberately **0** because global numbers can
up and down due to files that have been tested and actually cover critical modules, and
`src/utils/crypto.ts` is **not** floored because it is a walking surface
crypto worker and tested via E2E.

### 6.2 Server coverage — complete

`server/scripts/test-coverage.mjs` reads script `test` from `package.json`
(the only list of test files) and then run it with
`--experimental-test-coverage`; there is no second list to deviate from.
It failed because `NODE_OPTIONS` rejected the flag, so the runner called
`process.execPath` directly with `--import tsx` and `--enable-source-maps`.
Baseline 3 Nov 2026: lines 77,3% · branches 84,7% · functions 79,4% → gate
**72/78/74**.

### 6.3 Changed-lines — done for web, non-blocking

`scripts/check-changed-lines.mjs` compares the changed row with
`web/coverage/lcov.info`; `--diff-file <patch>` allows testing without
change repo. In CI it goes to job `unit` in PR with `continue-on-error`
until the global figure stabilizes at 10 runs. Server not yet possible: Node native reporter
does not output lcov.

### 6.4 `groupLifecycle.spec.ts` + `groupEra.spec.ts` + `groupFaults.spec.ts` — HTTP contracts, crypto era, all four scenarios covered

Three context browsers, using existing endpoints (`POST /api/conversations`,
`/participants`, `/leave`, `/group`, `/key-rotation`, `POST /api/groups/:id/epoch`,
mailbox, sync). Scenario: create + send, add members before first message,
remove member (new era pull must fail), add back, epoch rotation
forced with `X-Admin-Token`, old era messages remain unreadable from archive. Pluses
fault injection: delay `metadata:updated`, send `group:fulfilled_key` before
metadata, disconnect socket during rotation, reload during rotation.

**Status November 7, 2026:** running new **HTTP contract** (3 context
real: create group, token gate `403 BLIND_AUTH_REQUIRED`, admin rotation, kick
rotate token era, purge `409 MEMBERS_REMAIN` → 204) and it's in
`mustPass`.

**Status November 14, 2026 — crypto era complete:** `web/e2e/groupEra.spec.ts`
(2 contexts, **4.6 minutes passed** in chromium) create group via modal UI which
the same as users, sending early era messages and ensuring members
read it, play the epoch from the group info panel (`GroupInfoPanel` →
`rotateGroupEpochNow`) not via request, then proves the message of the new era
members read and **old era messages remain readable after page reload**
on both sides — it's key evidence of an era long preserved, not just in memory. Spec
this goes in `mustPass` for `chromium` and `chrome` (`minTotal` 24 → 25).

Two things discovered while writing it, both noted in the head of the spec:
`playwright.config.ts` does not specify `actionTimeout`, so the action locator does
never resolve to hang until the test budget is exhausted (spec wear
`setDefaultTimeout(60_000)` per page); and the group must be created **before**
navigation of any conversation, because click `New Group` while navigation is still
running makes the modal unmount 200 ms later.

**Status November 15, 2026 — all four scenarios covered:**
`web/e2e/groupFaults.spec.ts` (one group shared, **pass 2.8 minutes** in chromium)
runs three scenarios that can be triggered from the client without changing servers:

1. **Socket broke during rotation** — `context.setOffline(true)` before click
   "Rotate Encryption Keys Now": rotation keys should fail with a toast
   `Key rotation failed`, the group remained in the old era, and after the network returned
   The next message is still sent and read by the member.
2. **Reload in the middle of rotation** — click rotation then `page.reload()` immediately:
   old era archives must still be read, composer must be alive again, new messages
   sent, and the next rotation (healthy tissue) was successful — no evidence
   half rotating group.

This spec discovered **two product bugs**, both of which were not test issues:

- **Fixed (`web/src/App.tsx`)**: effect "Manage Socket Connection"
guarded by `if (token)` on `accessToken` in memory. On session based HttpOnly
cookie, `silentRefresh()` simply validates via probe `GET /api/users/me` then
returns `true` **without** issuing JS tokens, so after reloading the gate it's
always false → `connectSocket()` never called → stuck status `connecting`, banner
`ESTABLISHING_UPLINK` eternal, composer dies, even though REST 200 (valid
cookie). Socket authenticates via cookie (WSS `withCredentials`) or ticket
`/api/auth/transport-ticket` (WebTransport), so empty tokens are valid; gate
removed.
- **Fixed (`web/src/lib/groupEpochRotation.ts` + `web/src/App.tsx`)**:
  interrupted rotation leaves `pendingToken` at `nyx_group_epoch_state`
  and nothing resolves after reload, so the client polls
  `POST /api/groups/:id/mailbox/pull` with old group token → 403 each
  ~10 seconds (12+ times per 120 seconds) and key distribution is stuck until admin
  rotate manually. Two changes: (a) `maybeRotateGroupEpoch` passes check
  policy if `pendingToken` exists (`mustFinish`) — that's a must job
  completed, not a new rotation, and the same tokens are reused accordingly
  docs/37 §37.3.6; (b) `resumePendingGroupRotations()` is called once
  shell app is ready (before `startGroupEpochLoop`) to complete rotation
  pending belonging to any group. Locked 9 tests in
  `web/src/lib/__tests__/groupEpochRotation.test.ts` (including “pending rotation
  resolved even though the policy says skipped” and “only touches groups that
  have `pendingToken`”).

**Third scenario — mailbox is on hold.** `POST /api/groups/*/mailbox/pull` hung on the
member's page via `page.route`. Run 10 findings: a new era message **still reading** even
though the mailbox is on hold, because the target has not been confirmed also served by the
backup line `group:fulfilled_key` → `session:new_key`. So assertion “message must wait for
lock” is incorrect and has been replaced: tested are (a) the lever is on (`heldPulls > 0`),
(b) the message of the new era is read without reload, (c) unmounted mailboxes do not
duplicate messages (count remains 1). The claim “distribution is completely restrained”
cannot therefore be made of `page.route` as long as the socket-level backup path is alive.

**Fourth scenario — `group:fulfilled_key` before `metadata:updated`.** Second
event is socket-level (`transportClient.ts`, `realtimeHandlers.ts`), so no
can be injected via `page.route`. Proved at unit level:
`web/src/lib/__tests__/groupMailbox.test.ts` → *“the key to the new era is accepted though
metadata for that era didn't exist yet (key-before-metadata)”* — mailbox page only
contains one `KEY_ENVELOPE` (no META) still forwarded to
`storeReceivedSessionKey`; key is stored per `conversationId` and decryption
rescheduled after the metadata is decrypted.

Spec enters `mustPass` for `chromium` and `chrome` (`minTotal` 25 → 26), and
proven green in CI: run `43700149030` (head `5e470d43`) 12/12 successful job,
`E2E (Playwright, Chromium)` 20.9 minutes and `E2E (full Chrome)` 19.7 minutes.

### 6.5 Required-tests gate — complete

`web/e2e/required-tests.json` (`minTotal`, `mustPass`, `allowedSkipReasons`) +
`web/e2e/verify-required-tests.mjs` reads Playwright's JSON report. Fails if:
entry matches 0 tests, test `mustPass` was skipped, or skipped without reason
registered. `--self-test` runs 18 synthetic scenarios (8 gates: pass, skip
reason, test must be skipped, skip without reason, reason not permitted, test
lost, numbers dwindling; 4 quarantines: valid, expired, lost test, still
walking; 6 snapshots: matched, lost test, new test, out of sync `minTotal`, and
two core mode cases) and follow the path in CI.

**Since November 28, 2026 PR runs the core suite, not the entire suite.**
`web/e2e/core-specs.json` is the only core spec list (18 tests, 15
file: all `mustPass` chromium + `clientVersion` + `errorBoundary`);
`playwright.core.config.ts` reads it, and gate `--core` reads the file
the same so `minTotal` is replaced by the number of core tests in the snapshot and `mustPass`
filtered to the core file. CI runs it as **two parallel shards** with
DB respectively (`ci_db_shard1/2` via `NYX_E2E_DATABASE_URL`), report blob
the two shards are combined `playwright merge-reports`, then the job is named
`E2E (Playwright, Chromium)` (required context name, intentionally unchanged)
running gates on combined reports. Steps that require another stack (OPFS, PQ v2,
OHTTP, scrape alert) move to parallel running job `e2e-extras`; that job
also running smoke Firefox on the production build (WebKit is on nightly). Full suite stay
available: `pnpm --filter nyx-web run test:e2e:full`. Since **29 November 2026**
full suite `chrome` is run by **`e2e-stack`** (all services via Docker
Compose), while `e2e-chrome` is the only subset that really needs Chrome
full + sidecar/coturn (`web/e2e/wt-specs.json`) with core gate mode.

Cakupan `mustPass` (per 29 November 2026): auth (register/login/wrong password),
profile, security, settings, recovery, deviceLinking, group lifecycle, group era,
group faults, backup/restore, **panic wipe**, client version gateway (2 tests), and
error boundary chunk failed — **18 tests in chromium** — plus transport (2), chat,
burner destroyed-after-reload, call (coturn), ktLive, ohttp, privacyPassSync,
pqV2 (3), and spqr in chrome (**30 tests**). That remains outside the chrome `mustPass`
only `pqBenchThrottle` (opt-in) and photo burner (requires R2); both really
skip with the reason written in run `46240877571` (30 passes, 2 skips).
The numbers in this paragraph are behind (10/13) seconds
`groupEra`/`groupFaults` in; since 2026-11-24 `web/e2e/required-tests.snapshot.json`
locks the set `file::title` and the gate requires `minTotal` to be equal to
number of snapshot entries. New/changed tests cannot pass without updating
snapshot (`pnpm --filter nyx-web run test:e2e:snapshot`, run from `web/`),
and the changes are visible in the review. Skip
only valid if the label matches `allowedSkipReasons`; new reason means PR
which changes the manifest. (`call.spec.ts` is now in `mustPass` **chrome**
because `e2e-stack` always turns on coturn; in `chromium` it stays outside
`mustPass` and skip with written reasons.)

**Flake trend (since November 28, 2026).** `web/scripts/e2e-flake-summary.mjs`
(`pnpm --filter nyx-web run test:e2e:flake-summary`) reads JSON report and
writes `flake-summary.json` + `flake-summary.md` contains pass/flaky count
(pass after retry) / fail / skip per project along with flaky test titles. Jobs
`e2e` uploaded both as artifacts `e2e-core-report` with
`if: always()`, so the summary is still there even though the gate is red. This summary
**doesn't** hide flake: the flaky `mustPass` test still fails
gate, and `quarantine.json` remains empty until there is an owner/dated entry
really needed.

### 6.6 MinIO / successful path R2 — real path executed

Seam `r2Endpoint` is in `server/src/config.ts` + `server/src/utils/r2.ts`
(The S3 client is created when the module is loaded, so the env must be present before booting).
`server/tests/r2Endpoint.test.ts` contains 4 endpoint contract tests **and** one test
opt-in (`NYX_R2_SMOKE=1`) which executes put object (server path) → HEAD →
presign GET → presign PUT from client → HEAD again → GET object contents → DELETE
against real S3-compatible endpoints. Running November 5, 2026 in
selfhost machine with `rclone serve s3` (`:9000`, SigV4 validated): **5/5 pass**.
Two corrections this path found: SigV4 `region: 'auto'` rejected endpoint
non-R2 (now `us-east-1` if `R2_ENDPOINT` is set) and `r2Configured()` was
requires `R2_ACCOUNT_ID` so MinIO is always 503. Since November 7, 2026 job
`unit` on `ci.yml` running `rclone serve s3` (pinned version `v1.75.2`) — MinIO
no longer distributes free images/binaries (`docker minio/minio` rejected,
`dl.min.io` 410), while rclone keeps validating full SigV4 — then
run the same test as
`NYX_R2_SMOKE=1 NYX_R2_SMOKE_CREATE_BUCKET=1`; deliberately in an existing job
so that the list of 12 required checks does not change. **Not yet**: E2E scenario
`available: true` → archive uploaded → new device downloaded; negative path
503 already exists and must still pass.

### 6.7 PIR two servers — done WP1–WP9 (feature remains default off)

**Decision 2026-11-09** changes direction: ChalametPIR (no proof, hint ±11 MB,
global rebuild every epoch) replaced **XOR-PIR two servers + sharding**. Reason,
wire, gate, and work package contracts are at `docs/42-pir-two-server-sharded.md`;
this section only records the status.

- WP1 ✅ kontrak `xor-pir-v1` + record v2 + manifest (`packages/shared/src/pir.ts`).
- WP2 ✅ builder per shard (cuckoo 3-candidate, `dbRoot`, manifest ML-DSA-65) in
  `server/src/pir/{shards,manifest}.ts`.
- WP3 ✅ core XOR-PIR on `server/pir-sidecar/src/{pir,shard}.rs`: share bits
  LSB-first, `answer(share)`, `dbRoot` validation against slot contents, hot-swap
  per shard with monotonous epochs.
- WP4 ✅ sidecar role A/B: `/health`, `/manifest?shard=N`, `/query?shard=N`,
`/admin/rebuild` per shard; ChalametPIR (`/params`, old snapshot, `bench:pir`)
  removed from binary.
- WP5 ✅ proxy `/api/pir/:server/{manifest,query}?shard=N`: configuration
  `PIR_SERVERS` (≥2, boot failure if less), pinned manifest key, and
  verify signatures before forwarding; job rebuild signed per
  server, ensuring `dbRoot` is identical, then hot-swap both sidecars.
- WP6 ✅ new client path: `web/src/lib/pirManifest.ts` (pin + verify
manifest ML-DSA-65), `pirClient.ts` (XOR two answers per shard), `ohttpClient.ts`
(relayUrl per request). Old path removed — `packages/pir-wasm`, entries
`wasm-artifacts.json`, `pir.worker.ts`, `pirParams.ts`, and error codes
`PIR_PARAMS_INVALID` no longer exists.
- WP7 ✅ operational: 8 PIR metrics (`server/src/utils/metrics.ts`), 4 alert +
firing/non-firing cases in drill (`NyxPirTampered`, `NyxPirDesync`,
  `NyxPirSidecarDown`, `NyxPirRebuildStale`), systemd template
`nyx-pir@.service` (`%i` = a/b → :9470/:9471), and docs/10 §10.19 is written
  reset for two servers.
- WP8 ✅ testing: cross-implementation vectors in
  `server/tests/fixtures/pirVectors.json` is shared by
  `server/tests/pirVectors.test.ts` (Node) and Rust tests
  `cross_impl_vectors_match_fixture`; E2E two real servers in
  `web/e2e/pir.spec.ts` + `web/playwright.pir.config.ts`
(`pnpm --filter nyx-web run test:e2e:pir`, job `pir-e2e` at `drills.yml`)
  proving hits via XOR of two servers + OHTTP, misses, and zero requests to
  `/api/users/search`.
- Performance (2026-11-11, `node scripts/bench/pir-query.mjs`): `S=4096/R=2048`
    p50 2.5 ms / p95 3.8 ms / p99 5.1 ms, 2,560 B per sidecar query (15,360 B per
full search), RSS 1.61× on 8 MiB shard and 1.16× on 32 MiB. Target-versus-measurable numbers are split in `docs/42`.
- WP9 ✅ cleanup: `STATUS.md` logs suite `xor-pir-v1` and route
  `/api/pir/:server/{manifest,query}` (checked by `scripts/check-status.mjs`),
and documents that still describe single-server PIR are flagged
  superseded. The feature remains **default off**, so there is no change in behavior
  user until `PIR_ENABLED` is powered on.
- `PIR_TAMPERED`/`PIR_DESYNC` is proven in `web/src/lib/__tests__/pirClient.test.ts`
  (mock two servers), not with a deliberately broken live sidecar: sidecar
  rejects shards whose `dbRoot` doesn't match, so rebuild path can't be done
  used to inject damaged records. Don't write the assertion "proof is false
  rejected" — `xor-pir-v1` does not use proof; the guarantee is two servers with
  an honest one.

### 6.8 KT live E2E — ABI 2 proven; `cmd/kt-client` interop to follow

Read KT on client now **ABI 2** (config without `abiVersion: 2` → `unavailable`,
no silent fallback to verifier v1); write via `KT_V2_SERVER_URL`, read
via `KT_QUERY_URL`, rollback now requires redeploy instead of env flip. E2E browsers
it's best to test the path actually used: `/api/keys/kt/*` → KT service →
WASM verifier, including fail-closed monitor (`verifyMonitor` success before state
written) and proof tampered with → UI does not show "verified".

**Status 8 November 2026:** ABI 2 transport line has been tested —
`ktLive.spec.ts` register account, then check `config` (abiVersion 2 + key
ML-DSA-65 3904 hex), `/head`, anchor `distinguished`, and public proof
`POST /search`; **1.4 minute pass** against local `nyx-kt-query-v2`. Verify
The proof in WASM and the fail-closed monitor are already locked in unit tests
(`keyTransparency.test.ts`, `ktMonitoring.test.ts`), not duplicated in E2E.
Interop `cmd/kt-client` remains a separate item per decision §41.7(a).

## 41.5 P1/P2 — status per 5 November 2026

- **§7.1** WebKit/Firefox smoke — **green on nightly November 13, 2026**:
  `firefox` and `webkit` in `web/playwright.browsers.config.ts` (build
  production + `vite preview`), job `browsers` in `nightly.yml` (auth + settings).
  The production build was used because WebKit 26.6 refused to import the dev's Worker ESM
  Vite server under COEP (bug 261734: CORP does not apply to import in
  in Workers); Bundled workers do not have runtime imports. Run `43433660755`
(head `ee2c0f2f`) done 5/5 green job: Firefox 4/4 (4.7 m), WebKit 4/4
(4.8 m), a11y 3/3 (1.4 m). What's hanging WebKit isn't the tests:
  the dev build is missing `sw.js`, and touches `navigator.serviceWorker` in
  WebKit freezes the main thread — hence all push/SW paths now
  via `isPushSupported()` (`web/src/lib/pushSupport.ts`) which requires
  production build before touching `navigator`. The trust step budget is
  `TRUST_STEP_TIMEOUT_MS` = 180 sec with measured numbers (Firefox CI 1.3 m,
  Local WebKit 45–60 sec), not the 90 sec that truncates legitimate work.
  **Move to PR after 7 green days** (November 20, 2026 at the earliest).
  **November 26, 2026**: harness moved to production build +`vite preview`
  (`playwright.browsers.config.ts`) due to COEP Worker ESM WebKit bug; count
  7 day restart from first nightly green with this harness.
  **November 29, 2026** — WebKit back to testing with **persistent profiles**
  (`web/e2e/helpers/engine.ts`, `NYX_PERSISTENT_CONTEXT=1` in nightly steps):
  Playwright Test always uses in-memory context, and that's where WebKit refuses
  `createSyncAccessHandle` (`UnknownError: … unknown transient reason`) so
  VFS `opfs` was never registered (`sqlite3mc_vfs_create('opfs')` rc 12) and
  registration is dead. A probe in the official Playwright image proved the profile on the disc
  makes OPFS work on page **and** worker. Nightly results `46270008347`
  (head `bdad0aed`): WebKit **2/4** — `Register with Proof of Work` (44,7 dtk)
and `Fail login with incorrect password` (5.6 sec) pass; `Login correctly password` and `Emergency eject` still fail because **`SQLite worker timeout after 30000ms`** (first SQLite request after login/some navigation
  worker never answered, tested then died at 240 sec limit). Strongest guess:
  exclusive OPFS handle held by previous page/tab — WebKit does not share
  sync access handles between tabs. **Open**, noted as a Safari risk, right
  closed: both tests were `test.skip` **only for project `webkit`** with
  the reason is written in the spec, so that nightly it still signals the line
  registration/login-failed instead of all red. Nightly `46276244195`
  (head `de49a787`) confirmed: green smoke job with WebKit 2 pass + 2
  skip. `transportFallback` has entered config but has never run on CI.
- **§7.2** Contract test HTTP — **completed as an opt-in test**:
  `server/tests/httpContract.test.ts` (7 tests) executed job `http-contract`
  nightly. Env is set before `import app`; Redis is connected **before** import
  because the store limiter is created when the module is loaded (if reversed, all requests
  500 `ClientClosedError` — that's the first one this test found). Wearing
  `fetch` + `app.listen(0)` instead of `supertest` (no need for new dependencies).
  **Added November 8, 2026**: rate-limit 429 (unique bucket through
`CF-Connecting-IP` to not eat E2E's 127.0.0.1 limiter) — suite
  **pass** (`node:test` reports 8 tests: 7 sub-tests above + wrapper).
  **Added November 12, 2026**: `COOKIE_DOMAIN` (`Domain` attribute on cookie
  CSRF) and rejected OHTTP bearer token `403 OHTTP_SCOPE_DENIED` outside
  allowlist — both pass in contract suite (9/9). Gate sequence
  `token → admin → member count` was also tested via a real HTTP request on
  `groupLifecycle.spec.ts`: no token → 403 `BLIND_AUTH_REQUIRED`, token only
  → 403 `ADMIN_AUTH_REQUIRED`, both with remaining members → 409
  `MEMBERS_REMAIN`.
- **§7.3** Nightly — **full green November 13, 2026**:
  `.github/workflows/nightly.yml` (02:00 UTC) contains a 1 hour web fuzz, fuzz
  sidecar 1 hour, k6 100 VU on ephemeral stack, smoke Firefox/WebKit, a11y, HTTP
  contracts. Run `43433660755` (head `ee2c0f2f`) completes **5/5 jobs green**:
  web fuzz 60.5 m, sidecar fuzz 61.1 m, k6 5.8 m, HTTP contract 55 s, browsers
  12.6 m. Drill remains at `drills.yml`; k6 can only go to the stack ephemeral.
- **§7.4** Flake quarantine — **finished**: `web/e2e/quarantine.json` +
`evaluateQuarantine` in `verify-required-tests.mjs`. Mandatory entry
  `owner`/`reason`/`expires`; expired, lost tests, or pending tests
executed to thwart the gate. Self-test 18/18 (8 gates + 4 quarantine + 6 snapshots).
**Not yet**: flake metrics from report and `retries: 0` (need 10 green runs first).
- **§7.5** E2E backup/restore — **scheduled, not per-PR**: job
  `client-restore` in `drills.yml` running `scripts/client-restore-drill.sh`
  weekly on top of real Postgres dumps. **Playwright track added November 8th
  2026**: `web/e2e/backupRestore.spec.ts` creates `.nyxbak` via Settings
  (magic `NYXB`, real download), then restore the same files with recovery
  phrase read from the onboarding modal — **passed 2.1 minutes**, logged in
  `mustPass`.
- **§8** a11y — **page without completed session**: `web/e2e/a11y.spec.ts` +
  `@axe-core/playwright` + `playwright.a11y.config.ts` (without global reset DB,
  so that it can run on machines with `server/.env` production). First scan
  found serious `color-contrast` in Login (3 nodes) and Register (2 nodes);
  **The UI is fixed**, not the rules are turned off. Since November 8, 2026 spec
  also scanned **Settings in session** and found `select-name`, `label`,
  `button-name`, as well as contrast `DefaultAvatar`; everything is fixed in the UI
  (aria-label select/input, swatch button name, Register button contrast and
  avatars). **November 13, 2026**: job `browsers` found another one
  `color-contrast` serious — "SANDBOXED" badge in Settings
  (`text-yellow-500` over tint `bg-yellow-500/10` ≈ 1.4:1) — fixed in
  UI becomes `text-yellow-800 dark:text-yellow-300`; phase a11y then green
  **3/3 (1.4 m)** in run `43433660755`. 2026-11-26: Production PWA (SW + offline
  shell) and the Settings keys/sessions subpage is also scanned. **26 November
  2026**: group flow (`create group` → info panel → Add Participant) scanned
  with one account + fake contacts/members; corrected finding: button
  close/edit group, switch cover traffic, and anonymous member menu, contrast
  sidebar title/timestamp as well as the Add Participants button, and `text-accent`
on member actions. The info panel is scanned via `AxeBuilder.include()` so that
  the chat element behind the overlay is not read. Visual regression,
  mutation, chaos/race, and cross-account leaks yet. Budget
  production bundle size is active (`check:bundle-budget`, nightly job `pwa`),
  but there is no runtime/visual budget yet.

## 41.6 Engineering health

### 9.1 Branch protection — active

15 required contexts = 13 `ci.yml` jobs (including `E2E stack`) +
`Analyze (actions)` + `Analyze (javascript-typescript)`. `strict: false`,
`enforce_admins: false`
(admin bypass for emergency, reason noted), without mandatory PR/review,
force-push and branch deletion are blocked. Content gate (manifest, coverage) is on
inside a job — a required check is only as strong as the job that runs it.

### 9.2 Dependabot — done

Dependabot per-`directory` only changes `<workspace>/package.json`, doesn't it
`pnpm-lock.yaml` is root, so every PR dies on `ERR_PNPM_OUTDATED_LOCKFILE`.
`dependabot-lockfile.yml` regenerates the lockfile (`--lockfile-only`) and
pushed it to the PR branch via GitHub App (`vars.APP_ID`+
`secrets.APP_PRIVATE_KEY`), because pushing `GITHUB_TOKEN` does not trigger a re-CI.
`ci.yml` remains `--frozen-lockfile`. Without the App, the job will not work and homework will happen
stay red with an honest message. Details: `docs/25` §25.5.

### 9.4 CI hygiene — complete

- `concurrency` per ref; `cancel-in-progress` is just for PR, push to `main`
  never cancelled.
- `timeout-minutes`: build 15, wasm 20, unit 20, pir-sidecar 20, sidecar 20,
  lint 5, alerts 5, dr-oracle 15, kt-recovery-v2 20, audit 5, e2e 40,
  e2e-extras 45, e2e-chrome 35, e2e-stack 120 (suite stack ~72 minutes locally +
  build image; 90 is too tight).
- **`e2e`'s 40 minute budget almost broke (November 15, 2026)** due to
  `dismissOnboardingTour` waits for Quick Tour 45 seconds at each registration,
  even though the tour is **never** rendered right after registration:
  `hasCompletedOnboarding` only comes from `GET /api/users/me`, whereas
  the register/login response doesn't load it (`Chat.tsx` renders the tour only when
  flag value `false` from the store). Core suite takes up 33.5 m, job cancelled
  at 40 m 15 s and the OHTTP step never works. Repair (`3b9351c4`):
  `page.addLocatorHandler` closes the tour right before the next act, so
  no blind waiting — and tours that show up late (chunk lazy slow on
  CI) remains closed. Measurable results in run `43692225973`: `E2E (Playwright, Chromium)` **19,5 m**, `E2E (Full Chrome)` **17.2 m**, both green.
- Artifact `web/test-results/` + `web/playwright-report/` uploaded on failure.

### 9.6 Triase advisory Dependabot — 16 November 2026

Ten advisories are open (2 high, 5 moderate, 3 low) when `main` is green
12/12 on CI and clean `pnpm audit --prod` — so everything is on track
dev/build, not the production runtime. Nine closed by raising the version, one
closed with written reasons.

| Package | From → to | How to | Evidence |
|---|---|---|---|
| minimatch | 10.2.6 → 11.0.8 | override `>=11.0.1` (GHSA-g3hv-75wg-m249) | `pnpm install` exit 0, `pnpm audit --prod` bersih |
| glob | 11.1.0 → 14.0.6 | override `>=14.0.2` (GHSA-3g3m-2fjr-6pw4) | `pnpm --filter nyx-web run build` exit 0 |
| serialize-javascript | 7.1.2 → 7.1.4 | override `>=7.1.3` (GHSA-m5mm-p8h7-m29v) | `pnpm install` exit 0 |
| vitest, @vitest/coverage-v8 | 4.1.11 → 4.1.12 | `web/package.json` (GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp) | `npx vitest run`: 138 files / 1154 tests passed, exit 0 |
| rand (PIR sidecar) | 0.9.1 → 0.9.3 | `Cargo.toml` `=0.9.3` + `cargo update -p rand --precise 0.9.3` | `cargo check` clean |
| google.golang.org/grpc | 1.82.1 → 1.83.2 (+ x/net 0.57.0 → 0.58.0, x/text 0.40.0 → 0.41.0) | `go.mod` + vendor tree | `./build.sh test` (58 tests) + `scripts/check-vendor.sh` |

**glob.** `glob@11` is a runtime dependency of `workbox-build@7.4.1` (via
`vite-plugin-pwa@1.3.0`) which is only used during build to compile the manifest
precache. Override to 14 also changes `path-scurry` 2.0.2 → 3.0.0 and removes
`jackspeak`/`package-json-from-dist`. Feasibility is proven through a web build
for real (`sw.js` is still generated), not through compatibility assumptions.

**grpc, two loops.** The range `GHSA-2v4p-qf9q-27wj` changes in the middle
triage: first read only contains `1.82.2` as fix, then rescan
after push creates a new alert (#289) with range `>= 1.83.0 < 1.83.2`,
so 1.83.1 is not yet safe and must be upgraded to **1.83.2** (follow `x/net` 0.58.0 and
`x/text` 0.41.0, four files `http2/hpack`). `go.sum` updated with hash
official from `proxy.golang.org`, and `./build.sh test` + `scripts/check-vendor.sh`
rerun after second bump.

**grpc.** `github.com/signalapp/keytransparency` is private, so `go mod tidy`
can't be run on this repo. The vendor tree is created from a temporary copy
subtree keytransparency + `replace` to local directory, then `replace` is discarded
again; the only thing that changed was `vendor/google.golang.org/grpc/**` (64 package directory
remains the same, two new plan9 files), `modules.txt`, `go.mod`, `go.sum`.
`scripts/check-vendor.sh` confirms there are no `replace` left and all
tracked files. Two of the three grpc advisories are indeed unaffordable —
`GHSA-2v4p-qf9q-27wj` (xDS crashes when `:authority`/`Host` is missing) and
`GHSA-qc2q-p7wx-3px3` (xDS RBAC bypass) only hits the server
`xds.NewGRPCServer()`, while this service uses the regular `grpc.NewServer()`
(`cmd/nyx-kt-query-v2/main.go`). What really applies is
`GHSA-vp52-pcj8-j9qc` (HTTP/2 DATA-frame fragmentation → OOM) is hitting
any gRPC server, and that's what fixed it.

**picomatch (alert #290, November 17, 2026; new gateway November 18, 2026).** `GHSA-fc5q-39xc-vjpf`
(high, vulnerable `<= 4.0.7`) also **does not have a repair version**: `4.0.7` is
latest release in the registry. In lockfile `picomatch@4.0.7` is only brought
`fdir@6.5.0` (path `tinyglobby` → `vite`, build/dev), not production runtime
server or web, so the alert is closed `tolerable_risk` with a written reason.
If `picomatch` comes out with a new version, Dependabot will open a new alert
and that bump goes in like any other bump in the top table.

**End 11-19-2026:** the advisory no longer appears in `pnpm audit --prod`
(0 vulnerabilities, 643 production dependencies; lockfile still `picomatch@4.0.7`), so
the exception entry is removed — see gateway notes in §9.6.

**deepmerge.** `GHSA-gcqx-w48m-w2h4` does not have a repair version (vulnerable
`>=4.2.0 <=4.3.1`, and 4.3.1 latest release). Alert #281 is closed
`tolerable_risk` with written reason: carry only
`@rollup/plugin-node-resolve@16.0.3` when bundling, and merged objects
is the repo's own build configuration — not the attacker's input.

### 9.3/9.5 Audit + definition of done

Audit pass 12 closes N12-01/N12-02 and verifies F-13.
Definition of done that has not been achieved:
`main` green 10 consecutive runs, flake < 2%, critical module coverage ≥ 80/70,
nightly green 7 days, no open high > 7 days.

## 41.7 Decisions

**Already answered by practice:** target coverage (measured floor, not 80%
global — §6.1/§6.2); who can bypass branch protection (admin, with
`enforce_admins: false` and reason note); how to fix Dependabot PR
(third option: GitHub App instead of `--no-frozen-lockfile`).

**Answered November 8, 2026:** (a) KT — **ABI 2 now**, interop `cmd/kt-client` being a
continuation item; (b) PIR — **proof verification at the client was**, and since
ChalametPIR does not produce evidence, the mechanism is still open (Merkle inclusion +
signed root vs verified PIR scheme). **Decided November 12, 2026:** (c) WebKit/Firefox
remains **nightly-only**; not moved to PR until there are 7 green days. (d)
Changed-lines server **no chased**: `node --test-reporter=lcov` on Node 26 produces
only `TN:` and exit 1 on a real try, so needing a new lcov toolchain isn't worth it for
non-blocking gates. Changed-lines web is still reported and not yet blocked up to 10
stable runs.

## 41.8 How to verify

```bash
# web
cd web && npx tsc --noEmit && npx oxlint src e2e && npx vitest run --coverage
npx playwright test --project=chromium          # per spec during iteration:
npx playwright test e2e/auth.spec.ts --project=chromium
node e2e/verify-required-tests.mjs --self-test        # 18 scenarios (gate + quarantine + snapshot)
npx playwright test e2e/a11y.spec.ts --config=playwright.a11y.config.ts --project=chrome
npx playwright test e2e/ktLive.spec.ts --project=chrome      # need KT v2 on
npx playwright test e2e/backupRestore.spec.ts --project=chrome

# server
cd server && npx tsc --noEmit && pnpm test && pnpm test:coverage

# repo / CI
node scripts/check-changed-lines.mjs --self-test
bash scripts/drill-alerts.sh                    # SKIP_LIVE=1 di CI
gh api repos/h4nzs/nyx-chat/branches/main/protection
gh workflow run drills.yml                      # or wait Monday 04:00 UTC
```

**picomatch returns on November 18, 2026 — production audit gateway.** Advisory
the same (`GHSA-fc5q-39xc-vjpf`) makes job `Dependency Audit` red because `pnpm audit --prod` marks the production tree `marketing > @astrojs/react > vite/tinyglobby > fdir > picomatch`, even though **fixed version 4.0.8 hasn't yet
published** (registry stopped at 4.0.7 when checked). Dismissed again, right?
correct action for the production line, so job audit is now called `node scripts/audit-prod.mjs`: the gateway still rejects any production vulnerabilities
except those listed in `scripts/audit-exceptions.json`, and every Entries must
have `package`, written reason, and date `expires`. Entry `picomatch` expires
**2026-12-02**; once 4.0.8 (or later) is up and running installed via override
`>=4.0.4`, that entry should be deleted — gate also refuses exceptions that are no
longer needed. Negative controls were run: with no entry the gate failed (`1 problem`), so this exception is not a detour just to keep the gate green.

**Closed 11-19-2026.** Advisory `GHSA-fc5q-39xc-vjpf` stopped reporting (`pnpm audit --prod` → 0 vulnerabilities; lockfile remains `picomatch@4.0.7`), so the
"exception is no longer needed" gate rule fires first: `node scripts/audit-prod.mjs` prints `GHSA-fc5q-39xc-vjpf exception no more required … — remove from scripts/audit-exceptions.json` and job `Dependency Audit` red.
Entry removed (current file `{}`, 0 active exceptions) and the gate is green
again; override `picomatch: '>=4.0.4'` persists as protection if the advisory
appears again.

## 41.9 Phase 7 evidence (2026-12-20)

**Supply chain (G9).** `.github/workflows/supply-chain.yml` runs weekly
(Monday 05:00 UTC) + `workflow_dispatch` with `taiki-e/install-action` pinned to
`cargo-audit@0.23.0` and `cargo audit -D warnings` across all six Cargo.lock files:
`server/transport-sidecar`, `packages/spqr-wasm`, `packages/keytrans-v2`,
`packages/keytrans-wasm-v2`, `tools/hpke-xwing-vector`, `vendor/signal/spqr`.
Local run (2026-12-20, advisory DB 1,663 advisories) first found vulnerabilities
in non-vendored locks; `cargo update` fixed them and the WASM artifacts/manifest
were rebuilt with `scripts/wasm-repro-build.sh --update`. Workflow ignores only
documented IDs: `RUSTSEC-2026-0173` (`proc-macro-error2`) and
`RUSTSEC-2024-0436` (`paste`) — build-time proc macros with no fixed release. The
vendored `vendor/signal/spqr` is the unmodified upstream Cargo.lock (not used by
the shipped WASM build, which is audited via `packages/spqr-wasm`); its known
upstream IDs and yanked warning are ignored in the workflow until the next vendor
re-pin, and new advisory IDs still fail. CI run 50783908709 (2026-12-21,
`workflow_dispatch`) passed all six locks; the third-party actions are now pinned
to full commit SHAs.

**PIR latency (fresh, local).** `node scripts/bench/pir-query.mjs` (1,000 queries
+ 50 warm-ups, `S=4096`, `R=2048`, release sidecar, shared 4-core host with sim
stack and load average ≈9): p50 **4.168 ms**, p95 **11.252 ms**, p99 **16.744 ms**,
mean 5.268 ms; traffic **2,560 B/query** (512 B share + 2,048 B response); RSS
12.8 MiB vs 8.0 MiB shard = **1.60×**. Regression limits passed (p95 < 50 ms,
≤16 KB/query, RSS ≤2×); the research target p95 ≤10 ms is **not met** on this
host. Previous 2026-11-11 run: p50 2.5 / p95 3.8 / p99 5.1 ms.

**OHTTP added latency (fresh, local).** `node scripts/measure-ohttp-latency.mjs
--base http://localhost:8080 --iterations 20` against the sim stack: GET prekey-bundle
inner 401 direct mean 17.6 ms (p50 13.8, p95 39.9) vs OHTTP mean 219.8 ms
(p50 217.7, p95 308.4) = **+202.2 ms** (+1,149.9%; layers seal 59.6 ms, relay
149.4 ms, open 10.7 ms); POST groups/sync inner 200 direct mean 20.7 ms (p50 20.0,
p95 31.6) vs OHTTP mean 124.5 ms (p50 109.1, p95 214.7) = **+103.7 ms** (+500%;
layers seal 39.3 ms, relay 79.9 ms, open 5.3 ms). Mean added round trip across
the two targets: **153 ms**. These are loopback/shared-host numbers, not
production latency.

**OHTTP rerun (2026-12-23, local sim stack, 30 iterations).** GET prekey-bundle
inner 401 direct mean 12.3 ms / OHTTP 118.7 ms (+106.4 ms; seal 32.2 ms, relay
80.8 ms, open 5.7 ms); POST groups/sync inner 200 direct mean 11.7 ms / OHTTP
81.5 ms (+69.8 ms; seal 23.7 ms, relay 54.9 ms, open 2.9 ms). Mean added round
trip across the two targets: **88.1 ms**. This is still a loopback/shared-host
baseline, not production WAN latency; the relay leg remains the dominant cost.

**k6 1×/5× and 5-host topology (not rerun here).** No separate load generator is
reachable from this workspace, and the local sim host has 4 cores with load
average ≈9, so a 500/2,500 VU run would measure host saturation rather than the
current topology. Existing evidence in `docs/44` §44.16.7 (2026-12-11: 1× send
p95 54.26 ms / fetch p95 35.03 ms / 0% errors; 5× failed by host saturation)
remains the only load evidence and the 5× gate stays open. Run
`scripts/load/run-relay-load.sh` from a dedicated load-generator host against
the current topology and publish the numbers here before calling the gate met.

**ASN/NAT field data (blocked pre-launch).** Public services are offline and
there is no live registration traffic, so no field baseline can be collected
now. The shadow-mode procedure and PromQL queries are documented in `docs/10`
§10.16; collect at least a 14-day shadow baseline on the production host before
turning `ABUSE_REGISTRATION_GUARD=on`.
