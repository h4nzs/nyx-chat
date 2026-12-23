# NYX

<p align="center">
  <img src="./web/public/nyx.png" width="250" alt="NYX Logo">
</p>
<h1 align="center">Zero-Knowledge Post-Quantum Hardened Messenger</h1>

<p align="center">
  <strong>Pre-launch</strong> · self-host it with the steps below · no public instance is live yet
</p>

<p align="center">
  <a href="https://github.com/h4nzs/nyx-chat/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/h4nzs/nyx-chat/ci.yml?style=for-the-badge&amp;label=CI" alt="CI"></a>
  <a href="https://github.com/h4nzs/nyx-chat/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/h4nzs/nyx-chat/codeql.yml?style=for-the-badge&amp;label=CodeQL" alt="CodeQL"></a>
  <img src="https://img.shields.io/badge/version-3.0.0-blue?style=for-the-badge" alt="Version">
  <img src="https://img.shields.io/badge/License-AGPL--3.0--only-red?style=for-the-badge" alt="License">
  <img src="https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white" alt="Typescript">
  <img src="https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React">
  <img src="https://img.shields.io/badge/Tailwind_v4-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white" alt="Tailwind">
  <img src="https://img.shields.io/badge/Rust-000000?style=for-the-badge&logo=rust&logoColor=white" alt="Rust">
  <img src="https://img.shields.io/badge/pnpm-F69220?style=for-the-badge&logo=pnpm&logoColor=white" alt="pnpm">
  <img src="https://img.shields.io/badge/Post--Quantum-Ready-8A2BE2?style=for-the-badge" alt="Post-Quantum Ready">
</p>

> **"Privacy is not a feature. It's the architecture."**

NYX is a messenger built for **pure anonymity** and **zero-knowledge operation**, hardened against
future quantum computers. It needs no phone number, email address, or other personally identifiable
information (PII), so your digital identity is not tied to your physical one. The server is a **blind
relay**: it is designed to be unable to read your messages, your profile, or your social graph.

NYX treats the server as honest-but-curious (and sometimes malicious) and treats a **stolen database
dump** as a first-class threat — see the [DB-dump threat model](docs/28-db-dump-threat-model.md).

## 📱 Screenshots

<table>
  <tr>
    <td><img src="./web/public/screenshots/mobile-light.png" width="300" alt="NYX chat on a phone, light theme"></td>
    <td><img src="./web/public/screenshots/mobile-dark.png" width="300" alt="NYX chat on a phone, dark theme"></td>
  </tr>
</table>

---

## 🏴‍☠️ Core philosophy: pure anonymity

1. **No PII storage.** No emails, phone numbers, or plaintext usernames. Raw IP addresses never reach
   the database; abuse limiting uses **peppered HMAC tags** (IP, installation, ASN) that a dump
   cannot reverse.
2. **Blind indexing (memory-hard).** The username is hashed client-side with Argon2id (64 MB). The
   server stores only `HMAC(pepper, usernameHash)`, and the pepper lives outside the database.
3. **Ghost profiles.** Name, bio, and avatar are encrypted locally with a `ProfileKey` shared only
   with trusted contacts through E2EE payloads. To the server a profile is an opaque blob.
4. **Local-first history.** Chat history lives on the device (SQLite over OPFS, the "Shadow Vault").
   Ciphertext is relayed and kept server-side briefly (≤ 14 days); plaintext history never goes to
   the cloud.
5. **Sealed metadata.** Sender identity, receipts, hidden-conversation routing, story authors, and
   blocks are stored as domain-separated tags or sealed blobs, not user IDs. Redis keys use identity
   tags, and presence is per-contact and opt-in (no global online roster).

---

## 🛡️ Security architecture

The cryptographic engine runs inside a dedicated **Web Worker** (libsodium + WebAssembly), so the UI
thread never blocks on encryption.

### Post-quantum core (Tier A)

Tier A crypto is post-quantum or hybrid only: message encryption, identity, key
exchange, ratchet, KT signatures, and at-rest keys. The `check-pq-only` gate
rejects every classical-only symbol that is not on the explicit exception list.

