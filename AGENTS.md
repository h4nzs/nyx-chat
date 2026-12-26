# AGENTS.md

NYX: zero-knowledge post-quantum messenger. pnpm monorepo: `web` (React 19 + Vite 8), `server` (Express 5 + Prisma 7 + Redis bridge), `marketing` (Astro), `packages/shared` (`@nyx/shared`), `server/transport-sidecar` (Rust WebTransport).

## Single active device (invariant)

NYX is **one active session per account**, not multi-device. An account can hold several `Device` rows (identity history: a known or new device is recognised), but only one device is signed in and active at a time. A new login or device link revokes the previous session (`issueTokens`, `redisBridge.isActiveDeviceAllowed`, sidecar one-session-per-user). The `/link` flow is **device replacement**: the new device gets a fresh identity and the old session is signed out. Do not add multi-device features (device-list fan-out, per-device sync, linked-device history sync); `MULTI_DEVICE` was removed from `SERVER_CAPABILITIES` on purpose.

## Language

- Every word in the repository is English: docs, comments, commit/PR text, configs, test names, log and error strings. Chat replies follow the user's language.
- Do not translate identifiers, env vars, wire fields, event names, or UI copy (`web/public/locales/{en,es,id,pt-BR}`).
- Fix non-English text in files a task already touches; never run repo-wide translation passes.

## Commands that matter

- **`@nyx/shared` is consumed from `dist/`**: after editing `packages/shared/src`, run `pnpm --filter @nyx/shared run build` before typechecking web/server.
- Build `pnpm -r run build`; tests `pnpm -r --if-present run test` (server: `node:test` via `tsx`, files listed in `server/package.json` — jest is dead; web: vitest).
- Typecheck `npx tsc --noEmit` per package. After installs run `npx prisma generate` in `server/` first, or server tsc misses `PrismaClient`.
- **Lint = oxlint, the only linter** (`pnpm run lint`). ESLint is removed — do not re-add (`typescript-eslint` rejects TS 7). `error` rules are bug/security class and must stay 0; `no-unused-vars` is `error` too. A run must end with 0 warnings and 0 errors — never lower a rule level.
- **Format = oxfmt** (`pnpm run format`; CI gate `pnpm run format:check`, config `.oxfmtrc.json`). Pinned to 0.79.x because 0.80+ requires AVX2 and SIGILLs on non-AVX2 hosts.
- Suppression directives: `// oxlint-disable-next-line <rule>` on the exact line above the code. Find dead ones with `npx oxlint src --report-unused-disable-directives`.
- **`STATUS.md` is the only status table** (version, `SERVER_CAPABILITIES`, privacy routes/switches), checked by `pnpm run check:status`. Change a capability/route and update it in the same commit; narrative docs point to it.
- Coverage floors: `pnpm --filter nyx-web run test:coverage`, `pnpm --filter nyx-server run test:coverage`. Changed lines: `node scripts/check-changed-lines.mjs` (web only).
- E2E: core suite `pnpm --filter nyx-web run test:e2e:core` (needs Postgres + Redis + dev servers; `workers: 1`). Required-tests gate: `web/e2e/required-tests.json` + `required-tests.snapshot.json`; after adding, removing or renaming a test regenerate the snapshot (`test:e2e:snapshot`) in the same PR.
- Full stack: `bash scripts/sim/up.sh` (→ :8080), `smoke.sh`, `e2e.sh`. PWA: `test:e2e:pwa` (the SW only registers in a PROD build).
- Drills: `scripts/drill-alerts.sh` (promtool + metric contract), `scripts/kt-v2-restore-drill.sh`, `scripts/client-restore-drill.sh`, `scripts/dump-replay-drill.sh`, `scripts/load/run-relay-load.sh` (**writes messages** — never against prod), `tools/dr-oracle` (`go run . -check`).
- Fuzz: web `fuzz:parsers` (`:hour` for the gate); sidecar `cargo test` + `NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing`. Deterministic — reproduce from the printed seed.

## Comments: why only, one or two lines

- A comment states a **why the code cannot show**: a security invariant, a data-loss guard, a protocol value that must match another file, an ordering that looks wrong but is required. Never restate what the line does.
- One or two short lines, in English. No module essays, design narratives, audit tags or dates — that belongs in the PR or `docs/`.
- Keep machine directives (`oxlint-disable`, `@ts-expect-error`, `//go:`, `//nolint`, `# type:`, `allow(...)`) and license headers exactly as they are.
- When a change touches a file, delete the comments it makes false. Do not add prose that will need stripping later.

