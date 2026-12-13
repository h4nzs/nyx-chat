# AGENTS.md

NYX: zero-knowledge post-quantum messenger. pnpm monorepo: `web` (React 19 + Vite 8), `server` (Express 5 + Prisma 7 + Redis bridge), `marketing` (Astro), `packages/shared` (`@nyx/shared`), `server/transport-sidecar` (Rust WebTransport).

## Language: English everywhere in this repository

- **Every word written into this repository is English** — documentation, code comments (including inline `#`, `//`, `--`, `;;` comments and comments inside code fences in docs), commit messages, PR text, YAML/HCL/SQL/nginx/systemd config comments, script comments, test names and failure messages, log and error strings, JSDoc, and TODOs. This holds regardless of the language the user writes in chat.
- Chat replies follow the user's language; repository content never does. Translate as you write — never leave Indonesian (or any other language) prose behind.
- Do not translate code identifiers, API names, wire-format fields, event names, environment variables, or existing UI strings. UI copy lives in the locale files (`web/public/locales/{en,es,id,pt-BR}`).
- **Fix on sight, opportunistically.** When a task touches a file whose comments or docs are not English, translate that text in the same change. Do not leave it for later, and never add a `TODO: translate` marker.
- **No repo-wide translation passes.** Source comments, configs and scripts outside `docs/` are still partly Indonesian; translate the files a task already needs, and do not churn untouched files just to translate them.
- History: docs were migrated to English on 2026-12-07; any non-English text found afterwards is a bug, fixed in the change that touches it.

## Commands that matter

