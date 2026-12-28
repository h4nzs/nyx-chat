# 11 — Testing

## 11.1 Unit tests

| Package | Runner | Command | Count |
|---|---|---|---|
| server | `node:test` via `tsx` (list in `server/package.json`) | `pnpm --filter nyx-server run test` | 136 files / 1065 tests |
| web | Vitest (jsdom) | `pnpm --filter nyx-web run test` | 177 files / 1290 tests |
| kt-query | `go test` via `build.sh test` (vendor, no network) | `server/kt-query/build.sh test` | 60 tests (`go test ./... -v`) |
| sidecars | `cargo test` (Rust, pure without socket); CI also runs `cargo fmt --all -- --check` + `cargo clippy --all-targets -- -D warnings` (job `sidecar`, same as `pir-sidecar`) | `cd server/transport-sidecar && cargo test` | 34 tests (24 `lib` + 10 `main`) |
| everything | — | `pnpm -r --if-present run test` | 313 files (server 136 + web 177) |
| DR oracle | Go (second implementation, without libsodium) | `cd tools/dr-oracle && go run . -check` | vector 9 test web + interop 2 test |

Server tests are listed explicitly in `server/package.json` (`tsx --test tests/…`). They must **not** require Postgres/Redis — Prisma clients are faked (see `tests/sessionKeys.test.ts`).

Web test files live in `src/lib/__tests__/` (135 files; biometric/auto-unlock, cover traffic, group metadata/roster/pseudonyms, pairwise key delivery, refresh lock/retry, shadow-vault delete, socket sync/listeners, transport mode/queue, burner file data, local at-rest sealing, backup format/payload/transport/restore/bench, attachment backup validation, search index/bench, parser fuzz), `src/lib/storage/__tests__/` (8, SQLite storage invariants incl. FTS5 schema/parity/triggers and the encrypted-page reopen test), `src/store/__tests__/` (16), `src/utils/__tests__/` (10), `src/components/__tests__/` (10) and `src/components/ui/__tests__/` (2), plus `src/pages/__tests__/` (2).

Covered areas: password hashing, `safeEqualStrings`, JWT, `toRawServerMessage` (incl. a regression guard that `ciphertext` is never emitted), session-key blind relay, type guards, sanitize (XSS + secret redaction), URL helpers, date formatting.

```bash
# Single test file
cd server && pnpm exec tsx --test tests/mappers.test.ts
cd web && npx vitest run src/utils/__tests__/sanitize.test.ts
```

### Key Transparency writing test is opt-in (don't change it)

Two tests write **real** entries to the KT log (`keyTransparency.test.ts` line 460
and `ktIdentityLog.test.ts` line 25). Both intentionally **skip** unless explicitly
requested (`NYX_KT_LIVE_WRITE=1` + `KT_V2_SERVER_URL`):

```bash
cd server && NYX_KT_LIVE_WRITE=1 KT_V2_SERVER_URL=http://127.0.0.1:18088 \
  pnpm exec tsx --test tests/ktIdentityLog.test.ts
```

The gate is **not** the existence of `KT_V2_SERVER_URL`, and should never be returned to
there: `server/.env` always loads that variable and `src/config.ts` loads dotenv,
so the old gate makes `pnpm test` write a test entry to the current log
configured. It happened 2026-10-17 (two orphan entries entered the self-host log
`127.0.0.1:8081`; KT logs are append-only, so they cannot be deleted). The guard is in
`ktIdentityLog.test.ts` (`guard: live writes only with explicit opt-in`).
Since log v1 was retired (`docs/38`) the only writer is log v2 — use port
write v2 (default `8088`; the example above uses `18088` to avoid touching the log
currently running).

## 11.1b Backup benchmark harness (WS-C phase 5)

The framed-backup export/import path has a dedicated benchmark harness that reports
**wall time + peak memory** (implementation: `docs/31` §31.6d).

```bash
# Normal suite runs a 200-message sanity bench (always on, fast).
pnpm --filter nyx-web run test

# Full 10k-message benchmark; prints the report (time, peak heap/RSS, integrity).
pnpm --filter nyx-web run bench:backup
```

- Fixture is deterministic (LCG, no `Math.random`) and in-memory, so no IndexedDB
  or browser is required. **IndexedDB I/O time is therefore NOT included** — the numbers
  are a lower bound for crypto + serialization, not a browser profile.
- Peak memory is sampled from `process.memoryUsage()` every 10 ms during each phase.
- Gate thresholds live in `BACKUP_BENCH_BUDGET` and are deliberately loose so they
  do not flake across CI/VPS machines; the real numbers are always printed.
- Reference run (dev, Linux, Node 26, two consecutive runs, ±10 %):
  10 000 messages → 20 272 records, 4.62 MB / 79 frames; export 1.34–1.51 s,
  restore 0.62–0.77 s, peak heap ~147 MB.

