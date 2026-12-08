# 00 — Orientasi (Phase 0)

> Audit work notes. Status: read-only, no source changed.
> Date: 2026-10-31. Commit: `b320c957`.

## Component (from `pnpm-workspace.yaml`, `package.json`, docs/01)

| Component | Path | Role | Trust boundary |
|---|---|---|---|
| PWA Clients | `web/` | React 19 + Vite 8, Zustand, Dexie (IndexedDB), OPFS | **Keyholder & plaintext.** The only place plaintext exists. |
| Crypto workers | `web/src/workers/crypto.worker.ts` | libsodium + WASM (ML-KEM-768/X-Wing, ML-DSA-65, XChaCha20-Poly1305, secretstream) | In the browser, but separate thread; only via `crypto-worker-proxy.ts`. |
| Transport workers | `web/src/workers/transport.worker.ts` | WebTransport (QUIC) client | Frame to sidecar. |
| API | `server/src` | Express 5, Prisma 7, Redis | **Blind relay.** Cannot have plaintext/private key. |
| Sidecar | `server/transport-sidecar` (Rust) | WebTransport server, frames → `nyx:upstream:<op>` | Verifies the JWT itself then continues. |
| KT log | `server/kt-query` (Go) | LevelDB ML-DSA-65 logs, one process | Store public key + proof. |
| OHTTP relay / PIR | separate processes (`nyx-ohttp-relay`, `nyx-pir-sidecar`) | hide IP/search query | Loopback. |
| DB | PostgreSQL | ciphertext + sealed/tagged metadata | It is considered that it can be dumped by attackers. |
| Redis | pub/sub + rate limit + presence | session metadata | Considered dump equivalent (docs/28). |
| R2 | encrypted blob | attachment/backup/snapshot | Operator R2 cannot read. |

## Which the server by design should NOT know

1. Contents of messages, attachments, profiles, stories — ciphertext only.
2. Plaintext username — just Argon2id client + `HMAC(pepper, hash)`.
3. Who talks to whom — explicit routing of clients; membership is saved as tag/`sealAtRest`.
4. Private key / master seed / recovery phrase.
5. Raw IP in DB/Redis — only `clientIpTag` (HMAC).

## Honest trust limits (from docs, to be verified)

- Server serving JS → **no** protection against server serving malicious bundles (docs/03 §3.7). This is a fundamental limitation, not a bug.
- `GET /api/messages/:conversationId` without membership check (docs/03 §3.7.1 D2) — explicit trade-off.
- Mailbox `tag` visible to the server (D3).
- Message timings are not hidden (docs/03 §3.1).
- KT auditors = separate process, not separate organization.

## List of audited features

Registration/login/recovery/device-link, 1:1 (DR v1 + SPQR v2), group (sender key, epoch, mailbox), attachment, story, burner, calls (TURN token), KT v2 verify/monitor/gossip, backup `.nyxbak`, PIR/OHTTP/Privacy Pass, trust tier (PoW/WebAuthn/attestation), rate limiting, observability.

## Method

Static review + automatic baseline (build/tsc/lint/test/audit). E2E **doesn't** run (needs Postgres+Redis+sidecar+coturn). See `01-baseline.md` for what can/cannot be done.