**Tier B** covers privacy and anti-abuse credentials, plus platform dependencies
that stay classical or hybrid (TLS/QUIC, WebRTC DTLS-SRTP, WebAuthn, Web Push
VAPID, WebTransport certificate). Tier B is **not quantum-safe**. A classical
Tier B exception is allowed only through the time-limited allowlist in
`scripts/pq-only-exceptions.json`, with an owner, review date, threat model, and
removal gate. The allowlist is empty as of 2026-12-21.

* **Key exchange (PQX3DH):** X25519 combined with **ML-KEM-768 via X-Wing** for asynchronous
  agreement.
* **1:1 ratchet:** hybrid Double Ratchet with PQ forward secrecy from the KEM step. The wire ratchet
  is **SPQR v2 (ML-KEM braid)**, which adds post-compromise security. It is the only ratchet wire —
  no v1 fallback, version negotiation, or kill switch (`docs/45` §45.1).
* **Groups:** client-side fan-out **Sender Key** ratchet (XChaCha20-Poly1305). Sender keys are
  distributed over per-device PQ-sealed channels (`pq_box_seal`), group metadata stays out of the
  chain, and senders appear under pseudonyms. The server routes opaque blobs only.
* **Key Transparency (KT):** public keys go to a Signal-style KT log. The client verifies
  inclusion/consistency proofs in WebAssembly before pinning a peer's bundle, runs a monitor loop on
  its own entries, and shares tree heads by gossip to detect split view. The auditor is a separate
  *process*, not an independent organization ([docs/34](docs/34-key-transparency-verifier.md)). Only
  the ML-DSA-65 v2 log exists; the client accepts ABI 2 only.
* **Hardware-bound vault:** master seed and recovery phrase are encrypted locally with **WebAuthn PRF**
  and stretched through Argon2id (128 MB). Keys at rest use the versioned `ENC1:` envelope.
* **Traffic cover:** every message is padded to 8 KB, and idle WebTransport connections emit random
  chaff datagrams.

| Primitive | Choice |
|---|---|
| Symmetric cipher | XChaCha20-Poly1305 (IETF); attachments via libsodium secretstream |
| KEM | ML-KEM-768 (X-Wing) |
| Hashing / KDF | BLAKE2b, Argon2id |
| Signatures | ML-DSA-65 (PQ); Ed25519 is on no live path |
| 1:1 ratchet | Double Ratchet (hybrid PQ) · SPQR ML-KEM braid (v2) |
| Groups | Sender-Key ratchet with PQ-sealed distribution |