## Ponytail (lazy senior dev mode)

Rules from https://github.com/DietrichGebert/ponytail — full set in `.agents/skills/ponytail/SKILL.md`, commands beside it (`ponytail-review`, `-audit`, `-debt`, `-gain`, `-help`). Active every session until the user says "stop ponytail"; levels `lite` / `full` (default) / `ultra`.

The best code is the code never written. Read the code the change touches and list everywhere it must reach (callers, tests, fixtures, config) — that is scope; extra features are not. Then take the first rung that fully works:

1. Does it need to exist? Skip what nobody asked for and say so in one line.
2. Already in this codebase? Use it the way the surrounding code does.
3. Standard library or platform feature? Use it unless the project has its own.
4. Already-installed dependency? Use it; never add one for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise the minimum code that works.

- Finish every part the task needs, including the callers and tests it breaks. No abstraction or "for later" code; deletion beats addition.
- Bug fix: grep every caller, then fix the root cause once in the shared code.
- Non-trivial logic (branch, loop, parser, security, a new script) leaves one small test. Trivial changes need none.
- A deliberate shortcut gets `shortcut: <the limit>, <when to upgrade>`.
- Never cut: trust-boundary validation, error handling that prevents data loss, security, accessibility, what the user asked for.
- End every reply with one or two lines: what was skipped or not checked, and the risk.

## E2EE / crypto invariants (properties, not byte shapes)

Version policy: `docs/38`; single-version plan: `docs/45`. If an old format can go without breaking these properties, delete it — never add a second reader/writer path.

- **The server never holds plaintext or identity.** Messages, group metadata, names and tokens must not appear in the DB, logs or metrics. Metrics are event-only; labels must not be identity-shaped.
- **At-rest values are always sealed** (`ENC1:` for keychainDb, `ENC2:<keyId>:<payload>` for server columns). One server format, AAD `NYX_AT_REST_ENV_V2:<keyId>`; `p1` comes from the pepper, the key ring is optional, there is no bare base64url reader.
- **Uniform padding** (8 KB traffic cover): message size must not leak content length. Never shrink it.
- **One envelope shape**: XChaCha `base64url(nonce(24)||ct)` via worker ops `xchacha_seal`/`xchacha_open`. `ENCRYPT_DATA` JSON must use `Array.from(...)` (JSON.stringify on a `Uint8Array` corrupts the stored bundle silently).
- **Crypto must be hybrid/PQ** — no new classic primitives: X-Wing KEM, ML-DSA-65 signatures, SPQR braid ratchet, ML-DSA-65 KT. OHTTP is dual-suite (X-Wing via `Accept: application/ohttp-keys+xwing`, legacy P-256); Privacy Pass is a random 256-bit token plus commitment, not Blind RSA.
- **Do not split** `web/src/workers/crypto.worker.ts`, `crypto-worker-proxy.ts` or any crypto file (maintainer rule) — fix in place.
- **Zod 4 must be jitless** (prod CSP has no `unsafe-eval`): only `globalThis.__zod_globalConfig.jitless = true` (`packages/shared/src/schemas.ts`, `web/src/zodSetup.ts`). `zod.config()` is tree-shaken away. Never add `unsafe-eval` to the nginx CSP.
- Message pipeline is `web/src/lib/messagePipeline.ts`; failing to decrypt your own message returns `waiting_for_key` and never bubbles.
- **Group keys travel through the group mailbox**: `KEY_ENVELOPE` tagged `HMAC(memberToken, "nyx-mailbox-v1")`, received via `storeReceivedSessionKey`; `group:fulfilled_key` is only a fallback for the first distribution. Server: `utils/groupMailbox.ts` + `routes/groups.ts`.
- **Group epoch rotation** (`groupEpochRotation.ts` + pure `groupEpochPolicy.ts`, 24 h or 500 messages, admin only): store `pendingToken` before metadata, reuse it on retry, finish interrupted rotations with `resumePendingGroupRotations()`.
- **Anonymous sync = `POST /api/groups/sync`** (`groupSync.ts`): token in body, optional Privacy Pass, OHTTP POST when enabled. Sync must not wait for proof issuance.
- **Ratchet = SPQR braid v2, the only wire**: `{v:2,b:[frames]}`, `spqrSession.ts`, worker ops `spqr_ratchet_*`, WASM loaded lazily by asset URL (never into the main bundle; precache `**/*.wasm`), state sealed under `nyx_spqr_state_v1:*`. No v1 header, `ackV`, kill switch or version negotiation — a message without a braid root fails visibly. `spqr-ratchet` must stay in `SERVER_CAPABILITIES`.

