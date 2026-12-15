# NYX Documentation

Comprehensive documentation for the NYX codebase and application — a zero-knowledge, post-quantum hardened messenger.

> ⚠️ **Maintainer note:** The crypto/protocol documents (`03-security-model.md`, `04-crypto-protocol.md`, `05-message-pipeline.md`, `08-webtransport-sidecar.md`) describe **guarded properties** — no plaintext on server, sealing at-rest, 8 KB padding, hybrid/PQ — not an immutable byte format. Version policy: `38`; plan one version + phase: `43`. Old formats without an active writer are **removed**, not maintained with a second reader. Changes to the property require a written safety review.

## Navigation

### Core concepts

| Document | Content | Read this if you… |
|---|---|---|
| [01-architecture.md](01-architecture.md) | System overview, monorepo layout, request/data flows, diagrams | Are new to the codebase |
| [02-getting-started.md](02-getting-started.md) | Dev environment setup, daily commands, gotchas | Are setting up a machine |
| [03-security-model.md](03-security-model.md) | Threat model, E2EE guarantees, session/device binding | Touch auth, keys, or storage |
| [04-crypto-protocol.md](04-crypto-protocol.md) | Crypto spec: PQX3DH, ratchets, envelopes, at-rest formats, all 45 worker ops | Touch any crypto code |
| [05-message-pipeline.md](05-message-pipeline.md) | End-to-end send/receive flow, transport framing, Redis bridge | Debug messaging/realtime |

### Feature guides (end-to-end)

| Document | Content |
|---|---|
| [14-auth-identity.md](14-auth-identity.md) | Registration, password & biometric login, refresh, recovery, devices, ghost profiles, safety numbers, vault export/migration |
| [15-messaging.md](15-messaging.md) | Send/receive pipeline, statuses, reactions/edit/unsend, view-once, silent, expiry, voice, offline/reconnect |
| [16-groups.md](16-groups.md) | Group creation, metadata E2EE, sender-key distribution, membership, key rotation, admin capability token (RBAC) — **blueprint 26 (T1–T4) implemented, see banner** |
| [17-burner.md](17-burner.md) | Burner chats: link, anonymous guest, PQ-DR, file sharing, destroy |
| [18-realtime-transport.md](18-realtime-transport.md) | WebTransport worker, Rust sidecar, Redis bridge, presence/typing, calls, push, reconnect |
| [19-media-stories.md](19-media-stories.md) | Attachment encryption/upload/cache, stories, media tools |
| [20-subscriptions.md](20-subscriptions.md) | Trust tiers, the free-core rule, constraints for a future paid feature, reports, admin |

### Reference (module catalog)

| Document | Content |
|---|---|
| [06-frontend.md](06-frontend.md) | Web app overview: stores, rendering, i18n, PWA |
| [21-frontend-reference.md](21-frontend-reference.md) | Full `web/src` inventory: stores, libs, pages, components, workers, hooks, utils |
| [07-backend.md](07-backend.md) | Express overview: middleware, jobs, Redis keys |
| [22-backend-reference.md](22-backend-reference.md) | Full `server/src` inventory: routes, middleware, bridge, utils, jobs |
| [23-shared-sidecar.md](23-shared-sidecar.md) | `packages/shared` (brands/schemas/opcodes/events) + Rust sidecar detail |
| [24-marketing.md](24-marketing.md) | Marketing site: pages, components, i18n, design tokens |
| [12-api-reference.md](12-api-reference.md) | Complete REST endpoint catalog |

### Operations