Wire and storage formats: [Crypto Protocol](docs/04-crypto-protocol.md). This pre-launch branch keeps
a single current version and maintains no legacy readers (`docs/45).

### Trust tiers and anti-abuse (no PII)

1. **Sandbox (default):** rate-limited and restricted.
2. **Verified:** unlocked for free by WebAuthn (biometrics/FIDO2) or a client-side **Argon2id
   proof-of-work** puzzle with escalating difficulty. Everything is free; there is no paid tier
   (`docs/20`).

Registration also counts per source, installation, and network (ASN from a local table — no
third-party lookup). Suspicious bursts **require device attestation**, checked against a pinned root
bundle (`ops/attestation/`), with strict verification on by default.

### Calls and burner chats

* **Calls:** WebRTC with self-hosted **coturn** (time-limited HMAC credentials); signaling uses
  short-lived **relay tokens** instead of user IDs.
* **Burner chats:** anonymous, RAM-only, post-quantum one-off conversations. A registered host shares
  a link, a guest joins without an account, and everything vanishes on destroy.

---

## ⚡ Tech stack

### Client — `web/`

* React 19 + Vite 8 (TypeScript 7, strict), Zustand v5, Tailwind CSS v4.
* Realtime: native **WebTransport** in a worker, with a Socket.IO WebSocket gateway as second path.
* Crypto: `libsodium-wrappers` + Rust-compiled WASM (`spqr-wasm`, `keytrans-wasm-v2`) loaded lazily.
* Storage: SQLite over OPFS, IndexedDB only for the sealed key vault, OPFS for attachment cache.
* PWA (precache only) and four locales (`en`, `es`, `id`, `pt-BR`).

### Server — `server/`

* Node.js 24 + Express 5 (ESM TypeScript), PostgreSQL via **Prisma 7**, Redis (atomic Lua counters).
* **Rust** transport sidecar (`wtransport`) bridged to Node over Redis pub/sub.
* **Go** Key Transparency service (`server/kt-query`), sole owner of the KT database, plus auditor.
* Cloudflare R2 for encrypted blobs only; coturn for calls; Turnstile + PoW + attestation for anti-bot.

### Other packages

| Path | Purpose |
|---|---|
| `packages/shared` | `@nyx/shared` — types, Zod schemas (jitless), opcodes, capability list |
| `packages/spqr-wasm` | WASM wrapper for the `spqr` ratchet crate |
| `packages/keytrans-wasm-v2` | WASM wrapper for the ML-DSA-65 KT verifier (`packages/keytrans-v2`) |
| `tools/dr-oracle` | Go oracle (no libsodium) that cross-checks X3DH/KEM/KDF/AEAD vectors |
| `marketing/` | Astro static site, independent of `web/` |
| `ops/` | Prometheus rules, Alertmanager→ntfy relay, Grafana dashboard, systemd units, attestation roots |

```
nyx-chat/
├── web/                 # React PWA client + Playwright E2E
├── server/
│   ├── src/             # Express API, Redis bridge, jobs
│   ├── transport-sidecar/   # Rust WebTransport sidecar
│   ├── kt-query/        # Go Key Transparency v2 log + auditor
│   └── prisma/          # schema
├── packages/            # shared, spqr-wasm, keytrans-wasm-v2
├── vendor/signal/       # vendored Signal sources (unmodified)
├── tools/  scripts/  ops/  docs/  marketing/
```

---

## 🚀 Local development

*Prerequisites: Node.js 24, `pnpm` 11.4.0 (pinned via `packageManager`), PostgreSQL 16+, Redis 6+.
Rust (stable) only for the WebTransport sidecar; Go only for the KT service and the oracle.*

```bash
git clone https://github.com/h4nzs/nyx-chat.git
cd nyx-chat
pnpm install --frozen-lockfile

# 1. Build the shared package FIRST (web/server consume it from dist/)
pnpm --filter @nyx/shared run build

# 2. Prisma client and schema
cd server
npx prisma generate
PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes" npx prisma db push
cd ..

# 3. Env files (the templates list every variable)
cp server/.env.example server/.env   # DATABASE_URL, REDIS_URL, JWT_SECRET, ...
cp .env.example web/.env             # VITE_API_URL, VITE_TRANSPORT_*, ...
```

Minimum `server/.env`:

```env
DATABASE_URL="postgresql://user:pass@localhost:5432/nyx_app"
REDIS_URL="redis://127.0.0.1:6379"
JWT_SECRET="random-string-min-32-chars"
CSRF_SECRET="independent-random-string"
NODE_ENV=development
```

There is no single root dev script — run one terminal per process:

```bash
pnpm --filter nyx-server dev      # API      → http://localhost:4000
pnpm --filter nyx-web dev         # Web app  → http://localhost:5173

# Optional, needed for real WebTransport:
cd server/transport-sidecar && cargo build --release
JWT_SECRET=<same as server> REDIS_URL=redis://127.0.0.1:6379 TRANSPORT_PORT=33333 \
  ./target/release/transport-sidecar
# It prints a cert hash — put it in web/.env as VITE_TRANSPORT_CERT_HASH.
```

The whole stack (every service, Docker Compose) starts with `bash scripts/sim/up.sh` → <http://localhost:8080>.

Details and gotchas: [Getting Started](docs/02-getting-started.md) and [Deployment & Ops](docs/10-deployment-ops.md).

---

## 🧪 Quality gates

| Gate | Command |
|---|---|
| Build everything | `pnpm -r run build` |
| Unit tests (server `node:test`, web `vitest`) | `pnpm -r --if-present run test` |
| Typecheck | `npx tsc --noEmit` (per package) |
| Lint (**oxlint**, blocking on `error`) | `pnpm run lint` |
| E2E core suite (needs the stack) | `pnpm --filter nyx-web run test:e2e:core` |
| Sidecar tests + framing fuzz | `cd server/transport-sidecar && cargo test` |
| KT service tests | `server/kt-query/build.sh test` |
| Crypto vectors across implementations | `cd tools/dr-oracle && go run . -check` |
| Prometheus alert drill | `scripts/drill-alerts.sh` |

CI also runs `pnpm audit --prod`, WASM reproducibility checks, and a Chrome E2E job with the real
sidecar and coturn. See [Testing](docs/11-testing.md).

---

## 🏗️ Deployment

**Zero-inbound policy:** the reference architecture opens no inbound port except SSH. Traffic goes
through **Cloudflare Tunnels** to localhost ports (3000 for the PWA, 4000 for API/socket).

* **Processes:** `nyx-api` and `nyx-sidecar` under PM2; `nyx-kt-query-v2` and `nyx-kt-auditor-v2`
  under **systemd** — the KT database is single-process, so never run it twice or under PM2.
  `deploy.yml` is **manual** (`workflow_dispatch`: build, ship, `prisma db push`, restart). A push to
  `main` runs CI only and deploys nothing.
* **Observability without telemetry:** loopback-only Prometheus exporters (API `:9464`, sidecar
  `:9465`, WSS relay `:9466`, KT log `:9468`, KT auditor `:9469`). Metrics are event counts only —
  identity-shaped labels are rejected — with alert rules, an Alertmanager→ntfy relay, and a Grafana
  dashboard under `ops/`.
* **Version gate:** `MIN_CLIENT_VERSION` refuses old clients with `426 CLIENT_TOO_OLD`.
* **Schema changes:** new columns need `prisma db push` to have run **before** new clients roll out.

> **📦 R2 retention:** expiring uploads are deleted by the daily sweeper through the
> `UploadedObject.deleteAt` ledger, blob first, then the row. Permanent uploads (avatars, group
> images, normal attachments) have `deleteAt = NULL` and go away with the account purge. **Do not add
> a bucket-wide age rule** — it would delete live avatars and attachments. Scope any lifecycle rule
> to an explicit prefix with its own policy.

Upgrading from 2.x? 3.0.0 has breaking changes (legacy data purge, new DB columns, rebuilt WASM
artifacts) — read the top of [`CHANGELOG.md`](CHANGELOG.md) first.

---

## 💾 Shadow Vault, backup and device migration

History is not synced to the cloud, so you own your data. **One active device per account** is a
deliberate security property, not a limitation to "fix".

1. **Encrypted backup (`.nyxbak`) — the only backup format:** a framed, padded, tamper-evident
   archive (per-frame AEAD, size-hiding padding, key derived from your recovery phrase), saved
   manually or optionally as an opaque R2 object. It is the restore path for a replacement device.
   The old plaintext `.nyxvault` was removed on 2026-10-29 — it dumped session keys in the clear.
   Format: [Backup Format](docs/31-backup-format.md).
2. **Single-device policy:** an account may hold several device records (so a known or new device is
   recognised), but only one is logged in and active.
3. **Secure migration:** a new device restores the `.nyxbak` backup and, when linking, receives a
   one-time archive that the old device seals to the new device's post-quantum key — the server
   stores an opaque blob and acts as a blind relay.
4. **Panic and wipe:** a panic password or account deletion revokes all sessions server-side, then
   wipes IndexedDB, OPFS, caches, cookies, and service workers.

---

## ⚖️ Known trade-offs

NYX documents what it does **not** hide (full list in [Security Model](docs/03-security-model.md) and
[docs/28](docs/28-db-dump-threat-model.md) §28.11):

* Message **timing** is not hidden from a network observer; chaffing covers idle periods only.
* The KT auditor is a separate *process* run by the project, not an independent organization.
* Biometric unlock keeps the recovery phrase in `localStorage` under a WebAuthn-PRF-derived key
  (convenience versus blast radius, accepted by the maintainer).
* The CSP keeps `'wasm-unsafe-eval'` (libsodium/WASM) and `'unsafe-inline'` only in `style-src`
  (loader `<style>`), never in `script-src`; `'unsafe-eval'` is gone.
* Multi-device is **not planned**; MLS and native push clients are deferred.

---

## 🤝 Contributing

* **Crypto is frozen:** do not touch `libsodium-wrappers` except to upgrade for newer PQC primitives,
  do not split `crypto.worker.ts` / `crypto-worker-proxy.ts`, and never change primitives, padding,
  or the formats in [`docs/04`](docs/04-crypto-protocol.md).
* **One current version:** this pre-launch branch adds no legacy readers or compatibility shims —
  replace an old format cleanly instead of writing a second path (`docs/45).