## 11.1c Fuzz parsers — untrusted input (WS-G(5))

Two **deterministic** fuzz harnesses (findings can be reproduced from seed)
closing gate `docs/11` item (4) "fuzz road ≥1 hour without crash":

```bash
# Web (TS): parseTransportHello, readBackupHeader, parseBackupArchive,
# readBackupChunk, unpadBackupPayload — fast default, extend via env.
pnpm --filter nyx-web run fuzz:parsers             # 50k iterations/target
NYX_FUZZ_SECONDS=3600 pnpm --filter nyx-web run fuzz:parsers:hour

# Sidecar (Rust): frames `[opcode][len:u32 BE][payload]` + HELLO, including
# differential test against the second reference implementation.
cd server/transport-sidecar && cargo test        # 20k iterations (CI entry)
NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing
```

- The tested parser accepts input from **peer/user file**, so
  the invariant is not just "does not crash": the received value is also checked
  form (e.g. salt header = 16 bytes, `frameCount ≥ 1`, `hello.caps` in
  limit), and only `BackupFormatError` may be thrown.
- The harness has a **self-test**: deliberately damaged targets must be reported as
  findings (`fuzzParsers.test.ts`), so that "0 findings" does not mean "harness is off".
- Reference numbers (dev, Linux, Node 26 / rustc 1.95): web 5 targets × 100k iterations
= 500k inputs in ~50 s (0 finds); sidecar 160.9 million iterations in 300 s
  (536k iterations/sec, 0 finds) → 1 hour gate ≈ 1.9 billion inputs.
- What **hasn't** been fuzzed: verifier proof key-transparency (the code already exists and
  locked 89 test KT, but doesn't have its own fuzz target yet) and framing parser
  sidecar side bidi that reads from the socket (only its pure decision is tested).

## 11.1d Coverage — floors per module, not a global target

Coverage in this repo is **diagnostic tools**. Global figures are not used as a gate
(web thresholds set `lines/functions/branches/statements: 0`): a global number can rise
from already-tested code while critical modules stay untested. What is binding is the
per-glob floor.

```bash
pnpm --filter nyx-web run test:coverage       # v8, report on web/coverage/
pnpm --filter nyx-server run test:coverage    # Node native + test list from package.json
node scripts/check-changed-lines.mjs --lcov web/coverage/lcov.info --base origin/main
```

- **Web** (`web/vite.config.ts` → `test.coverage`): reporter `text`, `json-summary`,
`html`, `lcov`;   `reportOnFailure: true` so that the red run continues to produce
  numbers (that's precisely when it's needed most). Current floors in
  `web/vite.config.ts`:

| Globe | Floors (lines/branches) |
  |---|---|
  | `src/lib/spqr*.ts` | 90 / 66 |
  | `src/lib/kt*.ts` | 58 / 46 |
  | `src/lib/group*.ts` | 45 / 41 |
  | `src/lib/privacy*.ts` | 52 / 56 |
  | `src/lib/keychainDb.ts` | 30 / 21 |
  | `src/lib/messagePipeline.ts` | 2 / 3 |

The glob threshold in Vitest applies **per file**, so the number in the "floor" column
  derived from the weakest beam in the glob, not from the aggregate. Raise
  each time a test is added; do not downgrade without the reasons noted here.
- **Acknowledged, not claimed closed:** `src/utils/crypto.ts` (3,744
  lines) only 1.2% of the lines in the unit test — almost the entire surface runs on
  crypto worker and tested via E2E; `keychainDb.ts` 32% and
  `messagePipeline.ts` 2% because the path demands a real browser/SQLite OPFS.
  Therefore these three are NOT given an 80% floor: a false floor would only be forcing
  people inflate numbers with tests that don't prove anything.
- **Server** (`server/scripts/test-coverage.mjs`): read script `test` (one-
  only a list of test files) then run it with the Node flag, so it doesn't exist
  a second list that could deviate. Baseline 3 Nov 2026 **lines 77.3% · branches
  84.7% · functions 79.4%** → gate 72/78/74. Native nodes simply emit
  text report (no lcov), so changed-lines server is not yet possible.
- **Changed-lines** (`scripts/check-changed-lines.mjs`): compares rows
  changed against `lcov.info`, without Python dependencies. In CI it only works in PR
  on job `unit` and **not yet blocking** (`continue-on-error`) until the number
  global stable 10 runs. Manual test with fixture: `--diff-file <patch>`
replaces `git diff`, so this script can be tested without the repo changing.

## 11.2 E2E (Playwright)

```bash
cd web
pnpm exec playwright test --project=chromium
pnpm exec playwright test e2e/auth.spec.ts --project=chromium   # single spec
```