- **`@nyx/shared` is consumed from `dist/`** — after editing `packages/shared/src`, run `pnpm --filter @nyx/shared run build` BEFORE typechecking web/server or the changes are invisible.
- Build: `pnpm -r run build` (root) — runs web `tsc -b && vite build`, server `tsc`, marketing `astro build`.
- Unit tests: `pnpm -r --if-present run test`. Server = `node:test` via `tsx` (files listed explicitly in server `package.json`; jest config is dead, do not use). Web = vitest.
- Coverage (floors, not targets): `pnpm --filter nyx-web run test:coverage` (v8; per-glob floors in `web/vite.config.ts`) and `pnpm --filter nyx-server run test:coverage` (Node native; floors in `server/scripts/test-coverage.mjs`). Changed lines are reported on PRs by `node scripts/check-changed-lines.mjs --lcov web/coverage/lcov.info --base origin/main` — web only, because Node's native reporter emits no lcov; the step is still `continue-on-error` until the global numbers are stable for 10 runs. Numbers and their provenance: `docs/11` §11.1d, `docs/41` §6.1–6.3.
- Typecheck: `npx tsc --noEmit` per package. After `pnpm install` or dep updates, run `npx prisma generate` in `server/` first or server tsc fails with missing `PrismaClient` export.
- **Lint = oxlint — the only linter** (`pnpm run lint` → per package `oxlint src`; web also lints `e2e` and `scripts`, server also lints `tests` and `scripts`; config `.oxlintrc.json` at the root). ESLint is **fully removed** (2026-10-15): the three `eslint.config.js` files, the 20 eslint/* devDependencies, and every old `eslint-disable` directive are gone — do not bring them back (`typescript-eslint` rejects TS 7.0). `error`-level rules are bug/security class and MUST stay at 0 (blocking `lint` CI job); the `correctness` category has been `error` since 2026-10-14 (clean, 0 errors). Since 2026-12-11 `no-unused-vars` is `error` too and its count is **0** across every package, tests and e2e included (the test/e2e override that switched it off was deleted) — `pnpm run lint` must end with 0 warnings and 0 errors, so never lower a rule level to get a run green. Use `npx oxlint <path>` for a quick single-file check.
- **`STATUS.md` = the only status table** (version, `SERVER_CAPABILITIES`, privacy routes, privacy switches). It holds only facts that can be derived from the code and is checked by `pnpm run check:status` (CI job `lint`). If you change a capability/route/switch, update `STATUS.md` in the same commit; narrative documents point to it and do not copy status. The version in `STATUS.md` is updated automatically by `scripts/update-md.mjs` on a bump.
- **Suppression directives use oxlint syntax**: `// oxlint-disable-next-line <rule>`, and it **must sit on the exact line above the code** — a directive facing a comment suppresses nothing (this happened in `server/src/utils/logger.ts`: two adjacent directives, and the one that actually worked was the `eslint-` one). Find dead directives with `npx oxlint src --report-unused-disable-directives`.
- Fuzz parsers (WS-G(5)): web `pnpm --filter nyx-web run fuzz:parsers` (`fuzz:parsers:hour` for the 1-hour gate); sidecar `cd server/transport-sidecar && cargo test` then `NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing`. Deterministic (xorshift, no `Math.random`) — a finding is reproduced from the printed seed. Docs: `docs/11` §11.1c.
- Alert drill (WS-G(2)): `scripts/drill-alerts.sh` — `promtool check config`/`check rules`/`test rules` (every rule needs a firing AND a non-firing case), plus a metric contract (any `nyx_*` named in a rule must be declared in one of the four committed sources: `server/src/utils/metrics.ts`, `server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go`, `server/kt-query/cmd/nyx-kt-query-v2/metrics.go`, `server/transport-sidecar/src/metrics.rs`) and coverage (a new rule without a drill case fails). `promtool` is fetched (pinned 3.15.0) into the `.cache/` if absent; pass `PROMTOOL=<path>` for offline, `SKIP_LIVE=1` to skip the live `/metrics` scrape layer. Runs per-PR (CI job `alerts` + the scrape layer in `e2e`).
- Relay load test (WS-G(3)): `scripts/load/run-relay-load.sh` (`BASE_URL=…`, `NYX_MAX_VUS=…`). It checks the API is up, provisions an idempotent test account/conversation (`server/scripts/load-test-user.ts`), runs a 5-VU SMOKE first (auth/CSRF failures otherwise look like light load), then the full k6 profile. **Writes messages** — never point it at prod. Last measured 500 VU: send p95 74 ms, fetch p95 69 ms, 0% errors.
- Cross-implementation DR oracle (WS-G(6)): `cd tools/dr-oracle && go run . -check` gates the committed vectors against regeneration (`-write` rewrites them, `-gen` prints). `go build/vet/test` + `-check` plus `web/src/lib/__tests__/x3dhOracleVectors.test.ts` and `x3dhOracleInterop.test.ts` run in CI job `dr-oracle`. The oracle uses **no libsodium** (Go: `x/crypto/curve25519`, `cloudflare/circl` X-Wing, `x/crypto/blake2b`) so a shared mistake in NYX's own copy cannot pass; scope is X3DH/KEM/kdfChain/AEAD, **not** libsignal's sender-key chain.
- Dump-replay drill (docs/44 §44.19 K): `bash scripts/dump-replay-drill.sh` — needs a local Postgres, a running API with Redis, and `pg_dump`. It seeds a 1:1 and a group conversation, writes messages through the token-authenticated API, dumps the database, and fails on any raw identifier or on a tag value that appears under two conversations. Never point it at production.
- Client restore drill (docs/39 §39.4b): `bash scripts/client-restore-drill.sh` — `pg_dump` of the source DB → throwaway `initdb` cluster (:15433) → `pg_restore` → client rows from the restored dump → real `.nyxbak` export/restore through the production SQLite stores (`initializeStorageSchema` + `createSqliteKvStore`/`createSqliteMessageStore`, driven by a `node:sqlite` `SqlDriver` in `web/scripts/lib/nodeSqliteDriver.ts` instead of the OPFS worker) with wrong-phrase and 1-byte-tamper controls. Covers all **23** tables in `BACKUP_TABLE_ORDER` (a coverage guard fails the drill when a new backup table appears without rows), ~20 s, never touches the live DB, deletes the cluster on exit. Read `DATABASE_URL` in a **subshell**: `server/.env` sets `PORT=4000` and would otherwise hijack the drill's port.
- Production PWA: `pnpm --filter nyx-web run test:e2e:pwa` (build + `vite preview`; the SW is only registered in a `PROD` build, so do not run `pwa.spec.ts` in dev). The spec proves the SW controls the page and that the login shell stays available offline. The nightly `pwa` job also runs `pnpm --filter nyx-web run check:bundle-budget` after the build (26 Nov baseline: 6.22 MB total, largest file 1.28 MB).
- E2E: PRs run the **core suite** (`pnpm --filter nyx-web run test:e2e:core`, list in `web/e2e/core-specs.json`) as two shards with separate DBs; the full suite is `pnpm --filter nyx-web run test:e2e:full` (or `pnpm exec playwright test --project=chromium`). Prereqs: Postgres + Redis running, server dev (`pnpm --filter nyx-server dev`), vite dev (`pnpm --filter nyx-web dev`). `workers: 1` (serial — suite is flaky in parallel). `e2e/global.setup.ts` wipes the local DB via `server/scripts/reset-test-env.ts`.
- Playwright config webServer uses pnpm filter names `nyx-server` / `nyx-web` (NOT `server`/`web`).
- **Full simulation stack (every service, staging-like)**: `bash scripts/sim/up.sh` → <http://localhost:8080>. Docker Compose starts Postgres, Redis, the API, the WebTransport sidecar (UDP 33333), a separate OHTTP relay, two PIR sidecars, KT v2 + auditor, nginx, and coturn, on separate `edge`/`appnet`/`data` networks. Every service is labelled `nyx.host=core|edge|kt|pir-a|pir-b-ops` (5-host tier, `docs/43` §43.6.4); the auditor only receives its own keys (not `ktdata`) and PIR A/B use separate shard volumes. `bash scripts/sim/smoke.sh` checks each service + label + isolation; `SIM_SPLIT_ORIGIN=1 bash scripts/sim/up.sh` runs the `app.localhost:8080` / `api.localhost:8081` profile. `bash scripts/sim/e2e.sh` runs Playwright (`web/playwright.stack.config.ts`, project `chrome`) against the same-origin stack. Secrets/keys/cert hashes live in `.sim/` (gitignored). Details and the deliberate differences: `deploy/sim/README.md`.
- **Required-tests gate**: `web/e2e/required-tests.json` (`minTotal`, `mustPass`, `allowedSkipReasons` per project) is enforced from the Playwright JSON report by `web/e2e/verify-required-tests.mjs`; `--self-test` runs 18 synthetic cases (8 gate + 4 quarantine + 6 snapshot) and proves the gate can fail. The exact `file::title` set is pinned by `web/e2e/required-tests.snapshot.json` (33/33 per project), and `minTotal` must equal its entry count; after adding, removing, renaming or retitling a test, regenerate it from `web/` with `pnpm --filter nyx-web run test:e2e:snapshot` (`playwright test --list`, no DB/sidecar) in the same PR. A spec that must never skip goes into `mustPass` in the same PR that adds it — skip-with-reason is only legal when the label matches `allowedSkipReasons`. The core suite is gated the same way (`node e2e/verify-required-tests.mjs --project chromium --core`); per-run flake summary: `pnpm --filter nyx-web run test:e2e:flake-summary`.

## WebTransport / transport.spec

- Rust sidecar: `cargo build --release` in `server/transport-sidecar`, run with `JWT_SECRET`, `REDIS_URL`, `TRANSPORT_PORT=33333`, and `NYX_AT_REST_PEPPER` (same value as the API; dev falls back to `dev-pepper:<JWT_SECRET>`). The pepper is required so the sidecar can read the `tokens_revoked_after` recovery watermark. It prints a cert hash at startup → paste into `web/.env` as `VITE_TRANSPORT_CERT_HASH` (dev pinning).
- The sidecar is now **lib + bin**: pure protocol (opcode constants, frame classification, HELLO parse/negotiate/reply) lives in `src/protocol.rs`, the deterministic fuzz campaign in `src/fuzz.rs`, the runner in `src/bin/fuzz-framing.rs`; `src/main.rs` only does I/O and imports from `transport_sidecar::protocol`. Add new framing/HELLO logic THERE (with `cargo test`), not inline in the four connection loops — that duplication is what the fuzz targets were built to prevent.
- `transport.spec.ts` / `chat.spec.ts` auto-skip when `WebTransport` is undefined (headless Chromium on this machine lacks it). Use Chrome full build (`--project=chrome`) in CI (`e2e-chrome` job builds + runs the sidecar and parses the cert hash; since 2026-11-29 it runs only the specs in `web/e2e/wt-specs.json` and gates that subset with `--core --core-specs`, while `e2e-stack` owns the full chrome suite). **Run them for real before trusting them** — while they were skip-only, `transport.spec` carried two bugs (a tombstone assertion that could never match, and `getByText` also matching the sidebar preview so the action hung); scope chat assertions to `main`.
- `web/e2e/call.spec.ts` (WS-E gate) proves a real relay: `/api/keys/turn` coturn credentials → two `iceTransportPolicy: 'relay'` peers connected → selected pair `relay`↔`relay`. It needs coturn running with the server's `TURN_URLS`/`TURN_STATIC_AUTH_SECRET` (local recipe in `docs/11` §11.2; CI `e2e-chrome` installs and starts it); otherwise it skips with a written reason. It drives SDP without trickle ICE — wait for `iceGatheringState === 'complete'` before `setRemoteDescription`, or ICE stalls in `new` and looks like a coturn failure.

## Vendored Signal sources

- Signal code that NYX compiles is **vendored in this repo**: `vendor/signal/spqr` (crate `spqr`) and `server/kt-query/vendor/github.com/signalapp/keytransparency` (`go mod vendor`). No external checkout is needed to build a fresh clone, and CI does not fetch Signal repos.
- Regenerate with `scripts/vendor-signal.sh` (checks the commit pins in `NOTICE` / `docs/30` §30.2) plus `go mod vendor` in `server/kt-query`; `bash scripts/check-vendor.sh` guards freshness, pin agreement with `NOTICE`, absence of `replace`, and git-tracking.
- Vendored code is copied **unmodified** — never patch it; behavior changes must come from moving the pin. The Rust wrapper defaults to the vendored path (`SPQR_CRATE_PATH` overrides). **Deliberate exception:** `packages/keytrans-v2` is a *modified fork* of Signal's `libsignal-keytrans` (derived from `e8cc2ddd…`; `NOTICE` §2, `docs/38` #15), not vendor code — keep the upstream copyright headers in its files, record behavioral changes in `NOTICE` §2, and never describe it as "own" or "reference only".

## Key Transparency service side

- The KT database (LevelDB) is owned by **exactly one process**: `server/kt-query` (Go). goleveldb's read-only open still takes an OS `LOCK_SH` while the writer holds `LOCK_EX`, so a second process cannot read the same DB (`server/kt-query/store_test.go` guards this). Upstream's `kt-server` binary is therefore no longer deployed; the v2 binary `nyx-kt-query-v2` serves reads (`/search`, `/distinguished`, `/monitor`, `/config`), the write gRPC service (`KT_V2_SERVER_URL`), and the `distinguished` key; the v1 binaries (`nyx-kt-query`, `nyx-kt-auditor`, `nyx-kt-check`) were deleted on 2026-10-28 (`docs/38`).
- Build/test it with `server/kt-query/build.sh [test]`. It depends on the **private** upstream repo, which cannot be fetched from the network, so the module is **vendored** in `server/kt-query/vendor/` and `go.mod` has **no** `replace` — builds are offline (`-mod=vendor`). `NYX_KT_UPSTREAM=<path>` temporarily switches to a local checkout for pin-chasing.
- The NYX API never parses KT proofs: `/api/keys/kt/*` forwards raw protobuf as base64url and the WASM verifier (`packages/keytrans-wasm-v2`) checks it in the client. Don't add a JS protobuf parser.
- No verdict is trusted without a check: `server/kt-query/build.sh test` (**58 Go tests**: ML-DSA log read/write paths, third-party auditor v2, verified snapshots, v2 bootstrap) plus the web KT suite (**86 tests** across nine KT files: `ktBundleProofV2`, `keyTransparencyV2`, `ktConfigPin`, `ktMonitoring`, `ktGossip`, `ktSubject`, `ktAvailability`, `ktIdentifierStorage`, `peerIdentityTrust` — WASM/fixtures through the live adapter, sealed state, fail-closed monitor, split-view verdicts, SQLite adapters).
- Client KT state lives in the SQLite `KvStore` under the `ktMonitoring:`/`ktGossip:` key prefixes (the Dexie-era `ktConfig`/`groupCredentials` tables are gone) and is sealed `ENC1:` via `web/src/lib/ktMonitoring.ts` and `web/src/lib/ktGossip.ts`. `runKtMonitorOnce` is **fail-closed**: state is written only after `verifyMonitor` succeeds. The monitor loop (`startKtMonitorLoop`, wired in `App.tsx`) is live; gossip shares the local `(treeSize, root)` anchor inside the sealed message payload (`ktG`, root from `GET /api/keys/kt/head`) and reports `split-view` when two clients see different roots for the same tree size. KT (ML-DSA-65 — the only log since 2026-10-28, `docs/38`) is written when `KT_V2_SERVER_URL` is set; the retired `KT_SERVER_URL` is ignored with one boot warning; reads come from `KT_QUERY_URL`, and since `docs/38` the **client accepts only ABI 2**: a config without `abiVersion: 2`/`valueFormat: nyx-kt-value-v2` yields `unavailable` (or `unverifiable` when an ABI-2 pin already exists), never a silent fallback to the v1 verifier. A failed log check is no longer silent: `checkLog` returns verdict `unavailable`, it is stored per peer (`ktLastVerdict`), and `ChatWindow` shows an informational banner (never a send gate) — audit F-09. Still open: upstream `cmd/kt-client` interop, two auditor implementations side-by-side, and auditor on the same host as the log (`docs/34` §34.6). The read cutover is done in code; rollback to v1 now needs a redeploy, not an env flip.
- **KT v2 recovery drill** (`docs/39` §39.5): `bash scripts/kt-v2-restore-drill.sh` — 11 steps (write through the production writer → verified snapshot → disaster → restore from the archive alone → `transparency.VerifySearch` → grow without breaking the anchor), ports 18087–18089/19468, random keys per run, binaries into `$WORK/bin` (set `NYX_KT_V2_*_BINARY` so `build.sh` never overwrites a live service binary). Its verifier is `nyx-kt-v2-check` (`config`/`head`/`verify-search`/`tree-size`/`audit` + anchor file), replacing v1's `nyx-kt-check`. Two findings changed the procedure: an archive created before the auditor signs the head does not contain the auditor head (recovery = DB → service → **auditor** → client verification), and `-check` exiting 0 is **not** proof of integrity (LevelDB can recover partially) — use `-check -expect-size <n> -expect-root <hex>`, which compares against `latest.json`; that manifest also records `auditorTreeSize`/`auditorName`, so an archive that "needs the auditor first" is visible before the disaster (and `restore.sh` already runs the auditor once the log is ready). CI job `kt-recovery-v2`; the `--bundle` mode needs an operator `age-identity` and has never been run.
- Skipped KT writes (`result="invalid"`): alerts `NyxKeyTransparencyInvalidWrites` (ratio) + `NyxKeyTransparencyInvalidSpike` (burst), runbook `docs/10` §10.23, aggregate report `bash scripts/kt-invalid-report.sh`. Do not treat `invalid` as `error`; the causes differ (devices without `signingKeyV2` vs malformed input).
- KT snapshots: `nyx-kt-query-v2` writes verified daily archives (`-snapshot-dir` / `NYX_KT_V2_SNAPSHOT_DIR`, copy while writers are paused, reopen + compare tree head/root with the live tree) and `server/src/jobs/ktSnapshot.ts` uploads the newest one to R2 daily with 30-day retention (`KT_SNAPSHOT_DIR`; credentials stay in the server process). See `docs/10` §10.13.
- Local dev gotcha: if the browser has `WebTransport` but the Rust sidecar is NOT running, the burner/transport specs do **not** auto-skip — they fail at `ESTABLISHING_UPLINK`. Start the sidecar or use `--project=chrome`.
- Sidecar ignores opcode `0x00` on uni-streams/datagrams (CHAFF); auth also uses `0x00` but over the bidi control stream. Rust hardcodes opcode numbers — sync with `packages/shared/src/transport.ts`.
- WT reconnect safety: `CONNECTED`/`DISCONNECTED`/`ERROR` carry an optional `generation`; `transportClient` ignores stale generations and intentional closes, and `transport.worker` uses a local `wt` handle after awaits. Do not send a worker event without the current generation — that is what made a sidecar kick look like a network failure and trigger WSS fallback.
- **WSS fallback gateway can run as its own process**: `server/src/realtime/relay.ts` (`pnpm --filter nyx-server run relay:wss`, pm2 `nyx-relay`, `RELAY_PORT` default 4001 loopback). It must call the SAME `attachWssGateway()` — never copy the inbound event list or downstream mapping; parity is locked by `server/tests/relayGateway.test.ts` + `gatewayParity.test.ts` (the WSS gap list is now empty, including `message:deleted`). The relay must NOT call `initializeRedisBridge()` (only the API process may subscribe `nyx:upstream:*`) and uses `connectRelayPublishClient()`. `WSS_GATEWAY=relay` detaches the gateway from `index.ts` (default `api` keeps single-process self-host/dev/E2E working); cutover order = start relay → nginx `/socket.io` → 4001 → set the flag (docs/10 §10.10.0). Client override: `VITE_WSS_URL`.
- Capability negotiation runs on **both** relays and must stay identical: sidecar bidi HELLO (WT) and the socket.io gateway replying to `handshake.auth.capabilities` (WSS, `server/src/utils/transportCapability.ts`). `SERVER_CAPABILITIES` in `packages/shared` is the single source — removing a capability there disables the feature (e.g. SPQR ratchet v2) on both transports.

## E2EE / crypto invariants (what is preserved, not "do not change")

What is preserved are **properties**, not byte shapes. Version policy lives in
`docs/38`; the single-version plan and its removal phases live in `docs/43`. If an
old format can be deleted without violating the properties below, delete it — do
not add a second reader/writer path.

- **The server never holds plaintext or identity.** Messages, group metadata,
  names, and tokens must not appear in the DB, logs, or metrics in readable form.
  Metrics are event-only; labels must not be identity-shaped.
- **At-rest values are always sealed** with the device key (`ENC1:` for keychainDb,
  `ENC2:<keyId>:<payload>` for server columns), and group/skipped/story keys are
  encrypted with the masterSeed and migrated on unlock through
  `saveDeviceAutoUnlockKey`. There is exactly one server format:
  `ENC2:<keyId>:<payload>` with AAD `NYX_AT_REST_ENV_V2:<keyId>`; `p1` is derived
  from the pepper, the key ring is optional, and there is no bare base64url reader
  (docs/43 §43.3.3).
- **Uniform padding** (8 KB traffic cover) means message size must not leak content
  length. Do not shrink padding to save bytes.
- **One envelope shape**: XChaCha `base64url(nonce(24)||ct)` through the worker ops
  `xchacha_seal`/`xchacha_open`. `ENCRYPT_DATA` JSON must use `Array.from(...)`
  (JSON.stringify on a `Uint8Array` corrupts the stored bundle without an error).
- **Cryptography must be hybrid/PQ.** Classic-only is not preserved: the KEM uses
  X-Wing (X25519+ML-KEM), signatures are ML-DSA-65, the ratchet is SPQR braid, and
  KT is ML-DSA-65. OHTTP is now dual-suite: new clients request X-Wing through
  `Accept: application/ohttp-keys+xwing`, old clients stay on P-256 (`docs/43`
  §43.12.4); do not add new classic primitives. Privacy Pass is now a random 256-bit
  token plus commitment (`docs/43` §43.4.1), not Blind RSA.
- **Do not split** `web/src/workers/crypto.worker.ts`, `crypto-worker-proxy.ts`, or
  any other crypto file (maintainer rule); fix it in place.
- **Zod 4 must be jitless** (the prod CSP has no `unsafe-eval`). Set it ONLY through
  the direct mutation `globalThis.__zod_globalConfig.jitless = true` — `zod.config()`
  is tree-shaken away in the prod build because zod declares `sideEffects: false`.
  It lives in `packages/shared/src/schemas.ts` and `web/src/zodSetup.ts` (the first
  import of `main.tsx`). Do not remove it, and do not add `unsafe-eval` to the
  nginx CSP.
- **The message pipeline** is `web/src/lib/messagePipeline.ts`. Failing to decrypt
  your own message returns `waiting_for_key` and never bubbles an error.
- **Group key envelopes go through the group mailbox** (`docs/37` §37.3.2): the
  client `web/src/lib/groupMailbox.ts` sends `KEY_ENVELOPE` items tagged
  `HMAC(memberToken, "nyx-mailbox-v1")`, the poll loop lives in `App.tsx`, and the
  receive path is `storeReceivedSessionKey` (stored per `conversationId`, not
  waiting for metadata). `group:fulfilled_key` is only a fallback for when
  metadata/token is not in the store yet (e.g. the first distribution in
  `createGroup`) — do not add another sender there. Server side:
  `server/src/utils/groupMailbox.ts` + routes in `server/src/routes/groups.ts`
  (7-day TTL, epoch filter, GC in `jobs/cleanup.ts`).
- **Group epoch rotation (coarse PCS, `docs/37` §37.3.6)**:
  `web/src/lib/groupEpochRotation.ts` decides through the pure `groupEpochPolicy.ts`
  (24 hours or 500 messages, admins only, loop in `App.tsx`), then
  `POST /api/groups/:id/epoch` + `rotateGroupKey(..., 'periodic_rotation', true,
  newToken)`. The new token is stored as `pendingToken` before metadata is written;
  a retry MUST reuse that token, and an interrupted rotation is finished by
  `resumePendingGroupRotations()` when the shell is ready. `GET
  /api/groups/:id/epoch` (admin capability) returns `{epoch, rotatedAt,
  createdAt, messageSeq}`.
- **Anonymous sync = `POST /api/groups/sync`** (`web/src/lib/groupSync.ts`): token
  in the body, optional Privacy Pass (one token = one sync, bound to
  `conversationId`, `PP_SYNC_REQUIRED=1` to enforce), and OHTTP POST when
  `VITE_OHTTP_ENABLED=1` (the gateway caps the body at 64 KB). Issuance runs in the
  background — sync must not wait for Privacy Pass.
- **Ratchet = SPQR braid v2, the only wire format** (`docs/43` §43.3.2): header
  `{v:2,b:[frames]}` (`web/src/lib/spqrWire.ts`), orchestration in `spqrSession.ts`,
  worker ops `spqr_ratchet_init/encrypt/decrypt` (WASM
  `packages/spqr-wasm/dist/spqr.wasm`, loaded lazily through an asset URL — never
  import it into the main bundle, precache it in the SW via `**/*.wasm`), braid
  state in `spqrState.ts` under the `nyx_spqr_state_v1:*` keys (`ENC1:`, marker
  `v: 2`). There is no DR v1 header, `ackV` declaration, kill switch, or version
  negotiation: a message without a braid root fails visibly instead of falling back
  to the old path. The `spqr-ratchet` capability must stay in `SERVER_CAPABILITIES`
  (both relays), because the relay still uses it to let braid frames through.

## Server gotchas

- ESM TS with `.js` import specifiers (run with `tsx`). `utils/` holds shared helpers (`sessionUtils.ts`, `validate.ts` incl. `safeEqualStrings`).
- Prisma 7: `prisma db push` (no migrate flow) reads `DIRECT_URL || DATABASE_URL` via `prisma.config.ts`; pass `--url` explicitly if env isn't loaded. Prisma 7 refuses db push without `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` env (AI guard) — set it in scripts/CI, ask a human first.
- `server/src/lib/prisma.ts` appends `sslmode=require` ONLY for non-local hosts — local Postgres must stay plaintext (self-signed snakeoil cert otherwise kills every query with `TlsConnectionError`). Do not regress this.
- Rate limiting uses atomic Lua INCR+EXPIRE (`redisBridge.ts` RATE_LIMIT_LUA, auth pow, sandbox newchat) — do not reintroduce incr-then-expire races.
- Single-active-device check runs per-opcode in `redisBridge.ts` (`isActiveDeviceAllowed`, 60s cache). CSRF server state is keyed per client via `x-nyx-installation-id` header (app.ts) — client `web/src/lib/api.ts` must send that header consistently (same value as `getPersistentInstallationId()`), or login/register break with 403.
- Session/CSRF cookies come from ONE place: `authCookieOptions()` (`server/src/utils/sessionUtils.ts`, used by set **and** clear) + `COOKIE_DOMAIN`. The official deployment splits origins (REST relative on `app.*`, relay at `api.*`), so a host-only cookie means the socket.io handshake is rejected `unauthorized` and the client hangs on `ESTABLISHING_UPLINK` — the 2026-10-25 incident, docs/10 §10.20. The WSS path also sends `handshake.auth.token`, so realtime auth does not depend on cookie scope. Related: `deploy.yml` starts pm2 **without** `NODE_ENV`, so the VPS process reports `development` until that env is set in `/root/nyx-app/.env`.
- Redis pub/sub: `nyx:upstream:<opCode>` / `nyx:downstream`. Relay payloads must NOT duplicate `content` into a `ciphertext` field (`mappers.ts`).
- Group route authorization lives in **testable utils**, not inline in `routes/conversations.ts`: admin capability checks in `utils/adminCapability.ts`, group membership/leave/details/rotation/purge in `utils/groupAccess.ts` (+ `tests/groupAccess.test.ts` locks the exact status codes and gate ORDER: token → admin → member count). Status strings are client contract (`BLIND_AUTH_REQUIRED: …`, `ADMIN_AUTH_REQUIRED: …`, `MEMBERS_REMAIN: …`) — note `PUT /:id/details` answers **403 (not 404)** for a missing conversation, keep it that way. Credential issuance/group blind-RSA (Phase 5–6) was removed on 2026-10-23; do not reintroduce it into this route.
- **Sealed at-rest values are `ENC2:<keyId>:<payload>` only** (AAD `NYX_AT_REST_ENV_V2:<keyId>`; key from `NYX_AT_REST_KEYRING`/`_FILE` or the pepper-derived `p1`). `sealAtRest()` is deterministic, so lookups use that single value (`routingCandidates()` returns one element); legacy bare base64url (key id `0`), `sealedLookupCandidates()` and `server/scripts/reseal-at-rest.ts` are gone. No re-seal job: rows under a non-active key stay readable while their key id remains in the ring but are no longer found by lookup, so do not rotate the ring while sealed rows exist (pre-launch). Blind-index HMACs are NOT rotatable server-side (one-way, no plaintext stored). Runbook: docs/10 §10.17.
- Group admin capability (RBAC): the server stores only `GroupState.adminSecretHash` (SHA-256 of the 256-bit `X-Admin-Token` header; group-only columns live in `GroupState`, docs/44 J1); guard = `requireAdminCapability` (`server/src/utils/adminCapability.ts`) on `PUT /:id/details`, `POST /:id/key-rotation`, `DELETE /:id/group`. **NULL hash = fail-closed** (no admin operations without a capability hash). `DELETE /:id/group` purges the group and answers 409 `MEMBERS_REMAIN` while delivery tokens still exist. New columns REQUIRE the `prisma db push` on the VPS to have run before new clients are rolled out.

## Frontend gotchas

- Single REST client: `web/src/lib/api.ts` (`api`, `authFetch`). `api-client.ts` was deleted — don't recreate.
- i18n: locales in `web/public/locales/{en,es,id,pt-BR}` (7 namespaces, `load: 'languageOnly'`). Every key must exist in ALL 4 languages or console spam shows `missingKey`; add new keys to all four.
- App.tsx: global modals are `React.lazy` + render-on-demand; Virtuoso `itemContent` reads messages via a ref (keep `messages` out of its deps — that caused mass re-renders).
- Login/new-device flow: `hasRestoredKeys` gates routing (ProtectedRoute). Never add unconditional `navigate("/chat")` after login — routing must follow `hasRestoredKeys` so the recovery modal isn't bypassed.
- `nukeProtocol.executeLocalWipe` must call `/api/auth/logout-all` first (HttpOnly cookies can't be cleared client-side).

## Deploy / ops

- **Multi-host production = the 5-host tier** (`docs/43` §43.6.4, `docs/10` §10.1): `core` (nginx + web + API + WSS gateway + Postgres + Redis), `edge` (WT sidecar + coturn + OHTTP relay), `kt` (KT log + snapshot), `pir-a`, `pir-b-ops` (PIR B + KT auditor + Prometheus/Grafana). Every link between hosts goes over WireGuard `10.44.0.0/24`; Redis/KT/PIR/OHTTP gateway/exporters are **never** exposed to the internet, and `PIR_ALLOW_INSECURE_HTTP=1` is only legitimate when every PIR URL is a WG address. The WSS gateway can already be split off from the API process (`WSS_GATEWAY=relay` → `nyx-relay` :4001, docs/10 §10.10.0), but the second physical relay host does not exist and two-host operation has not been tested. Single-host deployment (the current VPS) = tier 4, with the compromises written down in §43.6.3. Per-host WireGuard + nftables config is generated by `bash scripts/mesh/gen.sh` from `scripts/mesh/{hosts,links}.tsv` into `build/mesh/<host>/` (not committed, not installed automatically; `--keys` needs `wireguard-tools`).

- `deploy.yml` is **manual** (`workflow_dispatch` only — verified 2026-11-05; there is no `push` trigger). When invoked it builds everything + Rust sidecar, zips, SCP to VPS, on-VPS `pnpm install` + `prisma db push` (consent env, `|| true` — schema changes ship with every deploy, still verify the push didn't fail), pm2 restarts `nyx-api` / `nyx-sidecar` / `nyx-relay` (relay idles unless `WSS_GATEWAY=relay`, docs/10 §10.10.0) and writes a `nyx-relay.json` metrics target, refreshes the `nyx-ohttp-relay` unit and restarts it **only when that unit is `enabled`** (fails the deploy otherwise), and **overwrites `/root/nyx-app/server/.env` with `/root/nyx-app/.env`** — prod secrets live only on the VPS (`.env` files are gitignored; `.env.example` at root and `server/` are the templates). **A push to `main` only runs CI — a green push deploys nothing.**
- Prod DB is LOCAL Postgres on the VPS (`postgres://nyx:…@127.0.0.1:5432/nyx_app`); old Aiven host is dead. DB password is in `/root/.nyx_db_pass` (0600); daily backup cron dumps to `/root/backups/`.
- KT log service lifecycle: `deploy.yml` builds `nyx-kt-query-v2`/`nyx-kt-auditor-v2`/`nyx-kt-v2-init` from vendor, ships the binaries + `ops/systemd/` (units refreshed from the repo, old binary kept as `nyx-kt-query-v2.prev`, and any still-`enabled` v1 unit is stopped + removed), and restarts + verifies it **only when the unit is `enabled`** — a failed restart fails the deploy. First-time install (dirs, log keys + config YAML, `EnvironmentFile`, `systemctl enable`, `KT_V2_SERVER_URL`/`KT_QUERY_URL`/`KT_SNAPSHOT_DIR` in `/root/nyx-app/.env`) stays manual: `ops/systemd/README.md`, docs/10 §10.15. Never run it under pm2 or twice — LevelDB is single-process (flock), and `-check` needs the service stopped.
- CI: `ci.yml` (build, unit + coverage, lint blocking on `error`, `pnpm audit --prod`, alert drill, DR oracle vectors, e2e with Postgres/Redis services + required-tests gate, `e2e-chrome` for the WebTransport/TURN subset, `e2e-stack` for the full chrome suite on the all-services compose stack, Firefox/WebKit smoke in `e2e-extras`). Every job has a `timeout-minutes` (5–45) and PR runs share a `concurrency` group that cancels superseded runs (pushes to `main` are never cancelled). Install always uses `--frozen-lockfile`; pnpm pinned via `packageManager: pnpm@11.4.0`.
- **Branch protection on `main`** (enabled 2026-11-05): 15 required contexts = the 13 `ci.yml` jobs (including `E2E stack`, the full Compose suite — it blocks since 2026-11-26) + `Analyze (actions)` + `Analyze (javascript-typescript)`; `enforce_admins: false` (admin bypass allowed for emergencies — record why), no required PR or review, force-push and branch deletion blocked. Renaming a CI job means updating the required list, or merges wait forever on a context that never appears.
- **Other workflows**: `drills.yml` runs seven drills weekly (Monday 04:00 UTC) + `workflow_dispatch` — alerts (promtool), HA Postgres failover (Patroni), HA PITR, pgBackRest restore, HA Redis failover (Sentinel), KT v2 restore (11 steps), client restore (`.nyxbak` over a real Postgres dump); `dependabot-lockfile.yml` regenerates the root `pnpm-lock.yaml` on Dependabot PRs through a GitHub App (`vars.APP_ID` + `secrets.APP_PRIVATE_KEY`) because a push with `GITHUB_TOKEN` cannot retrigger CI. `deploy.yml` stays manual.
- Nightly (`.github/workflows/nightly.yml`, 02:00 UTC): web fuzz + sidecar framing fuzz for 1 hour, k6 at 100 VU on an ephemeral stack (**writes messages** — never point it at prod), Firefox/WebKit smoke via `web/playwright.browsers.config.ts` (**production build** + `vite preview`; Vite's dev ESM worker is rejected by WebKit's COEP), `web/e2e/a11y.spec.ts` (axe; run it with `--config=playwright.a11y.config.ts` so it does not wipe the DB), and `server/tests/httpContract.test.ts` (`NYX_HTTP_CONTRACT=1`, needs Redis+Postgres). Flake quarantine: `web/e2e/quarantine.json` + a gate in `verify-required-tests.mjs` (owner/reason/expires; an expired entry fails).
- VPS (upgraded 2026-10): **4 core / 8GB RAM / 4GB swap**, `vm.swappiness=10`, Postgres re-tuned for the larger box (`shared_buffers=2GB`, `effective_cache_size=6GB`). Keep memory usage in mind when changing workers/queues — the upgrade buys margin for privacy features, not bloat (docs/26 §26.9).
- Two search-privacy processes run outside the API: the OHTTP relay (`nyx-ohttp-relay`, loopback `:4100`, `OHTTP_RELAY_EXTERNAL=1` makes the API's own `/relay` answer 404 → nginx forwards `/api/ohttp/relay` to it) and **two** PIR sidecars (`nyx-pir@a` `:9470` + `nyx-pir@b` `:9471`, XOR-PIR `xor-pir-v1`, docs/42; `PIR_ENABLED=1` mounts `/api/pir/{:server}/manifest` and `/api/pir/{:server}/query`, and `PIR_SERVERS` with fewer than 2 entries refuses to boot). PIR's index comes from a snapshot: new accounts enter the shards on the next dirty-refresh cron (every 3 minutes when there are new writes; 04:15 is the full safety-net snapshot) or a manual `pnpm --filter nyx-server run pir:snapshot`, which hot-swaps both shards over `/admin/rebuild` — **no restart** (docs/10 §10.19, docs/42). `POST /api/pir/:server/query` is CSRF-exempt only when the request carries **no** session cookie (it arrives as an OHTTP envelope with a scoped bearer token).
- Seven metrics exporters exist, **all loopback-only** and none of them an Express route — never expose them via nginx: `nyx-api` `127.0.0.1:9464` per pm2 worker (`METRICS_PORT + NODE_APP_INSTANCE * 10`, scraped through `file_sd` `/etc/prometheus/file_sd/nyx-api.json` generated by `scripts/metrics-targets.mjs`), WSS relay `:9466` (`RELAY_METRICS_PORT`, file_sd `nyx-relay.json`; WSS ingress histogram moves here when `WSS_GATEWAY=relay`), sidecar Rust `:9465` (`TRANSPORT_METRICS_ADDR`), log KT `:9468` (`NYX_KT_V2_METRICS_ADDR`), auditor KT `:9469` (`NYX_KT_V2_AUDITOR_METRICS_ADDR`); `0` = off. Metrics must stay event-only: `server/src/utils/metrics.ts` declares every metric up front and rejects identity-shaped label values (UUID/hash/token/IP/email), counting the attempt instead — the Go/Rust exporters use fixed enums instead (see docs §10.12). Prometheus scrape + 50 alert rules: `ops/prometheus/` (multi-host = `agent.yml` + `nyx-prometheus-agent.service` per host, remote-write to the central host); the ops host (`pir-b-ops`) side is also unit-ised: `central.yml` + `nyx-prometheus-central.service`, `nyx-alertmanager.service`, `nyx-ntfy-relay.service`, `nyx-grafana.service` (+ `ops/grafana/ops-host/`) — install/verify steps in `ops/systemd/README.md`; Alertmanager→ntfy relay (Alertmanager has no native ntfy receiver): `ops/alertmanager/`; committed Grafana dashboard: `ops/grafana/dashboards/nyx-overview.json` (docs §10.12).

## Testing notes

- HPKE X-Wing interop: `cargo test --locked --manifest-path tools/hpke-xwing-vector/Cargo.toml` opens the Rust fixture; `server/tests/ohttp.test.ts` proves the TS client produces a byte-identical body. Regenerate the fixture with `cargo run --quiet --manifest-path tools/hpke-xwing-vector/Cargo.toml > server/tests/fixtures/hpke-xwing-ohttp.json`. Do not use `encapsulateOhttpRequestWithRandomness` at runtime.

- E2E registration walks a fixed modal chain (Proof of Trust → Recovery → Secure Phrase → Verify Sequence ×2 close → System Init). Shared helpers live in `web/e2e/helpers/registration.ts` — `registerUser`, `registerUserViaBiometric` (Settings spec skips the biometric step first), `supportsWebTransport`, `openDirectChatWith`, `sendChatMessage`, `expectPeerReceivesMessage`. Import them instead of copying; fix the flow in one place.
- Registration/avatar assertions can be slow — use `expect.poll` / generous timeouts, not shorter ones.
- Unit tests must not require Postgres/Redis (server tests use fakes for Prisma clients).

## Ponytail (lazy senior dev mode)

Installed from https://github.com/DietrichGebert/ponytail — full ruleset in `.agents/skills/ponytail/SKILL.md`; the commands live beside it as the skills `ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`. Active every session until the user says "stop ponytail"; levels `lite` / `full` (default) / `ultra`.

The best code is the code never written. Read the code the change touches and list every place it must reach (callers, tests, fixtures, config, exports) — that is scope; extra features are not. Then take the first rung that fully works:

1. Does it need to exist? Skip what nobody asked for, and name it in one line.
2. Already in this codebase (helper, component, pattern)? Use it the way the surrounding code does.
3. Standard library or platform feature? Use it, unless the project has its own.
4. Already-installed dependency? Use it; never add one for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise the minimum code that works.

- Finish every part the task needs, including the callers, tests and fixtures it breaks. No abstraction, option, config or "for later" code nobody asked for. Deletion beats addition; keep the repo's layers and conventions.
- Bug fix: grep every caller before editing, then fix the root cause once in the shared code.
- New non-trivial logic (a branch, a loop, a parser, money, security, a whole new script) leaves one small test. Trivial changes need none.
- A deliberate shortcut gets `shortcut: <the limit>, <when to upgrade>`.
- Never cut: trust-boundary validation, error handling that prevents data loss, security, accessibility, anything the user asked for.
- End every reply with one or two lines: what was skipped or not checked, and any risk.

## Comments: why only, one or two lines

- A comment states a **why the code cannot show**: a security invariant, a data-loss guard, a protocol number that must match another file, an ordering that looks wrong but is required. Never restate what the next line does.
- One or two short lines, in English. No module-level `//!` or `/** */` essays, no design narratives, no audit dates, no "why this file exists" history — that belongs in the PR or `docs/`.
- Instructions that must be followed (usage, env vars, run order) go in `docs/` or the script's `--help`, not in a header block.
- Keep machine directives (`oxlint-disable`, `@ts-expect-error`, `//go:`, `//nolint`, `# type:`, `allow(...)`) and license headers exactly as they are.
- When a change touches a file, delete the comments it makes false. Do not add new prose that will need stripping later.

## 🚨 ACTIVE OPERATIONAL STATE: PRE-LAUNCH DEVELOPMENT MODE

> **CRITICAL DIRECTIVE:** As long as this section remains in `agents.md`, the project is actively in **Pre-Launch / Maintenance Development Mode**. All rules below override legacy production constraints.

### 1. Current Environment & Service Status
* **Public Service Status:** Nyx public services are currently **OFFLINE** (verify domain accessibility at `nyx-app.my.id` if network checks are required).
* **Zero Active User Data:** There is currently **no live user data** in the system.
* **Development Focus:** Full priority is given to deep architectural refactoring, seamless cross-service integration, system stability, and foundational improvements.

### 2. Codebase & Architecture Rules (No Legacy Constraints)
* **No Soft Migrations or Backward Compatibility:** Do NOT write soft migrations, legacy data handlers, deprecated API adapters, or unnecessary fallback logic.
* **Clean & Direct Implementation:** Replace legacy structures cleanly. Avoid bloated codebases caused by defensive fallbacks meant only to preserve non-existent user states.
* **Documentation & Code Cleanup:** Actively audit, map, and update existing documentation, inline comments, and configurations. Remove or rewrite any instructions referencing live user data preservation, zero-downtime migrations, or legacy workarounds to reflect this current greenfield state.

### 3. Infrastructure & Complexity Tolerance
* **Unconstrained Server Resources:** Do NOT compromise architecture due to VPS hardware specs or server count limits. Assume full availability of dedicated, isolated servers for separate Nyx microservices where required for maximum security and operational isolation.
* **Embrace Necessary Complexity:** Do not shy away from complex codebases, advanced cryptographic implementations, or multi-node distributed architectures if they yield a superior result.

### 4. Core Engineering North Star (Non-Negotiable)
Every architectural decision, protocol design, and code implementation must optimize for the ultimate goal of **Nyx**:
* **Zero-Knowledge Privacy:** Build the most secure messaging platform possible where Nyx infrastructure knows **nothing** about its users.
* **Anti-Linkability & Zero Metadata Leakage:** Minimize or eliminate data leakage, traffic correlation, and user linkability across the entire lifecycle—from client transport layers to internal server-to-server routing.
* **Uncompromised Quality:** Prioritize absolute privacy, cryptographic security, user experience (comfort), and system reliability above implementation speed or simplicity.