* **Vendored Signal code is read-only:** `vendor/signal/` and `server/kt-query/vendor/` are copied
  **unmodified** — change behavior by moving the pin (`scripts/vendor-signal.sh`), never by patching.
* **Lint:** `pnpm run lint` runs **oxlint**, the only linter. The CI lint job is blocking on `error`:
  every `error`-level rule and the whole `correctness` category must stay at **0 findings**. ESLint
  was removed on 2026-10-15 — do not reintroduce it. Keep `pnpm run build` and `npx tsc --noEmit`
  clean (operational rules: [`AGENTS.md`](AGENTS.md)).
* **i18n:** every new key must exist in all four locales.

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) (license terms and workflow rules) and use the PR templates. Report
vulnerabilities privately — see [`SECURITY.md`](SECURITY.md).

---

## 📚 Documentation

Full documentation: [`docs/`](docs/README.md).

| Document | Topic |
|---|---|
| [Architecture](docs/01-architecture.md) | System overview, monorepo layout, data flows |
| [Getting Started](docs/02-getting-started.md) | Dev setup, commands, toolchain quirks |
| [Security Model](docs/03-security-model.md) | Threat model, session/device binding, trade-offs |
| [Crypto Protocol](docs/04-crypto-protocol.md) | **Frozen** formats, ratchets, worker op catalog |
| [Message Pipeline](docs/05-message-pipeline.md) | Send/receive flow, transport framing, Redis bridge |
| [Frontend](docs/06-frontend.md) · [Reference](docs/21-frontend-reference.md) | Stores, rendering, i18n, PWA, inventory |
| [Backend](docs/07-backend.md) · [Reference](docs/22-backend-reference.md) | Routes, middleware, jobs, Redis inventory |
| [Sidecar](docs/08-webtransport-sidecar.md) · [Shared](docs/23-shared-sidecar.md) | Rust WebTransport protocol, `@nyx/shared` |
| [Database](docs/09-database.md) | Schema, indexes, backup, migrations |
| [Deployment & Ops](docs/10-deployment-ops.md) | CI/CD, VPS runbook, env vars, observability, KT service |
| [Testing](docs/11-testing.md) · [Troubleshooting](docs/13-troubleshooting.md) | Unit + E2E guides, known errors |
| [API Reference](docs/12-api-reference.md) | REST endpoint catalog |
| [Auth & Identity](docs/14-auth-identity.md) | Registration, login, recovery, devices, ghost profiles |
| [Messaging](docs/15-messaging.md) · [Groups](docs/16-groups.md) | Statuses, view-once, expiry · sender keys, admin |
| [Burner Chats](docs/17-burner.md) · [Transport](docs/18-realtime-transport.md) | RAM-only PQ chats · WT, sidecar, presence, calls |
| [Media & Stories](docs/19-media-stories.md) · [Subscriptions](docs/20-subscriptions.md) | Attachments, stories · tiers, crypto payments |
| [Marketing Site](docs/24-marketing.md) · [Repo Infra](docs/25-repo-infra-agents.md) | Astro site, root files, CI workflows |
| [Group Privacy](docs/26-group-privacy-blueprint.md) | Pseudonyms, pairwise key distribution, blinded membership |
| [DB-Dump Threat Model](docs/28-db-dump-threat-model.md) | What a stolen dump reveals, and how each finding was closed |
| [Open Gap Closure Plan](docs/45-open-gap-closure-plan.md) | Single-version postulates, verified gaps vs Signal, phased plan |
| [Backup Format](docs/31-backup-format.md) · [Key Transparency](docs/32-key-transparency-kt.md) | `.nyxbak` spec · KT writer, reader, snapshots |
| [SPQR WASM](docs/33-spqr-wasm.md) · [KT Verifier](docs/34-key-transparency-verifier.md) | Ratchet v2 ABI · client verification, monitor, auditor |
| [Crypto Review Packet](docs/36-external-crypto-review-packet.md) · [Privacy Closure](docs/37-privacy-closure-plan.md) | External review material · remaining privacy gaps |
| [Legacy Retirement](docs/38-legacy-retirement.md) · [Disaster Recovery](docs/39-disaster-recovery-runbook.md) | Retired formats and their replacements · drills |
| [Link History](docs/40-link-history-archive.md) · [Quality & CI](docs/41-quality-ci-roadmap.md) | One-time history hand-off · gates and budgets |
| [PIR (two servers)](docs/42-pir-two-server-sharded.md) | XOR-PIR search |
| [Data-layer HA](docs/44-data-layer-ha-signal-adoption-plan.md) | Patroni/Redis HA, Signal adoption plan |