## Server gotchas

- ESM TS with `.js` import specifiers, run with `tsx`.
- Prisma 7 uses `prisma db push` (no migrations); it needs `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` and reads `DIRECT_URL || DATABASE_URL`. Ask a human before pushing.
- `server/src/lib/prisma.ts` adds `sslmode=require` only for non-local hosts; local Postgres stays plaintext (snakeoil cert otherwise kills every query).
- Rate limits use atomic Lua INCR+EXPIRE — never reintroduce incr-then-expire races.
- CSRF state is keyed by `x-nyx-installation-id`; `web/src/lib/api.ts` must send the same value as `getPersistentInstallationId()` or auth returns 403.
- Cookies come from `authCookieOptions()` on set **and** clear, plus `COOKIE_DOMAIN`. Split origins (`app.*` REST, `api.*` relay) need the domain cookie, or the socket.io handshake is `unauthorized` and the client hangs at `ESTABLISHING_UPLINK`.
- Redis pub/sub: `nyx:upstream:<opCode>` / `nyx:downstream`. Relay payloads must not duplicate `content` into `ciphertext`.
- Group authorization lives in testable utils (`adminCapability.ts`, `groupAccess.ts`), not inline routes. Status strings are client contract; `PUT /:id/details` answers 403 (not 404) for a missing conversation. Group blind-RSA issuance is gone — do not revive it.
- `ENC2:` values are deterministic, so lookup uses that one value; there is no re-seal job. Do not rotate the key ring while sealed rows exist. Blind-index HMACs cannot be rotated.
- Group admin RBAC (not global admin) stores only a SHA-256 of the `X-Admin-Token` header; **NULL hash = fail-closed**. `DELETE /:id/group` answers 409 `MEMBERS_REMAIN` while delivery tokens exist.

## Frontend gotchas

- One REST client: `web/src/lib/api.ts` (`api`, `authFetch`). `api-client.ts` is deleted — do not recreate it.
- i18n: every key must exist in all 4 locales or `missingKey` spam appears.
- `App.tsx`: global modals are `React.lazy` + render-on-demand; Virtuoso `itemContent` reads messages via a ref (keep `messages` out of its deps).
- Login/routing follows `hasRestoredKeys`; never add an unconditional `navigate("/chat")` after login. `nukeProtocol.executeLocalWipe` calls `/api/auth/logout-all` first (HttpOnly cookies).

## Transport: WebTransport sidecar and WSS relay

- Sidecar: `cargo build --release` in `server/transport-sidecar`; needs `JWT_SECRET`, `REDIS_URL`, `TRANSPORT_PORT=33333`, `NYX_AT_REST_PEPPER` (same as the API). It prints a cert hash → `VITE_TRANSPORT_CERT_HASH`.
- Pure protocol lives in `src/protocol.rs` (fuzz in `src/fuzz.rs`); `main.rs` only does I/O. Add framing/HELLO logic there, not in the connection loops.
- Ops `0x00` means CHAFF on uni-streams/datagrams and auth on the bidi control stream; opcode numbers are hardcoded in Rust — keep them in sync with `packages/shared/src/transport.ts`.
- WT events carry a `generation`; ignore stale ones and never emit without the current generation, or a sidecar kick looks like a network failure and triggers the WSS fallback.
- WSS gateway `server/src/realtime/relay.ts` must call the same `attachWssGateway()` (parity locked by `relayGateway.test.ts`), must not call `initializeRedisBridge()`, and capability negotiation must stay identical on both relays (`SERVER_CAPABILITIES` is the single source).
- `transport.spec`/`chat.spec` skip without `WebTransport`; run them for real with `--project=chrome` before trusting them (scope chat assertions to `main`).

## Key Transparency