**Prerequisites (local):**
- Postgres + Redis running.
- API dev: `pnpm --filter nyx-server dev`.
- Web dev: `pnpm --filter nyx-web dev`.
- `e2e/call.spec.ts` needs a **running coturn** whose static auth secret matches the server (`TURN_URLS` + `TURN_STATIC_AUTH_SECRET`, `docs/10 §10.6 WS-E(1)). Locally (docker, loopback peers → `allow-loopback-peers` is required, coturn refuses loopback peers by default):
  ```bash
  cat > /tmp/coturn.conf <<'EOF'
  listening-ip=127.0.0.1
  relay-ip=127.0.0.1
  listening-port=3478
  min-port=49160
  max-port=49200
  use-auth-secret
  static-auth-secret=<same as server TURN_STATIC_AUTH_SECRET>
  realm=nyx.local
  fingerprint
  no-cli
  no-tls
  no-dtls
  allow-loopback-peers
  log-file=stdout
  EOF
  docker run -d --name nyx-coturn --network host \
    -v /tmp/coturn.conf:/etc/coturn/turnserver.conf:ro coturn/coturn:4.6-alpine
  ```
  CI does the same in the `e2e-chrome` job (apt coturn + `/etc/turnserver.conf` + `ss -lun | grep :3478`). Without coturn the spec **skips with a written reason** — it never passes through Cloudflare TURN instead.
- `call.spec.ts` needs the **chrome** project (`--project=chrome`): it drives `RTCPeerConnection` from the page, which works in any Chromium, but the spec belongs with the full-browser job and only Chrome has WebTransport next to it. It exchanges SDP **without trickle ICE**, so it must wait for `iceGatheringState === 'complete'` before `setRemoteDescription` — handing over candidate-less SDP makes ICE stall in `new` and looks exactly like "coturn is broken".
- WebTransport specs additionally need the Rust sidecar (they **auto-skip** when `WebTransport` is undefined — e.g. headless Chromium without QUIC).
- Note: on Chromium that **has** `WebTransport` but the sidecar doesn't work (dev machine), the burner/transport spec **doesn't** skip — they fail on `ESTABLISHING_UPLINK`. Run sidecar (`cargo build --release` + `JWT_SECRET`/`REDIS_URL`/`TRANSPORT_PORT=33333`) or use `--project=chrome` like CI.

**Important quirks:**
- `workers: 1` (serial) — the suite is flaky in parallel against one local server.
- **`pnpm --filter nyx-web run test:e2e:ohttp`** (`playwright.ohttp.config.ts`) fires API at **:4100** and Vite at **:5273**. On a selfhost whose OHTTP relay is already on (`nyx-ohttp-relay` also uses :4100), the test stack fails `EADDRINUSE` — stop the relay first (`systemctl --user stop nyx-ohttp-relay`) or run the suite on a separate checkout/machine. The port is hardcoded in the config (the CI doesn't have a relay on the same host). The same stack turns on `PP_SYNC_REQUIRED=1` and runs `e2e/privacyPassSync.spec.ts` (sync without cookies: 403 without proof, 200 with token, 403 when token repeats).
- `e2e/global.setup.ts` wipes the local DB + Redis (`server/scripts/reset-test-env.ts`). Never run against a valuable database. **Failure mode worth knowing (2026-10-17):** if `server/.env` has `NODE_ENV=production`, the reset script refuses (exit 1, `DANGER: Attempted to wipe database in non-local/production environment!`) and Playwright aborts before the first spec — every E2E run on such a machine is impossible, and the message looks like a setup bug. Run E2E with a test env (`NODE_ENV` not `production`), don't edit `.env` around the guard.
- **Selfhost `.env` makes suite impossible without override (measured 2026-11-05, 2 runs @37 minutes).** Three production values get in the way, and the symptoms are misleading:
  1. `ABUSE_REGISTRATION_GUARD=on` limit 20 registrations/hour/IP; the suite creates 20+ accounts, so the rest stop at the registration screen with `REGISTRATION_BURST_LIMIT` (not error E2E).
  2. `VITE_PIR_ENABLED=1` + `PIR_ENABLED=0` → client calls `/api/pir/params` which answers 404 (`PirError: params HTTP 404`) and search returns “No users found” — no silent fallback, by design. If the PIR is actually on, the new account will not enter the snapshot for up to 3 minutes.
  3. The selfhost DB schema can lag behind `prisma/schema.prisma`; `global.setup` only deletes rows, not `db push`. Real example: column `SessionKey.issuedByServer` does not yet exist → `POST /api/conversations` 500 (`P2022`).
  Run test and web API with override (env process wins over `.env`), after `cd server && PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=yes pnpm exec prisma db push`:
  `ABUSE_REGISTRATION_GUARD=off PIR_ENABLED=0 NODE_ENV=development pnpm --filter nyx-server dev`
  `VITE_PIR_ENABLED=0 VITE_OHTTP_ENABLED=0 npx playwright test --project=chromium`
Vite already running from previous run **memoize old env** (`reuseExistingServer`); stop :5173 first if changing `VITE_*`, or override has no effect and the results are misleading.
- **The E2E suite always uses the local API, not `VITE_API_URL` in `web/.env`.** If the file contains an absolute URL (e.g. `https://api.<domain>`), without forcing the entire suite writes to the **production API**: test account registrations, messages, and real uploads go there — while the spec thinks it's testing the local stack, and the new endpoint is always `404` there (the symptom is "no feature yet", not "wrong target"). `playwright.config.ts` therefore forces `VITE_API_URL=/api` to dev server web (env process win over file `.env` in Vite), so requests go through proxy dev server → local API (`NYX_E2E_API_PROXY_TARGET`, default `http://localhost:4000`). If you need an isolated stack, run the API on another port (eg. `PORT=4001 pnpm --filter nyx-server dev`) then set `NYX_E2E_API_PROXY_TARGET=http://localhost:4001`.
- Registration helpers walk the full onboarding modal chain (Proof of Trust → Recovery → Secure Phrase → Verify Sequence ×2 close → System Init). They live in `e2e/helpers/registration.ts` (WS-G(7)) — import `registerUser` (or `registerUserViaBiometric` for the Settings spec); do not copy them back into specs.
- **Quick Tour only mounts AFTER bootstrapping is complete** (`Chat.tsx` requires `!isBootstrapping && user.hasCompletedOnboarding === false`), and after registration `isBootstrapping` is still `true` until there is a page reload. This means `dismissOnboardingTour(page)` on `registerUser` didn't find anything for the spec that never reloaded — and conversely the spec that **reloaded** (`page.goto`, `page.reload`) saw the tour pop up then: its `fixed inset-0` overlay rejected the next click (`subtree intercepts pointer events`). So: call `dismissOnboardingTour(page)` AFTER every full navigation, not just once after registration. Clicking `×` marks onboarding as complete on the server, so the tour does not return after the next reload.
- **The host state burner lives ONLY in RAM** (`useBurnerStore.activeSessions`). `page.goto('/chat/<roomId>')` reloads page → DR host is missing → composer host is locked at "Waiting for guest to establish secure connection..." (attachment cannot be sent), and the conversation line may be unread again because persistence to IndexedDB is fire-and-forget. Open the room burner via **sidebar row (in-app navigation)**, wait for the guest message preview to appear (proof that `burner:receive` has initialized the DR host), then interact — see `e2e/regression.spec.ts` (`openBurnerChatOnHost`).
- **Guest page `/drop` should not bypass application session bootstrap**: guest is not a server account (`GET /api/users/me` → 401) and bootstrap fallback 401 **delete cookie `at`** belongs to newly published ephemeral session `POST /api/auth/burner`. As a result, the guest's identity changes and `burner:reply` (relay to member `burner:room:<roomId>`) never arrives — symptom: the guest only sees its own message. Guard is in `App.tsx` (bootstrap bypassed in `/drop`) and `BurnerChat.tsx` (rejoin each transport `connect`).
- **Destroy burner is asynchronous, and its barriers must be in persistent storage** not in the UI: `deleteConversation` deletes a row from the **synchronous** UI state then waits for SQLite delete, while `ChatWindow`'s click handler doesn't wait for that chain. Waiting for the sidebar row to disappear is NOT enough (proved flaky 2026-10-15: passed 2 of 4 run suites, with failure snapshot showing burner row `Unknown / No messages yet` returning after reload). The pattern used is `regression.spec`: `expect.poll` over `getAppRow('conversations', roomId)` + `readSqliteConversationRows(roomId)` must be `0/0` before reloading — failing the barrier means the delete was never written.
- Slow assertions use `expect.poll` / generous timeouts. Registration is **15–20 s on an idle box but 40–70 s measured while busy** (Argon2 in the worker competes with everything else on one core), so `helpers/registration.ts` waits **90 s** for the Proof-of-Trust modal and specs that register **must** raise the global timeout (`test.setTimeout(180000)`; `chat.spec` uses 480 s because it also mines PoW). The default 60 s timeout is eaten by registration alone: specs then die mid-flow and the failure message points at whatever line happened to be running — that is how `settings.spec` looked like a broken eject flow, and how the 60 s claim in this file went unnoticed.
- **Latency assertions must exclude the sender's local crypto.** `transport.spec` measures the *relay leg* (optimistic bubble visible → peer bubble readable, budget 8 s) and only logs the raw end-to-end number, because Argon2 + DR session setup on the sender measured 1.8–4.5 s on the same machine and made the total swing 7.4–17.2 s with identical code.
- **PoW waits must be as wide as the client's own PoW timeout, not wider.** `minePoW` is **Argon2id at 16 MB per attempt** (`crypto.worker.ts`) hunting a hex prefix of `floor(difficulty/2)` zeros; `chat.spec`'s verify flow reaches difficulty 6 (registration already burnt one challenge, the upgrade takes a second → `min(4 + count, 8)`), i.e. ~16³ ≈ 4096 Argon2id evaluations. A 60 s badge wait failed ~1 run in 5 with the modal still showing “Mining hash collision…” — a crypto-budget failure that reads like a broken locator. The wait is now the client's own 300 s (`crypto-worker-proxy.minePoW`) and the spec's global timeout sits **above** it (480 s), so a genuine mine failure surfaces as the badge assertion instead of a global timeout that hides the cause.
- **`e2e/spqr.spec.ts` (ratchet v2 / braid SPQR)** has one test: it proves the envelope stored **on the server** is v2 (`dr.v === 2`, there is `b`, no `kemPk`) while the peer actually reads the plaintext. It waits for capability negotiation and **skips with a written reason** when the negotiated capabilities do not include `spqr-ratchet`. There is no v1 rollback test or `VITE_SPQR_FORCE_V1`/`VITE_SPQR_FORCE_V2` override anymore — SPQR braid v2 is the only wire (`docs/04` §4.5).
  - Envelope reading MUST wait for the message to actually be stored on the server (`expect.poll` over the number of items) — messages appear in the UI optimistically, so reading the "latest message" without polling will retrieve the previous message.
- Close button `×` onboarding modal **don't** click via `locator(...).first().click()`: when switching steps, the old modal still animates out so Playwright waits for "stable" until timeout. Use `dismissModalCloseButton` from `helpers/registration.ts` (resolve + `force`).
- If registration is "successful" (201) but onboarding does not proceed, check whether `PasswordPromptModal` appears: the at-rest line should not call `getMasterSeed()` (which raises the prompt) — use `getMasterSeedIfUnlocked()` (see `CHANGELOG` 2026-10-13).

### 11.2a Full simulation stack (all services)

The above dev suite only fires API + Vite; WebTransport, OHTTP, PIR, and KT
have separate jobs/stacks. To test a **real** app with all services
live and there is a Docker Compose stack in `deploy/sim`:

```bash
bash scripts/sim/up.sh      # build + power on; app at http://localhost:8080
bash scripts/sim/smoke.sh   # each service + network isolation
bash scripts/sim/e2e.sh     # Full playwright (chrome project) against the stack
bash scripts/sim/down.sh    # stop it
```

Running: nginx (Vite dev + `/api` + `/socket.io` → WSS relay +
`/api/ohttp/relay{,a,b}`), API, separate process WSS relay (`WSS_GATEWAY=relay`),
WebTransport sidecar (UDP 33333, self-signed cert on-pin), **three OHTTP relays**
(one common path + one per share PIR), two XOR-PIR sidecars, KT v2 + log
auditor, Postgres, Redis, and coturn. The network is separated `edge`/`appnet`/`data`,
and `smoke.sh` proves `web` cannot reach Postgres/Redis. `up.sh`
complete the missing secret of the old `.sim/env` (without replacing its value
already in use) and wait for every service to be healthy, not just the `/health` API.
Details, ports, as well as intentional differences (`NODE_ENV`, R2/Turnstile not
active, push only in production build): `deploy/sim/README.md`. PIR also tested:
both shares use different OHTTP relays, override E2E uses cron dirty 5 seconds
so that new registrants enter a snapshot before the search, and the helper waits for the tick
it instead turns off the PIR client.

E2E uses `web/playwright.stack.config.ts` (without `webServer`, base URL
`http://localhost:8080`), then keep running the gate
`verify-required-tests.mjs --project chrome`. In CI this job is `e2e-stack`.

`e2e/privacyPassSync.spec.ts` also runs for real: E2E override turns on
`PP_SYNC_REQUIRED=1` (product default still accepts sync without proof, docs/45`
§45.5.1), then spec proves sync without proof 403 `PP_PROOF_REQUIRED`, token
the commit result is accepted, and the same token is rejected in the second sync.

`e2e/ohttp.spec.ts` **runs** in this stack (not skip like in the dev suite):
gateway presents slot P-256 + X-Wing, relay separate process signing tags
client with the same `OHTTP_INTERNAL_TOKEN` in both processes, and exporter
The metrics API is published in `127.0.0.1:19464` so the counter
`nyx_ohttp_client_tag_total{status="tagged"}` can be read. Because
`NYX_STACK_BASE_URL` is set, OHTTP being off on the stack makes the spec **fail**, right
skip. The three core assertions: search via OHTTP envelope
(`message/ohttp-req`) in `POST /api/ohttp/relay` — or `relay-a`/`relay-b` when
active PIR client in the stack —, no `GET /api/users/search` directly from
page, and the client selects the hybrid suite (Accept X-Wing + hybrid pin, no pin
P-256). OHTTP requests are sent from the Web Worker, so the spec is listening
`page.context().on('request')`, not `page.on('request')`.

### 11.2b Mandatory test manifest (docs/41 §6.5)

Playwright's exit code does not differentiate "4 valid skips" from "suites not testing
whatever": skipped tests still produce green rows (with reporter dot
even without a name). Therefore the test must be registered at
`web/e2e/required-tests.json` and checked from **report JSON**, not output
text.

```bash
cd web
pnpm exec playwright test --project=chromium   # wrote playwright-report/results.json
node e2e/verify-required-tests.mjs --project chromium
node e2e/verify-required-tests.mjs --self-test  # prove that this gate can fail

# PR core suite (16 files/19 tests) — single source listing at e2e/core-specs.json
pnpm run test:e2e:core
node e2e/verify-required-tests.mjs --project chromium --core
```

Three checks per project:

- `minTotal` — number of collected tests does not shrink (missing spec, `testIgnore`
  new, or config that narrows the suite).
- `mustPass` — mandatory tests **exist** and actually run; skip this test
  always a violation, even if the reason is reasonable.
- `allowedSkipReasons` — every skip must have a written reason **and** the reason
  matches the list. Skip without reason or with a new reason = violation,
  so adding a skip must go through a PR that changes the manifest: visible during review,
  not lost in the log.

Job `e2e` checks project `chromium` (spec WebTransport/coturn/R2 can be skipped
with written reasons). Job `e2e-stack` checks the **full suite** of the project
`chrome` and requiring transport + chat actually works — that's where the skip is
silence once made the suite appear green (`docs/11` §11.5: probe `WebTransport`
in `about:blank`). Job `e2e-chrome` runs a subset that requires full Chrome
(`e2e/wt-specs.json`: transport, chat, call, regression, spqr, pqV2) and
check it with the same gate in core mode (`--core --core-specs e2e/wt-specs.json`), so specs missing from run still fail even if suite
the complete set no longer belongs to that job.

Both projects require the core account flow to always run: auth (login,
registration, login failed), profile, security (active session), settings (emergency
eject), recovery v2 (recovery phrase + ML-DSA signature), and deviceLinking
(QR link). Those specs don't require WebTransport/coturn/R2, so skip it
either means the environment is damaged — not a valid reason.

`--self-test` ran 18 synthetic scenarios (8 gate: pass; reasoned skip;
the test must be skipped; skip without reason; reason not yet permitted; missing tests; amount
shrinking — plus 4 quarantine: legal entry; expired; no test; still testing
executed; 6 snapshots: matched, lost test, new test, `minTotal` out of sync,
and two core mode cases) and follow the path in CI. Without it, there is no green gate
distinguish a gate that works from a gate that doesn't check anything.

Adding a new spec doesn't require manifest changes (`minTotal` just maintains
suite does not shrink); enter `mustPass` if the spec is never allowed
skip the project.

## 11.3 CI matrix

| Job | Browser | Transport |
|---|---|---|
| `e2e-shards` | Playwright chromium (headless shell), matrix 2 shards | **core suite** per shard (`playwright.core.config.ts`, `--shard=n/2`), own DB per shard (`NYX_E2E_DATABASE_URL`); report blob uploaded |
| `e2e-extras` | Playwright chromium + Firefox + WebKit | steps that require other stacks: SQLite OPFS (two tabs), app under COOP/COEP, PQ v2, OHTTP, smoke Firefox/WebKit on **production build** (`playwright.browsers.config.ts`, executed before the drill step because its global setup resets the DB), and **drill alert against real exporter** (`scripts/drill-alerts.sh`, metrics from the newly powered API) |
| `e2e` | — (combiner) | this job name mandatory context: merge blob shards (`playwright merge-reports`), run `e2e/verify-required-tests.mjs --project chromium --core` on merge report, and upload flake summary (`scripts/e2e-flake-summary.mjs`) |
| `e2e-stack` | Google Chrome via apt | **full suite owner `chrome`** (34 tests): Docker Compose turns on nginx + Vite dev, API, WebTransport sidecar, OHTTP, two PIRs, KT v2 + auditor, Postgres/Redis, coturn and the `core-b` group (Postgres standby, PgBouncer, `server-b`); `scripts/sim/e2e.sh` runs `--project=chrome` then gates `--project chrome` |
| `unit` | — | `pnpm run test` then `test:coverage` on web (v8) and server (Node native); per-glob floor in §11.1d. On PR: `scripts/check-changed-lines.mjs` reports new untested line (non-blocking) |
| `e2e-chrome` | Google Chrome via apt (`channel: 'chrome'`) | WebTransport subset (`e2e/wt-specs.json`, 6 files): `cargo test` (pure protocol + 20k fuzz) → **sidecar built + running**, cert hash parsed from its banner → transport/chat/regression/spqr/pqV2 run fully; **coturn installed + run** (`TURN_URLS`/`TURN_STATIC_AUTH_SECRET` in env job) → `call.spec` run fully; gate subset `--core --core-specs e2e/wt-specs.json` |
| `alerts` | — | `promtool check config`/`check rules`/`test rules` over 56 rules (`SKIP_LIVE=1`) |
| `proofs` (**scheduled**, `.github/workflows/proofs.yml`) | — | Monday 03:00 UTC + `workflow_dispatch`: ProVerif 2.05 on `vendor/signal/spqr/proofs/proverif`, hax 0.5.0 extracted ProVerif, and F* v2026.03.24 type-checking (x86_64 + arm64 GF16); pinned action/tool versions, failures fail the run |
| `drills` (**scheduled**, `.github/workflows/drills.yml`) | — | Monday 04:00 UTC + `workflow_dispatch`: all three drills in one place — promtool (`SKIP_LIVE=1`), KT v2 11-step restore, and **client restore** (`.nyxbak` on top of a real Postgres dump: seed → `pg_dump` → temporary `initdb` cluster → `pg_restore` → production SQLite store via driver `node:sqlite`). Reason scheduled: recoverability depends on scripts/keys/configuration changing without the PR calling it, and `client-restore` never runs per-PR |
| `nightly` (**scheduled**, `.github/workflows/nightly.yml`) | Firefox + WebKit (smoke production build), Chromium (a11y) | 02:00 UTC daily: 1 hour web fuzz (`fuzz:parsers:hour`), 1 hour sidecar framing fuzz (`NYX_FUZZ_SECONDS=3600`), k6 100 VU in ephemeral stack (Postgres+Redis service; **writes messages**), smoke `auth`+`settings` in Firefox/WebKit via `playwright.browsers.config.ts` (`vite build` + `vite preview`; avoid bugs COEP Worker ESM dev WebKit), `a11y.spec.ts`, and contract test HTTP (`httpContract.test.ts`) |
| `dr-oracle` | — | oracle Go: `build`/`vet`/`test` + vector drift gate (`go run . -check`) + `x3dhOracleVectors.test.ts` + `x3dhOracleInterop.test.ts` |

Long fuzz (≥1 hour) and k6 **no** per-PR runs; both are executed
**nightly** (`.github/workflows/nightly.yml`, 02:00 UTC) and can still be done manually
before major releases (`NOTICE`0 remainder of WS-G). Drill runs scheduled for Monday
04:00 UTC (`.github/workflows/drills.yml`). Finally run manually
(2026-10-14): sidecar fuzz 160.9 million iterations/300 s (0 finds) and k6 full load
(`scripts/load/run-relay-load.sh`, 500 VU — send p95 74,4 ms / fetch p95 68,8 ms,
0% error). Drill alert + oracle vector **already** running per-PR (table above).

**Branch protection — 15 required check (2026-11-26; previous 14 since 2026-11-05).** `main`
now requests the following status check before the PR can merge: 13 jobs `ci.yml` (`Build
(shared + web + server + marketing)`, `WASM reproducible (rebuild from vendor + compare
hash)`, `Unit Tests`, `PIR sidecar (Rust)`, `Transport sidecar (Rust — fmt + clippy +
test)`, `Lint (oxlint — rule error blocking)`, `Alerts (drill promtool)`, `DR oracle
(vektor + interop)`, `KT v2 recovery drill`, `Dependency Audit`, `E2E (Playwright,
Chromium)`, `E2E (Chrome penuh — WebTransport/QUIC aktif)`, `E2E stack (all services —
Docker Compose)`) plus both CodeQL jobs (`Analyze (actions)`,
`Analyze (javascript-typescript)`). The name must be **exactly** the
check-run name (not the job id in YAML) — replace the job name means protection stopped
matching, so double check with `gh api repos/h4nzs/nyx-chat/commits/main/check-runs --jq '.check_runs[].name'` every time the job name is changed. Policies that are **not** turned on:
mandatory-PR, mandatory review, and `enforce_admins` — admin bypass is still possible, so
protect this suppresses regular merges, not abuse of admin access (`docs/41`).

**Test internal crate `spqr` (gate `docs/33` point 1) — manual, not per-PR:**
need nightly toolchain + big dev-dependencies (proptest, criterion, libcrux).
Run on a copy of the vendored source (pin `3a69df8f0117`, v1.7.0) — no need
checkout outside the repo:

```bash
cd vendor/signal/spqr
cargo +nightly test --release --lib   # 73 passed; exit 0 (~18 s when target/warm)
```

`cargo test` in toolchain **stable** can't: test crate uses `std::assert_matches`
which is still unstable (`error[E0658]`).

## 11.4 What is NOT covered (known gaps)

- WebRTC calls have a browser-level relay test (`e2e/call.spec.ts`, coturn, chrome project) but **no full in-app call flow** (UI `call:*` signaling → `webrtc.ts` → relay): the spec drives `RTCPeerConnection` directly with the server-issued credentials. Two-browser call setup still has no E2E.
- DR/sender-key vectors are **partial** (`docs/45` §45.7 WS-G(6)): primitive below
  ratchet (X25519, Ed25519→X25519, X-Wing, BLAKE2b keyed, XChaCha20-Poly1305,
X3DH secret sequence/length) compared both ways with the **Go oracle without
  libsodium** (`tools/dr-oracle`, job CI `dr-oracle`), but **not** against
  libsignal: sender-key chain, skipped key, and `SessionRecord` don't have any
  external oracle — internally tested only (`spqrRatchet.test.ts`, SPQR crate).
- No fuzz targets for the KT proof verifier. WS-A **already exists** (verifier + author +
  read path `server/kt-query`), so the block is no longer "not yet implemented"
but rather the input form: `verify_search`/`verify_monitor` accepts protobuf
from the network and the input hash (proof byte) cannot be made meaningful with
  random mutation — which requires a directed mutated real evidence vector
  (`vrf_proof`/`opening`/`tree_size` changed). Some are already available as tests
  rejection in `keyTransparency.test.ts`; proportional fuzzing is still TODO.
- Key Transparency: log author **verified** (13 tests in
  `server/tests/keyTransparency.test.ts` + **12 tests** in
  `server/tests/ktIdentityLog.test.ts` for rotation path, plus one write
  real to service log v2 (`KT_V2_SERVER_URL` → `nyx-kt-query-v2`; log v1
  retired, `docs/38`). There is **no** behavioral test yet
  end-to-end: rotation route handler (`/keys/prekey-bundle`, `/login`) no
  run with Prisma/Redis — what is tested is the writer module
  + guard source that all three paths call him (`docs/32` §32.7 point 2), and
  client side (sealed identifier storage + attachment in body bundle)
  via `web/src/lib/__tests__/ktIdentifierStorage.test.ts`.
- No test for the biometric (WebAuthn) login path (needs a real authenticator).
- Payment webhooks are only unit-tested indirectly (HMAC compare helper).
- Crypto worker internals are exercised through E2E flows, not unit tests (worker is monolithic by design).
- **Gap employment status is tracked in `docs/41` §41.4–41.5**, not here:
group lifecycle E2E, PIR/KT live E2E, backup/restore E2E,
WebKit/Firefox, contract test HTTP, nightly fuzz/k6, karantina flake, a11y.
This section answers *why* a path has not been tested; `docs/41` answered
*has it been done or not*. Don't duplicate statuses in both places.

## 11.5 Writing new E2E specs

1. Import the shared helpers from `./helpers/registration` instead of copying the
   onboarding chain (`registerUser`, `registerUserViaBiometric`).
2. Add the `WebTransport` guard at test start if the flow needs realtime — and
   ALWAYS use `navigateToAppOrigin: true`:

```ts
import { supportsWebTransport } from './helpers/registration';

test.skip(
  !(await supportsWebTransport(page, { navigateToAppOrigin: true })),
  'WebTransport is not available in this environment'
);
```

In `about:blank` (Playwright's home page) `window.isSecureContext` can
   `false`, so `WebTransport` looks unsupported even though Chrome is full
   supports it → spec skip SILENT, including on the exact CI `e2e-chrome`
   built to run it. Probe without navigation is only for callers
   already in the origin app.

3. For the "search peer → open chat → send → peer receives" flow, use
   `openDirectChatWith`, `sendChatMessage`, and `expectPeerReceivesMessage`
   instead of copying the locator blocks.

4. Keep selectors role/text-based (repo convention) and avoid `waitForTimeout` except where unavoidable.

## 11.6 Real-flow performance benchmark (production bundle)

`bash scripts/sim/perf.sh` starts the full simulation stack with
`SIM_WEB_MODE=prod` (vite build + static nginx, PIR/OPRF/OHTTP on) and runs
`web/e2e/perf.spec.ts` through `playwright.perf.config.ts`. It is **report-only**:
no latency threshold fails the run. It runs in Nightly as the separate
`perf-flows` job, not in the PR gate or the ~72-minute `e2e-stack` job.

The spec covers cold public shell, registration with PoW, login with Argon2 KDF
split from the `/api/auth/login` network leg, old-session unlock → list → first
message, opening a conversation (local vault decrypt batch), send optimistic /
relay accepted / peer render, realtime mailbox wake, local message search, and
PIR+OPRF+OHTTP user search. Timings come from `performance.mark()` /
`performance.measure()` in `web/src/lib/perfMarks.ts` (`nyx:` prefix), read by
Playwright with `performance.getEntriesByType()`. They stay in the browser and
nothing is sent to the server or analytics. Each run writes
`web/perf-report/results.json` with raw samples and p50/p95; the Nightly job
prints the table and uploads the JSON as an artifact. `NYX_PERF_REPORT`
overrides the output path and `NYX_PERF_DECRYPT_BATCH_MESSAGES` overrides the
decrypt batch size (default 5). Backup/restore is intentionally not part of the
first pass; use the existing backup benchmark and E2E spec until the core flow
numbers are stable.