---

## 👨‍💻 Author

**Han** — *Creator & Lead Architect of NYX*

- 🐙 GitHub: [@h4nzs](https://github.com/h4nzs)
- 🌐 Website: [portfolio](https://h4nzs.github.io/portofolio)

## ✨ Contributors

Thank you to everyone who has helped build and secure this project.

<a href="https://github.com/h4nzs/nyx-chat/graphs/contributors">
<img src="https://contrib.rocks/image?repo=h4nzs/nyx-chat" alt="NYX Contributors"/>
</a>

> **Want to join?** Start with the [Contributing Guide](CONTRIBUTING.md).

---

## ⚖️ License

NYX is distributed under the **[AGPL-3.0-only License](LICENSE)**.

You may use, modify, and distribute this software. If you modify NYX and run it as a public service
(SaaS), you **must** release your modified source under the same AGPL-3.0-only license.

### 🧾 Third-party attribution (Signal)

Parts of NYX build on **unmodified code from Signal Messenger, LLC** (AGPL-3.0-only), pinned to a
commit and **vendored into this repository**, so a fresh clone builds with no outside checkout:

| Component in this repo | Upstream project | Why it is here |
|---|---|---|
| `packages/spqr-wasm/` (crate `spqr` v1.6.0) | SparsePostQuantumRatchet | Post-quantum ratchet (ML-KEM braid) for wire v2 |
| `server/kt-query/` | key-transparency-server | KT v2 log service (read/write) + auditor beside the API |

Licenses, pinned commits, build steps, byte sizes, and redistribution obligations: **[`NOTICE`](NOTICE)**
— keep it with `LICENSE` in any redistribution.

---

## 🌙 Branding and anti-impersonation

The visual identity, logos, and the reputation of this repository belong to the core maintainer. The
AGPL-3.0 grants code freedom, not the right to impersonate the official project.

If you fork this repository for a SaaS, enterprise tool, or public deployment:

1. **Change the visual identity:** replace all official logos, icons, and graphic assets in
   `web/public/`, and in `marketing/public/` or `marketing/src/assets/`.
2. **Avoid confusion:** state clearly that your deployment is a modified fork, not affiliated with
   or endorsed by the original NYX repository.

---

<div align="center">

<pre>
███╗   ██╗██╗   ██╗██╗  ██╗
████╗  ██║╚██╗ ██╔╝╚██╗██╔╝
██╔██╗ ██║ ╚████╔╝  ╚███╔╝
██║╚██╗██║  ╚██╔╝   ██╔██╗
██║ ╚████║   ██║   ██╔╝ ██╗
╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝
</pre>

**ZERO-KNOWLEDGE POST-QUANTUM MESSENGER** *License: AGPL-3.0-only*

</div>