- The LevelDB is owned by **one process** (`nyx-kt-query-v2`); never run it under pm2 or twice. v1 binaries are deleted — do not restore them.
- The API never parses proofs: `/api/keys/kt/*` forwards raw protobuf; the WASM verifier (`packages/keytrans-wasm-v2`) checks it client-side. No JS protobuf parser.
- The client accepts only ABI 2 (`abiVersion: 2`, `valueFormat: nyx-kt-value-v2`). `runKtMonitorOnce` is fail-closed; a failed check stores verdict `unavailable` and shows a banner (never a send gate).
- Skipped writes (`result="invalid"`) are not errors — see `NyxKeyTransparencyInvalidWrites` and `scripts/kt-invalid-report.sh`.

## Vendored Signal code

- `vendor/signal/spqr` and `server/kt-query/vendor/…/keytransparency` are vendored, copied **unmodified** — behaviour changes come from moving the pin. Regenerate with `scripts/vendor-signal.sh`; `scripts/check-vendor.sh` guards freshness and pins.
- `packages/keytrans-v2` is a **modified fork** of `libsignal-keytrans`, not vendor code: keep upstream copyright headers, record changes in `NOTICE` §2, never call it "own".

## Deploy / ops

- **`deploy.yml` is manual** (`workflow_dispatch`). A push to `main` only runs CI — a green push deploys nothing. It builds, ships, runs `pnpm install` + `prisma db push`, restarts pm2 (`nyx-api`, `nyx-sidecar`, `nyx-relay`), refreshes units only when they are `enabled`, and **overwrites `server/.env` with the root `.env`** (prod secrets live only on the VPS).
- Production = 5-host tier (`core`, `edge`, `kt`, `pir-a`, `pir-b-ops`) over WireGuard `10.44.0.0/24`; Redis/KT/PIR/OHTTP gateway/exporters are never public. Config generated by `bash scripts/mesh/gen.sh`.
- **Sim mirrors prod.** Every change that adds a host or touches production/deployment topology (`scripts/mesh/hosts.tsv`, `scripts/mesh/links.tsv`, `docs/10` §10.1, service placement, ports, HA roles) must update `docker-compose.yml`, `deploy/sim/`, and `scripts/sim/smoke.sh` in the same change. The sim must run the full topology with every service active so integration tests can exercise it as one stack. Verify with `bash scripts/sim/smoke.sh`.
- Prod DB is local Postgres on the VPS; daily backup cron. KT v2 first install stays manual (`ops/systemd/README.md`).
- CI: `ci.yml` with `timeout-minutes` on every job and a PR concurrency group. Branch protection needs all 15 contexts — renaming a job breaks merges.
- Weekly: `drills.yml` (alerts, HA failover/PITR/restore, KT v2 restore, client restore). Nightly: fuzz, k6 at 100 VU (ephemeral stack), Firefox/WebKit smoke on a production build, a11y, HTTP contract. Flake quarantine: `web/e2e/quarantine.json` (owner/reason/expiry).
- Seven metrics exporters, **all loopback-only**, none an Express route — never expose them via nginx. Metrics stay event-only: no identity-shaped labels.
- Search privacy runs outside the API: the OHTTP relay (`:4100`) and two PIR sidecars (`:9470`, `:9471`, `xor-pir-v1`). `PIR_SERVERS` with fewer than two entries refuses to boot; the index refreshes on a 3-minute dirty cron or `pnpm --filter nyx-server run pir:snapshot` (hot swap, no restart).

## Testing notes

- Unit tests must not require Postgres/Redis (server tests use Prisma fakes).
- E2E registration helper: `web/e2e/helpers/registration.ts` — import `registerUser`, `openDirectChatWith`, `sendChatMessage` instead of copying the modal chain. Registration assertions are slow: use `expect.poll` and generous timeouts.
- HPKE X-Wing fixture: `cargo test --manifest-path tools/hpke-xwing-vector/Cargo.toml`; regenerate into `server/tests/fixtures/hpke-xwing-ohttp.json`.

## Pre-launch development mode

Public services are **offline** and there is **no live user data**. Until this section is removed:

- **No soft migrations, legacy handlers, deprecated adapters or defensive fallbacks** for data that does not exist. Replace legacy structures cleanly.
- Keep docs, comments and configs free of "preserve live data" or "zero-downtime migration" instructions.
- Do not limit architecture to current VPS specs or host count; assume isolated servers per microservice when that is the more secure shape. Embrace necessary complexity. Don't mind the codebase existing rule, design decision, Etc.
- Every decision optimises for zero-knowledge privacy, anti-linkability with minimal metadata leakage, and quality over speed.