| Document | Content |
|---|---|
| [08-webtransport-sidecar.md](08-webtransport-sidecar.md) | Rust sidecar, protocol framing, opcodes, deployment |
| [09-database.md](09-database.md) | Prisma schema, indexes, backup, migration |
| [10-deployment-ops.md](10-deployment-ops.md) | CI/CD, VPS runbook, env vars, post-deploy checklist, all prod services (KT `nyx-kt-query`, coturn, observability) |
| [11-testing.md](11-testing.md) | Unit tests, E2E, environment limitations |
| [13-troubleshooting.md](13-troubleshooting.md) | Known errors and their fixes |
| [26-group-privacy-blueprint.md](26-group-privacy-blueprint.md) | Group metadata hardening blueprint: sender pseudonyms, pairwise key distribution, blinded membership & receipts — **T1–T4 fully implemented (2026-09-26)** | Design record & residual leaks |
| [27-total-upgrade-plan.md](27-total-upgrade-plan.md) | **Deleted 11-16-2026** — closed 1 core/8 GB and VPS era plans; contents replaced by tombstone, replacement plan in `43` | — |
| [28-db-dump-threat-model.md](28-db-dump-threat-model.md) | DB-dump threat model: 17 tables, reconstructable graph, severity D1–D14 findings, tiered plan (Tier 0 no client changes → Tier 2 metadata) — **audit complete; Tier 0–3 + residual landed** (now threat record + guardrail) | Harden privacy at-rest server |
| [29-signal-parity-analysis.md](29-signal-parity-analysis.md) | *Archive* — comparative analysis of NYX vs Signal (source-level, `~/signal`): table per domain, gaps (KT, multi-device, backup, SPQR), audit findings §7.1–§7.5, ROI roadmap — **quick wins 1–7 landed (2026-10-11)** | Prioritizing features |
| [30-post-parity-implementation-plan.md](30-post-parity-implementation-plan.md) | **Deleted 11-16-2026** — post-parity plans complete; contents replaced tombstone, items still open adopted to `43` §43.7 | — |
| [31-backup-format.md](31-backup-format.md) | Framed backup formats: archive layout, KDF of recovery phrase, anti-leak-size padding, AAD anti-tamper/reorder/truncate, API + advanced phase | Touching device backup/restore & recovery |
| [32-key-transparency-kt.md](32-key-transparency-kt.md) | Log Key Transparency: search key `0x75\|\|usernameHash`, log value v1 (frozen), gRPC transport without dependencies, write point register/recover, metrics+alert — **writer + client verifier + monitor/auditor/gossip landed; v1 log retired 10-2026-28 (`docs/38`), v2 the only log** | Filling/auditing key logs |
| [33-spqr-wasm.md](33-spqr-wasm.md) | Ratchet SPQR (PQ forward secrecy **and** post-compromise security): WASM wrapper without `wasm-bindgen`, ABI, 10 property tests, scalable benchmarks — **DONE: wire v2 + integration + rollback + E2E Chrome landed** | Touching ratchet PQ / capability `spqr-ratchet` |
| [34-key-transparency-verifier.md](34-key-transparency-verifier.md) | Key Transparency Verifier on client: WASM module ML-DSA-65 (zero import), **86 tests** with real evidence, "mandatory anchor" findings, residual — **bundle + monitor + auditor + gossip landed; KT v1 retired (`docs/38`)** | Using/developing key log verification |
| [35-post-quantum-migration-plan.md](35-post-quantum-migration-plan.md) | **Deleted 11-16-2026** — all phases of PQ migration have been implemented; content replaced by tombstone, live format in `04`/`32`/`34`/`37` | — |
| [36-external-crypto-review-packet.md](36-external-crypto-review-packet.md) | External cryptography review package: Tier A + KT v2 scope, requested claims verified, proof (KAT/oracle/E2E), honest residuals, reviewer questions, findings format — **ready to submit; review not yet done** | Preparing/following up external audits |
| [37-privacy-closure-plan.md](37-privacy-closure-plan.md) | Privacy residual closure plan (PIR/OPRF/OHTTP, metadata, residual) | Closing the privacy gaps that are still open |
| [38-legacy-retirement.md](38-legacy-retirement.md) | **Single version policy** (replaces old conservation policy): delete rules, inventory required to be removed per phase B–E, retained properties | Before adding/removing any version path |
| [43-single-version-plan.md](43-single-version-plan.md) | One-version master plan: postulates, document & code maps per phase A–F, crypto auditing (classic remains + Blind RSA replacement), 9-role multi-host topology, open items adopted from `27`/`30`/`35`, gates per phase | Planning/executing the next phase |
| [44-data-layer-ha-signal-adoption-plan.md](44-data-layer-ha-signal-adoption-plan.md) | Planning only: HA PostgreSQL for the 5-host tier (replica, Patroni, PITR, second API host constraint), query batching/index list, and Signal-inspired A–G data minimization with E2E/blast-radius gates | Planning the next data-layer phase |
| [39-disaster-recovery-runbook.md](39-disaster-recovery-runbook.md) | DR runbook: secret inventory, Postgres drill (not yet run), automatic KT drill, log key offsite copy, drill status | When setting up/testing recovery |
| [40-link-history-archive.md](40-link-history-archive.md) | *Archive* — **Landed (§40.1–§40.12):** one-time history archive for output device `/link` — contacts + conversation list + messages, random key sealed to new device X-Wing, R2 object once download, `NYXB` v1 no format change, export via reader/import via writer | Work on history for replacement device |
| [41-quality-ci-roadmap.md](41-quality-ci-roadmap.md) | CI/test health roadmap with measured status (Nov 5, 2026): floor coverage per-glob + changed-lines, mandatory E2E test manifest, scheduled drills, Dependabot lockfile, branch protection 14 contexts — plus open backlog | Touching CI, gate, or coverage |
| [42-pir-two-server-sharded.md](42-pir-two-server-sharded.md) | Two-server PIR based on WP9 = cleanup** | Reworked PIR search |
| [25-repo-infra-agents.md](25-repo-infra-agents.md) | Root repo files, CI/agent workflows, Docker Compose, agent-skills content, ambient type declarations |

## Quick facts

- **Stack:** pnpm monorepo — React 19 + Vite 8 (web), Express 5 + Prisma 7 + Redis (server), Astro (marketing), Rust `wtransport` (transport sidecar).
- **Repo root conventions:** see [AGENTS.md](../AGENTS.md) — it contains hard-earned operational rules (shared package rebuild order, crypto invariants (mandatory PQ, sealing at-rest, padding), Zod jitless, lint gate (oxlint) + suppress directive rules, prod DB layout).
- **E2EE core files (do not split):** `web/src/workers/crypto.worker.ts`, `web/src/lib/crypto-worker-proxy.ts`, `web/src/lib/messagePipeline.ts`.
