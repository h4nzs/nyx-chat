# 01 — Baseline Otomatis

Running on 2026-10-31, Node v26.8.2, pnpm 11.4.0, commit `b320c957`.
There were no failures that I fixed (read-only phase) — they were just logged.

## 1.1 Install & build

| Step | Command | Exit | Notes |
|---|---|---|---|
| Prisma client | `cd server && npx prisma generate` | 0 | Previous client **not yet available**; without this step `tsc` server fails (`PrismaClient` is not exported). AGENTS documentation already mentions this — confirmed. |
| `@nyx/shared` | `pnpm --filter @nyx/shared run build` | 0 | Mandatory before consumer typecheck (confirmed). |
| Build all | `pnpm -r run build` | **0** | marketing ✓ (32 pages), `tsc` server ✓, `tsc -b && vite build` web ✓ (1399 modules), postbuild ✓ (IndexNow skipped without key). |

Web build notes: warning `Module "crypto"/"node:fs" has been externalized for browser compatibility` from `@hpke/common`, `@cloudflare/blindrsa-ts`, and `libsodium` — **warning, not error**. I don't consider it a bug (the build passes), but it indicates that the Node path in the dependencies is also bundled; worth checking if there is any strange behavior at runtime (not a finding).

## 1.2 Lint (oxlint, the only linter)

`pnpm run lint` → **exit 0**. Web: **190 warning, 0 error**. Server: **45 warning, 0 error**.

All warnings are `no-unused-vars`. CI blocks on `error`, so baseline is green. Relevant for auditing (not style): dead variable in crypto path (`web/src/lib/messagePipeline.ts:350,713,715,818`) — recorded as F-12.

`--report-unused-disable-directives`: no dead directives reported on the two packages I'm running.

## 1.3 Unit tests

| Suites | Results |
|---|---|
| Server (`node:test` via `tsx`, 92 explicit registered files) | **711 tests, 709 passes, 2 skips, 0 fails**, 118.9 s |
| Web (`vitest`) | **134 files / 1108 tests, all passed, exit 0**, 531.3 s |

Metrics note: first run truncated by tool timeout (600 s) and **not** test failure — log without `FAIL`, just `[ELIFECYCLE]` due to process termination. Full rerun completed **134/134 files, 1108/1108 tests**. The duration of 531 s is noteworthy for CI (see `06-tests-docs.md`).

I did not identify the 2 test servers that were skipped one by one.

## 1.4 Unexecuted tests

| Suite | Alasan |
|---|---|
| Playwright E2E (`--project=chromium`) | Need Postgres + Redis + `nyx-server dev` + `nyx-web dev`; not available in this session. `call.spec` also needs coturn. |
| `--project=chrome` (WebTransport) | Needs a Rust sidecar + Chrome full build + pinned cert hash. |
| `cargo test` / `cargo clippy` / `cargo audit` | The toolchain exists (`cargo 1.95.0`) but the suite was not executed in this audit. |
| `server/kt-query/build.sh test` (58 Go tests) | `go1.27.1` exists; not executed. |
| `scripts/drill-alerts.sh`, `scripts/load/run-relay-load.sh`, `scripts/client-restore-drill.sh`, `scripts/kt-v2-restore-drill.sh` | Need Prometheus/pg/k6/time; not executed. |
| `tools/dr-oracle -check` | Not executed. |
| Fuzz parser (`fuzz:parsers`, sidecar fuzz) | Not executed. |

## 1.5 Dependency audit

`pnpm audit --prod` → **exit 1**, 3 advisory:

| Package | Severity | Vulnerable | Patched | Path |
|---|---|---|---|---|
| `qs` | **moderate** | ≥6.7.0 ≤6.16.0 | ≥6.16.1 | `server>express`, `server>express-rate-limit>express`, `server>rate-limit-redis>…>express` |
| `i18next-http-backend` | low | <4.0.4 | ≥4.0.4 | `web`, `marketing` |
| `i18next-http-backend` | low | <4.0.3 | ≥4.0.3 | `web`, `marketing` |

CI runs `pnpm audit --prod`; This baseline means the job is **red** currently unless there is an allowlist mechanism (I didn't find it in `.github/workflows/ci.yml` — I didn't read it fully).

## 1.6 Confidential scanning / debugging

- **`console.log/warn/error`:** multiple and intentional (server ops). The one I checked doesn't print the key/plaintext: the log uses `sanitizeForLog()` for the id, and `morgan` is only active in non-production (reason: sensitive query). No `console.log` printed token/password/private key was found in the path I read.
- **Hard-coded secret:** not found in `server/src` / `web/src` (grep pattern key/token does not return literal values; `JWT_SECRET`/`CSRF_SECRET`/`NYX_AT_REST_PEPPER` is read from env, and `getAtRestPepper()` **throws** in production if pepper is empty).
- **`TODO/FIXME/HACK`:** I did not calculate/completely classify — limited coverage.
- **`.env`:** not read (and cannot be — env file excluded from reading/searce). `.env.example` exists as a template.

## 1.7 Summarize the baseline

Build & lint **green**; server test (711) and web test (1108) **green**; `pnpm audit` **red** due to 3 advisories; E2E/Rust/Go **not running**. All of this is reflected in the "Scope & limitations" section of the final report.
