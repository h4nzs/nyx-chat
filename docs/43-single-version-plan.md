# 43 — Single Version Plan (greenfield, no user data)

Status: **active** (2026-11-16). Replaces `docs/27`, `docs/30`, `docs/35`
as the plan source, and replaces `docs/38` as the policy
penghapusan.

The reason this document exists: the service has been temporarily shut down and **there is no data
users who need to be protected**. All legacy data/protocol compatibility paths
lost his reason. Any remaining compatibility must still be proven
needed; The default is **delete**.

---

## 43.1 Postulates

1. **One version.** One local data version, one protocol format version, one
at-rest format. No legacy format readers, no dual writers,
   no migration.
2. **Infra is not limited.** Number of hosts, specifications and service separation
   security needs are determined, not the remainder of the 1 core/8 GB era. Ops document
   stop discussing spec tuning and start discussing confidence limits
   antar-host.
3. **Classic-only is not maintained.** Cryptography must be hybrid or pure PQ
   which has been tested. Classic-only remainders are closed with replacements, not with
   permanent risk record.
4. **"Frozen" is no excuse.** Labels `format beku`, `jangan diubah`, and
   the like is removed. What is preserved are **properties**, not bytes:
   no plaintext on the server, no identity on the transport, padding
   uniform, fail-closed on verification failure.
5. **Old local data may be lost.** Including IndexedDB vaults, mailbox tokens,
   SPQR state, KT pin, and unsent outbox.
6. **Tests lock invariants, not coincidences.** When the old behavior is removed,
   the test is **rewritten** to a new invariant — not weakened, no
   deleted without replacement.

---

## 43.2 Document map

### 43.2.1 Deleted documents (planned to be completed)

| Doc | Contents | Reason | The remaining adopted |
|---|---|---|---|
| `27-total-upgrade-plan.md` | post-VPS-closure era plan, tuning ≥8 GB / ≥4 cores, phases 0–6 | the entire content is about hardware limitations that no longer apply | none (spec number removed from `docs/10`) |
| `30-post-parity-implementation-plan.md` | WS-A…WS-K, milestones M1–M8, inventory `docs/29` | each workstream completed, canceled, or gated | §43.7 |
| `35-post-quantum-migration-plan.md` | PQ migration plan, phases 0–N, v2 format | all phases `implemented`; remaining OPRF/PIR markers are obsolete (PIR now two servers, `docs/42`) | none |

Cost note: these three documents are referenced **517 times** from other documents,
`CHANGELOG.md`, and code comments (`docs/27` 10, `docs/30` 351, `docs/35` 156).
Deletion of files therefore requires rewriting references, not just
`git rm`.

### 43.2.2 Documents moved to archive

| Doc | Purpose | Reason |
|---|---|---|
| `29-signal-parity-analysis.md` | `docs/history/` | comparative study; useful as a trail, not as a plan |
| `40-link-history-archive.md` | `docs/history/` | history notes |

### 43.2.3 Maintained and organized documents

| Doc | Action |
|---|---|
| `26-group-privacy-blueprint.md` | still; group privacy argument still valid, "do not change" sentence dropped |
| `28-db-dump-threat-model.md` | still; DB dump threat model still applies |
| `37-privacy-closure-plan.md` | still; privacy shutdown plan still active |
| `38-legacy-retirement.md` | **rewritten** into single version policy (§43.5) |
| `10-deployment-ops.md` | remove all host specification tuning; add multi-host topology (§43.6) |
| `11`, `39`, `41` | drill restore & gate CI adapted to the reality of "no user data" |
| `01,03,04,05,07,09,14,15,16,18,32,33,34,42` | revoke the format freezing sentence; refer to §43.1 |

---

## 43.3 Code map — removed

### 43.3.1 Local data (Phase B) — **replaced §43.11**

> The list below assumes Dexie remains in use and is only a compatibility path
> which is trimmed. Once §43.11 (SQLite-WASM/OPFS) is selected, the entire table
> `web/src/lib/db.ts` and `dexieMigration.test.ts` are removed at once, so read on
> This table is a Dexie legacy inventory that should be lost, not a work order.

| File | Contents | Action |
|---|---|---|
| `web/src/lib/db.ts:305-442` | Dexie chain v1–v15 (16 blocks `this.version`) | one `this.version(1)` with final schema |
| `web/src/lib/__tests__/dexieMigration.test.ts` | migration chain test | replaced schema form test (all tables/indexes exist) |
| `web/src/lib/biometricUnlock.ts:154,198,250` | migration `localStorage['nyx_bio_vault']` | wipe; biometric vault only current format |
| `web/src/store/verification.ts:39,118-125` | prefix `verified_conversation_` | wipe; one prefix |
| `web/src/lib/keychainDb.ts:299,449,465,639` | fallback id senderId-keyed, format without keyId, message without `senderDeviceKey` | delete |
| `web/src/lib/keyStorage.ts:338` | legacy global fallback | delete |
| `web/src/lib/contactStore.ts:65,188` | old record without `firstSeenAt`/`lastSeenAt` | delete |
| `web/src/store/message.ts:1136,2229,2232` | schema legacy, `devices` is empty | delete |
| `web/src/utils/safetyNumber.ts:54` | legacy path | delete |

### 43.3.2 Protocol (Phase C)

| File | Contents | Action |
|---|---|---|
| `web/src/lib/ktConfigPin.ts` | ABI-1 pin inference | only ABI 2 |
| `packages/shared/src/ktValue.ts` | read path `ktValue-1` | just `nyx-kt-value-v2` |
| `packages/shared/src/groupEnvelope.ts` | v2/v3 + `GROUP_ENVELOPE_V4` | v4 only |
| `web/src/utils/crypto.ts:1304` | v2 write path when `signingKeyV2` is absent | mandatory PQ; no non-PQ authors |
| `web/src/lib/spqrWire.ts`, `spqrSession.ts` | header v1, gate `ackV`, kill switch | v2 header only |
| `web/src/utils/crypto.ts:2499,2512,2954` | prefix CK pre-v2, group v2/v3 | delete |
| `server/src` `KT_SERVER_URL` | ignored v1 path with warning | delete env + warning |

**Completed at code 2026-11-18:** all lines above have been implemented.
`ktConfigPin.ts` only accepts ABI 2 (pin mismatch → `KtConfigPinMismatchError`,
verdict `unverifiable`), `ktValue.ts` only `nyx-kt-value-v2`, `groupEnvelope.ts`
v4 only (2037 bytes), group always signs ML-DSA-65 with `senderKeyId`
and mandatory `chainId` (no non-PQ writers), ratchet only braid v2
(`{v:2,b:[…]}` — no `ackV`, kill switch, negotiation, or DR v1 path in the path
message; old header answered error), and the server no longer reads `KT_SERVER_URL`.
Green gates: `pnpm --filter @nyx/shared run build`, `tsc --noEmit`
(web+server), server units 856 pass/0 fail, web unit 1122 pass/0 fail,
oxlint 0 errors per package, `pnpm run check:status` (8 switches).

E2E two full turns as §43.8 calls for, both green:
`PIR_ENABLED=0 ABUSE_REGISTRATION_GUARD=off KT_QUERY_URL= VITE_FORCE_WSS=1 pnpm exec playwright test --project=chromium --grep-invert "WebTransport"` →
round 1 **16 passes / 7 skips / 0 fails** (26.0 m), round 2 **16 passes / 7
skip / 0 fails** (27.8 m). Seven skips were valid and not cover failures: three
burner/group tests need WebTransport uplink (`VITE_FORCE_WSS=1`, Rust sidecar
not run locally — CI tested it on jobs `e2e-chrome`), `call.spec.ts`
without coturn, `ktLive.spec.ts` without `KT_QUERY_URL`, `pir.spec.ts` and
`a11y.spec.ts` is outside this suite. `web/playwright.config.ts` joins forces
`VITE_OHTTP_ENABLED=0` for E2E webServer because `searchUsersByHash` on purpose
have no fallback: without it `VITE_OHTTP_ENABLED=1` in local `.env` creates
every user search fails 502 and the UI displays "No users found".

### 43.3.3 At-rest (Phase D)

**Completed 2026-11-18.** `server/src/utils/atRestSecrets.ts` just wrote and
reading `ENC2:<keyId>:<base64url(nonce‖ct)>` with AAD
`NYX_AT_REST_ENV_V2:<keyId>`. Without the key ring, the key `p1` is derived from
`NYX_AT_REST_PEPPER`; operator key ring (`NYX_AT_REST_KEYRING`/`_FILE`) fixed
is supported and `p1` is always loaded. Bare base64url format (id key `0`) **no**
read again. `sealedLookupCandidates()` and `server/scripts/reseal-at-rest.ts`
deleted; lookup uses one deterministic value (`routingCandidates()`
returns one element, the push endpoint uses `sealAtRest()` directly).
Consequences noted: rows under non-active locks can still be opened
as long as the ID key is in the ring, but no lookup is found, so rotate the key
The ring is only safe before the line is sealed (pre-launch).

Gateway: `tsc --noEmit` server 0, 31 focus tests passed, the entire server test is green,
`oxlint` 0 error, `pnpm run check:status`; gate E2E is lowered to 25 tests because
SPQR rollback tests were indeed removed in Phase C.

---

## 43.4 Audit kripto

Already PQ or hybrid: X-Wing (X25519 + ML-KEM-768) for KEM, ML-DSA-65 for
KT signature and log, SPQR braid for ratchet, XChaCha20-Poly1305,
AES-GCM, BLAKE2b, HMAC-SHA256.

Classic-only rest:

| Titik | Primitive | Keputusan |
|---|---|---|
| `web/src/lib/privacyPass.ts` | Blind RSA (RFC 9474) | **completed replacement 2026-11-27** — random token + commit (§43.4.1) |
| OHTTP/HPKE `VITE_OHTTP_*` | KEM P-256 | **hybrid X-Wing (X25519 + ML-KEM-768) completed 2026-11-27**; P-256 remains fallback |
| `PreKeyBundle.pqSignature` | Ed25519 | **deleted 12-03-2026** — dead field (never read v2 path); bundle authentication is in `signatureV2` (ML-DSA-65). Save ±4.4 KB per bundle |
| Classic device identity (`Device.publicKey`/`signingKey`, bundle `identityKey`/`key`/`signature`) | X25519/Ed25519 | **removed in pass-19 Part C (2026-12-04)** — device identity is now X-Wing + ML-DSA-65 only; gate `check-pq-only` 0 files. See `docs/audit/pass-19/00-scope.md`, `03-security-review-c.md`, §43.4.2 |

### 43.4.2 Remaining device classic identity (pass-19)

One device can only have one identity: X-Wing (KEM) + ML-DSA-65
(signature). X25519 **wasn't** plucked from inside an X-Wing — it's a hedge hybrid,
not a second identity. What is removed is the separate classic identity, which
actually doesn't use DH at all: X3DH v2 just puts it in
transcript of signature and safety number.

The consequences of making this not a small change (and why it was done
gradual): transcript `buildHandshakeV2Transcript` binds that key X25519,
so the replacement cancels vector `tools/dr-oracle`; and log KT values
(`packages/shared/src/ktValue.ts`, server written) contains `identityKey`+
`signingKey` is classic, so the value format must be redefined before
the first log is written. The work order, file map, and verification gate are in
`docs/audit/pass-19/00-scope.md`.

### 43.4.1 Blind RSA Replacement — implemented 11-2026-27

Its original purpose: an anonymous token that cannot be linked to a user, but only
can be used once per synchronization. A mature PQ blind signature doesn't exist yet,
so the mechanism is replaced — not the primitive. Implementation is in
`web/src/lib/privacyPass.ts` (client) and `server/src/utils/privacyPass.ts`
(server), suite `nyx-pp-token-v1`; route `GET /pp/issuer` and key
`PP_ISSUER_PRIVATE_JWK` has been deleted.

1. **Blind unsigned token**: the client generates a 256-bit random token and
   keep it sealed (`ENC1:`); upon issuance it just sends
   `SHA-256(token)`. The server stores `HMAC(pepper, conversationId || commitment)`
   in Redis, without raw tokens/commits.
2. **Anonymity from transport**, not from cryptographic blindness: tokens are sent
   inside the OHTTP body (already there), so the server does not see the IP/identity
   when using tokens.
3. **Anti-replay + binding**: one token = one `POST /api/groups/sync`.
Redemption computes the same commits and HMAC; tokens are valid only for
   conversation where it was published, then marked spent (`SET NX`, TTL 24 hours).
4. **Limit**: the server does not store the token→account mapping, so it cannot
   calculating "how many tokens are used per account per day"; what is limited is
   issuance per member token per hour. The issuance↔redemption linkage remains
   time/IP may expire if OHTTP is not used.

Risk that must be covered: without a blind signature, the server can issue tokens
that can be recognized. Mitigation: tokens are **client** generated random bytes;
the server only accepts the commitment and never sees the token value arrive
redemption, so you can't mark it at issuance.

Gate E2E is `web/e2e/privacyPassSync.spec.ts` in the stack
`playwright.ohttp.config.ts` (which turns on `PP_SYNC_REQUIRED=1`). Spec
create two accounts via the UI, create a group via the API with real tokens, then:
sync **no cookie** no proof → 403 `PP_PROOF_REQUIRED`; commitment issue →
sync with token → 200 and group appears; same token repeated → 403. This
prove gates and disposable nature, not just unit tests with mocks.

---

## 43.5 Single version policy (replacement of `docs/38`)

`docs/38` so far contains a list of "what can be deleted" with three conditions
conservation. In an era without user data, the order is reversed:

1. Every old format reader path is **removed** unless there is a written reason
   can be verified today (not "maybe there will be an old device later").
2. Any duplicate author paths **removed**; only one format is written.
3. Each label `format beku` is removed and replaced with a property statement.
4. Every completed plan document is **deleted**, not saved as
   "reference".
5. Tests that lock out old behavior are rewritten, not weakened.

---

## 43.6 Infra multi-host

Phase F. The goal is not to add CPUs, but rather to ensure that **there is no single host
anyone who can answer two questions at once**: "who is this?" and "what is he
send/read?". One role per host is the easiest way to prove it, however
the cost of 10 hosts is not always worth it. Therefore the boundary is expressed as a class
data + co-location rules, then three tiers that obey those rules as much as possible
the budget can still be explained.

### 43.6.1 Kelas data

| Class | Contents | Process | If the host leaks |
|---|---|---|---|
| **I — identity + ciphertext** | session token, device id, conversation metadata, ciphertext, blind index | nginx, API, WSS relay (`nyx-relay`), Postgres, Redis | operators can link accounts with communication patterns (not message content) |
| **II — sealed contents** | encrypted bundle/attachment, KT snapshot archive | Cloudflare R2 (outside NYX host) | message content, only if the client key is also leaked |
| **III — blind** | encrypted frame, OHTTP envelope, PIR shard, KT commitment | WebTransport sidecar, coturn, OHTTP relay, PIR A/B, KT log, KT auditor | the operator looks at the network/index pattern, not the contents of |
| **IV — event-only** | counter/gauge without identification | Prometheus, Alertmanager, Grafana | operational patterns, not identities |

### 43.6.2 Co-location rules

This rule must be maintained when choosing a tier; hostname only
the consequences.

1. **Class I only on `core`.** Postgres and Redis must be on the same host with the API:
   both are called per request via plaintext loopback, and the Redis client on
   Rust sidecars don't have TLS (`redis` crate, `tokio-comp` features only).
2. **The WSS gateway is a separate process `nyx-relay`, but remains in `core`.**
   Relay looks at session identity (class I) and requires Redis/Postgres, so
   it should not move to `edge`. On one host, `nyx-relay` only hears on
   `127.0.0.1:4001` and ingress `/socket.io` are redirected to it. Relay hosts
   The physics itself is only feasible after Redis-over-WG and testing two real hosts.
3. **The OHTTP relay should not be on `core`.** The relay sees the client IP; API views contents
   requests. Combining the two returns exactly the desired correlation
   removed relay.
4. **Sidecar WT, coturn, and OHTTP relay can be one host `edge`.** All three are blind
   content; `edge` does not save DB, login session, or KT state.
5. **PIR A and PIR B on different hosts.** XOR-PIR is only private for both servers
   not colluding; one host = one operator that can read the index.
6. **KT auditor is not on the KT log host.** Auditor on the same host proves
   historical consistency, not independence (`docs/34` §34.6).
7. **Single process KT log** (LevelDB flock) — systemd, not pm2, and never has been
   two instances.
8. **Metrics not in `core`.** Exporter keeps loopback; Prometheus center + Grafana
   in host ops, and each host runs an **agent** that remote-writes to it
   (§10.1.2).
9. **All inter-host links via WireGuard.** No internal ports (Redis, KT,
   PIR, OHTTP gateway, remote-write) which is opened to the internet; host firewalls
   default-deny and only allow relevant WG peers.
10. **Public UDP parser not hosted DB/API.** QUIC/TURN internet facing;
    don't put it on a host that holds Postgres or log keys.

### 43.6.3 Three tiers

| Tiers | Host | Contents | Compromises that must be accepted | Estimated cost |
|---|---|---|---|---|
| **4 hosts** (saving) | `core`, `edge`, `kt`, `pir` | core: nginx+web+API+**nyx-relay**+PG+Redis; edge: WT+coturn+OHTTP; kt: KT+auditor+Prometheus log; pear: PIR A+B | auditor = host log (rule 6 violated); single-host PIR A/B (rule 5 violated); ops rides on host KT | $40–60/mo |
| **5 hosts** (recommended) | `core`, `edge`, `kt`, `pir-a`, `pir-b-ops` | core: nginx+web+API+**nyx-relay**+PG+Redis; edge: WT+coturn+OHTTP; kt: KT log+snapshot; pir-a: PIR A; pir-b-ops: PIR B+KT auditor+Prometheus/Grafana/Alertmanager | PIR B and auditor share a host (both class III, do not see each other's state); ops rides on host PIR B | $50–75/mo |
| **8–9 hosts** (maximum isolation) | `core`, `edge-wt`, `edge-ohttp`, `kt`, `auditor`, `pir-a`, `pir-b`, `ops` (+1 optional `relay` after Redis-over-WG tested) | each role one host; coturn joins `edge-wt`, OHTTP relay alone | cost and number of hosts to be patched; Separate physical relays have not been tested, so tier 5 keeps `nyx-relay` on `core` | $100–140/mo |

Cost figures using 2 vCPU / 4 GB units ≈ $10–15/month; it's not the price
certain providers. What determines the tier is not RAM, but rather the number of violations
rule §43.6.2 is still acceptable and written.

### 43.6.4 Tier 5-host + `core-b` (B2, recommended, used `docs/10`)

WG addresses are mesh plan `10.44.0.0/24` (one `/32` per host); public port
only those listed.

| Host | WG | Contents | Public port | Visible data |
|---|---|---|---|---|
| `core` | `10.44.0.1` | nginx (web + marketing), API + `nyx-relay` (`:4001` loopback), Postgres primary (Patroni), Redis | 443/tcp (via tunnel/nginx) | class I |
| `core-b` | `10.44.0.6` | nginx, API + relay kedua, Postgres synchronous standby (Patroni), Redis replica, etcd | 443/tcp (via tunnel/nginx) | class I |
| `edge` | `10.44.0.2` | sidecar WebTransport, coturn, relay OHTTP | 33333/udp, 3478 tcp+udp, 5349/tcp, rentang relay TURN | kelas III |
| `kt` | `10.44.0.3` | KT v2 log (`nyx-kt-query-v2`) + daily snapshot | none | class III (commitment) |
| `pir-a` | `10.44.0.4` | PIR A sidecar | none | class III (shard A) |
| `pir-b-ops` | `10.44.0.5` | PIR B sidecar, KT auditor, Prometheus central + Alertmanager + Grafana | none (UI ops via tunnel/SSH) | class III + class IV |

`core-b` exists because PostgreSQL HA alone is not service HA: if `core` dies,
the API/nginx/relay/Redis die with it. Patroni + etcd + PgBouncer/HAProxy and
pgBackRest config live in `ops/ha/`; failover/PITR drills in `scripts/ha/`.
The local sim mirrors the shape (`docker-compose.yml` services `postgres-b`,
`pgbouncer`, `server-b`) with plain streaming replication.

`deploy.yml` continues to build and maintain `core` (web, marketing, `nyx-api`,
and process `nyx-relay`); binary `nyx-sidecar` is also built, but in tier
5-host he installed operator at `edge`. `nyx-relay` uses loopback and is new
serves the client after `WSS_GATEWAY=relay` + ingress `/socket.io` is redirected to
`:4001`; The default `api` keeps single-process deployments alive. KT units, relays
OHTTP, and agent **and host ops observability**
(`nyx-prometheus-central`, `nyx-alertmanager`, `nyx-ntfy-relay`, `nyx-grafana`)
prepared operator from `ops/systemd/` (the `README.md` there covers the install
sequence).
`docs/10` §10.1.1 contains the link table and its firewall. WireGuard + Config
nftables per host is generated `scripts/mesh/gen.sh` from `scripts/mesh/hosts.tsv`
(address/public IP/public port) and `scripts/mesh/links.tsv` (link table) —
output in `build/mesh/<host>/`, installation remains manual. Single host deployment
(selfhost/VPS now) remains legit — it's the tier **4-host** equivalent of everything
the compromise written above, not the "correct production topology".

### 43.6.5 Limits that cannot be met by today's code

This is what makes the topology above **plan + unit**, not something that can
lit tonight:

- ✅ **WSS gateway can now be separated from API processes** (2026-11-29):
  `server/src/realtime/relay.ts` serves only `/socket.io` in `RELAY_PORT`
  (default 4001, loopback) and calls the same `attachWssGateway()` — table
  events are not copied, so the WSS fallback remains event-identical to the WT path
  (`relayGateway.test.ts` rejects local event list; WT-only gap list in
  `gatewayParity.test.ts` is now empty). `WSS_GATEWAY=relay` removed the gateway
  from `index.ts` (default `api` for self-host/dev/E2E); pm2 `nyx-relay` +
  ingress `/socket.io` (nginx/cloudflared) → 4001 is the cutover, metric
  ingress moves to exporter
  `:9466`. Urutan + rollback: `docs/10` §10.10.0. Alert `NyxRelayDown`
(`up{job="nyx-relay"}`, 10 minutes, three drill cases: on, on, and host
  without relay) already exists. **Current deployment: `core`, separate pm2 process**;
  ingress `/socket.io` must be moved to `:4001` before `WSS_GATEWAY=relay`.
  **Not yet**: separate physical relay host (requires Redis-over-WG) and test two hosts
  nyata.
- **Plaintext inter-host Redis.** Rust sidecar uses `redis` without TLS; WG the
  encrypt links, and `requirepass`/ACL + per-peer nftables that limit
  who can connect? The Node client also uses the usual `redis://`.
- **KT HTTP/gRPC plaintext** (`:8089` read, `:8088` write, `:8087` auditor). Safe
  only in loopback or above WG.
- **PIR plaintext** and flag `PIR_ALLOW_INSECURE_HTTP=1`. The flag is permissive
  (it allows any host); in production it should only light up if all `PIR_SERVERS`
  point at a WG address.
- **Loopback-only metrics exporter.** Multi-host therefore requires Prometheus agent
  per host + remote-write to host ops (§10.1.2), not direct scrape.
- **Relay OHTTP → gateway API** melewati WG; `OHTTP_GATEWAY_TARGET` non-loopback
requires that host be at `OHTTP_GATEWAY_TRUSTED_HOSTS`.

`docs/10` stops short of discussing `vm.swappiness`, `shared_buffers`, or the number of cores;
discussed are inter-host trust limits, loopback ports per exporter, and
fail-closed procedure when one host goes down.

---

## 43.7 Open items adopted from `docs/27`/`30`/`35`

| Items | Status | Source of life |
|---|---|---|
| MLS (WS-J) | gate 2027+, not yet started | §43.7 (this document) |
| Native push/background client (WS-K) | separate project | — |
| Observability (alert, dashboard, exporter) | partially completed | `docs/10` §10.12, `docs/41` |
| Residual WS-H: false-positive ASN/NAT, TPM/SE lock, vendor root | need field data | `docs/41` |
| KT `cmd/kt-client` interop + two auditors side by side | not yet | `docs/34` §34.6 |
| KT snapshot on VPS + proof of restore | covered drill | `docs/39` §39.5 |
| PIR two servers + sharding | finished | `docs/42`, `docs/41` §6.7 |

---

## 43.8 Phase and gate sequence

| Phase | Contents | Gate |
|---|---|---|
| **A** | docs: `docs/43` (this), `docs/38` rewritten, `27/30/35` deleted, `29/40` archived, `AGENTS.md` made invariant | `pnpm run check:status`, oxlint, CI green |
| **B** | local data: **SQLite-WASM/OPFS replaces Dexie** (§43.11), one schema no version chain, sealed DB lock | storage unit + contract, E2E auth + chat + group + backup + multi-tab |
| **C** | protocol: ABI-1 pin, `ktValue-1`, envelope v2/v3, optional `signingKeyV2`, SPQR v1 + kill switch, `KT_SERVER_URL` | unit + E2E KT live + SPQR + group era |
| **D** | at-rest one AAD format, remove `sealedLookupCandidates` + `scripts/reseal-at-rest.ts` | server unit, drill backup/restore |
| **E** | crypto: HPKE hybrid unit + anonymous E2E sync (**completed 2026-11-27**: `web/e2e/privacyPassSync.spec.ts`, stack `test:e2e:ohttp`) |
| **F** | infra: `docs/10` multi-host, systemd units per role, example topology | drill, `scripts/drill-alerts.sh` |

Each phase ends with `pnpm -r run build`, unit tests, oxlint, and green CI
(16/16 check on run `46276243239`, 2026-11-29).
Phases B and C touch the crypto path that E2E uses critically, so respectively
it took two full E2E rounds before it was declared complete.

Continuation phase (G–I) added November 16, 2026 as a result of analysis of §43.10–§43.12;
A–F remain as above.

| Phase | Contents | Gate |
|---|---|---|
| **G** | E2E: gate gap close (`mustPass` per spec), storage/multi-tab, offline/PWA, panic wipe, i18n 4 languages, client-version (§43.10) | core suite ≤ 12 min on PR, full on nightly |
| **H** | transport: WebTransport becomes main route (Safari 26.4 Baseline) (§43.12.2) | units + E2E `chrome` |
| **I** | MLS (OpenMLS WASM) was evaluated only after its PQ ciphersuite was standardized; until then SPQR remains (§43.12.3) | written decisions, not codes |

---

## 43.9 Which remains to be maintained

- Sealing at-rest (`ENC1:`) as **property** (key is never on disk
  in light form), not as frozen format.
- Padding trafik 8 KB.
- Encrypted `.nyxbak` backup (format may change, properties not).
- `SERVER_CAPABILITIES` as one negotiation source for two relays.
- KT monitors fail-closed and verdict per peer.
- LevelDB single-writer for KT logs.
- Metrics exporter loopback-only, event-only.

---

## 43.10 E2E analysis — current state, gaps, and plans

Measured November 16, 2026 from repo (not from memory): **21 spec files, 30 `test()`,
26 tests in the main suite** (a11y and PIR have their own config), 4 Playwright config,
and gate `required-tests.json` with `minTotal: 26`.

> **As of 2026-11-30:** 32 spec files (PWA/a11y/PIR/storage has its own config),
> `minTotal` **33** because `pwa.spec.ts` and the separate config suite are ignored
> in the main run; `mustPass` 18 (chromium) / 30 (chrome), including panic wipe, burner
> destroyed-after-reload, client version gate, and chunk boundary errors failed.
> PR running **core suite** (`web/e2e/core-specs.json`, 18 tests in 15 files)
> as two parallel shards, not the entire suite. As of 2026-11-27: 28 files
> specs, `minTotal` 29, `mustPass` 15/19. The figures in the bottom table are portraits
> November 16; life figures are in `docs/41` §6.5. The set of test titles is locked
> `web/e2e/required-tests.snapshot.json` (33/33 per project).

| Project / config | File | Test | Executed |
|---|---|---|---|
| `chromium` (PR) | 32 | 33 | core suite 15 files/18 tests, 2 shards (`test:e2e:core`); complete `test:e2e:full` |
| `chrome` (PR, WebTransport) | 32 | 33 | job `e2e-stack` (full suite, all services); job `e2e-chrome` runs a subset of `e2e/wt-specs.json` (sidecar + coturn) with gate mode core |
| `firefox` / `webkit` | 3 per engine | 5 | job `e2e-extras` since 2026-11-29 (**Firefox only**, auth + settings + fallback WT→WSS, production build) + nightly job `browsers` (Firefox + WebKit + a11y). WebKit: 2 passes + 2 skips reasoned on run `46276244195`; `transportFallback` has never run on CI because the commit has not been pushed |
| `a11y` | 1 | 5 | `playwright.a11y.config.ts` (no DB reset) |
| `pwa` | 1 | 1 | `playwright.pwa.config.ts` + nightly job `pwa` (build produksi) |
| `ohttp` | 2 | 2 | `playwright.ohttp.config.ts` (OHTTP hybrid + gate sync Privacy Pass) |
| `pir` | 1 | 1 | `playwright.pir.config.ts`, job `pir-e2e` in `drills.yml` |

Measured duration (run `43692225973`): chromium **19.5 min**, chrome **17.2 min**;
job budget 40/45 min. This means the suite is already taking up ~50% of the budget without one
even a new test.

### 43.10.1 The most dangerous gate gaps

`mustPass` only loads **12 tests (chromium)** and **15 tests (chrome)** out of 26 seconds
measured; as of 2026-11-24 to 14/17 from 27, as of 2026-11-27 to 15/19 from
29, as of 2026-11-28 to 18/22, and as of 2026-11-30 to **18/30 from 33**
(chrome only leaves `pqBenchThrottle` opt-in and photo burner R2).
`minTotal` keeps *count* and `mustPass` keeps identity, but only for
listed tests. Consequences to be aware of: tests outside of `mustPass` are allowed
changed to skip for an permitted reason — or replaced by another test
whose title is not checked — without gate failure. In chromium it covers
`chat`/`transport`/`regression` (they genuinely need WebTransport; headless chromium
does not have it), `spqr`/`pqV2`/`ohttp`/`call`/`ktLive` (optional infra), and
`pqBenchThrottle` (opt-in `NYX_PQ_THROTTLE=1`). Everyone has a valid reason to skip,
so it's not a violation — but it does mean **guaranteed layer gate 18 of 33
test** in chromium (chrome: 30 out of 33).

Two concrete consequences of reading the spec:

- ✅ `regression.spec.ts` "burner destroyed … after reload" has been executed
  real in project `chrome` (local, 2026-11-27: **1 passed**) and entered `mustPass`
  chrome. You can still skip the photo burner test because it requires R2; destroyed test no
  need R2, only sidecar.
- `pqBenchThrottle` intentionally opt-in; never put it in `mustPass`,
  just make sure it remains listed as an opt-in test in the documentation.

Improvement (Phase G, small and immediate):

1. **`mustPass` = all tests that have no reason to skip are valid in that project.**
   In chromium it still excludes `chat`/`transport`/`regression` (WT doesn't
   exists) and `pqBenchThrottle` (opt-in); in chrome only tests need R2/flag
   that is excluded, so the "destroyed after reload" burner test comes in.
2. ✅ **Test title snapshot** (2026-11-24): `web/e2e/required-tests.snapshot.json`
   contains `file::title` for **all** tests per project (27/27 chromium and
   chrome). Gate fails if the result set is different from the snapshot (missing test,
   new tests have not been registered, or one test has been replaced by another test), and writer
   `pnpm --filter nyx-web run test:e2e:snapshot` created it from
   `playwright test --list` without the need for a DB/sidecar.
3. ✅ **`mustPass` chrome** (2026-11-27): `regression.spec.ts` → "burner
conversation destroyed on host stays deleted after reload" is already registered and
   proven to pass in Chrome with sidecar. Do not add burner photo tests
   (requires R2) or `pqBenchThrottle` (opt-in).
4. ✅ **`minTotal` is no longer a free number** (2026-11-24): gate requires
   `minTotal` is equal to the number of snapshot entries, and snapshots are counted from
   suites that are actually registered — manual numbers can no longer deviate
   secretly (§6.5 `docs/41` once wrote 10/13 even though the manifest was 12/15).

### 43.10.2 Features that do not have E2E at all

| Areas | Proof in code | Risk | Priority |
|---|---|---|---|
| Panic password / wipe | ✅ `panic.spec.ts` (2026-11-27): set → normal logout → panic login → `installation_id` in vault **changed** (old vault deleted, not left) + panic hash is no longer verified + no open sessions. The assertion "DB `nyx-key-vault` does not exist" is deliberately NOT used: wipe ends with `location.replace('/')` and booting the login page creates that vault again, so the assertion races (passes locally, fails in CI). The spec found a real bug: the panic hash stored in SQLite was locked after logout, so verification was always `false`; Hashes now in bootstrap IDB vault + migration of old rows. **Intentional trade-off:** Argon2id verification records (salt + parameters + hash, not password) now live in IDB `nyx-key-vault` **without** at-rest seal, because verification must run before the vault opens; The hash cannot be used to log in (the server still verifies the password) and is also deleted by wipe. The old line path (SHA-256 without salt, comparison `===`) only lives until the migration is complete | security: "wipe" claim not tested end-to-end | **P0** |
| Multi-tab | ✅ `storage.spec.ts` (two tabs sharing OPFS) + `opfsApp.spec.ts` (2026-11-19) | two tabs write the same DB; with SQLite §43.11 this is precisely a new failure point | **P0** |
| Offline / PWA / send queue | ✅ queue: `offlineQueue.spec.ts` (2026-11-23); ✅ Production PWA: `pwa.spec.ts` (SW controls + offline login shell, `playwright.pwa.config.ts`, nightly job `pwa`) + budget bundle (`check:bundle-budget`, 6.22 MB baseline) | messages are lost when the network goes down, the stale SW rejects the group envelope | **P0** |
| Quota / storage full | ✅ `storageFull.ts` + unit test: detect `SQLITE_FULL`/quota, batch delete oldest 250 messages, leave newest 500, retry 4×; toast `common:storage_pruned` in 4 languages ​​| DB write failure without correct message; auto-prune keeps losing old history intentionally | P1 |
| i18n 4 languages ​​| `web/public/locales/{en,es,id,pt-BR}` | ✅ gate parity key is in `web/src/lib/__tests__/i18nLocaleParity.test.ts` (all namespaces must be identical across 4 languages); the translation itself remains manual | P1 |
| Story, link history | ✅ Story: `story.spec.ts` (2026-11-23); link history tested on `deviceLinking.spec.ts` only when R2 is available | silent regression; CI without R2 does not execute successful archive path | P1 |
| Burner regression | ✅ `regression.spec.ts` — “destroyed after reload” test passed in Chrome+sidecar and entered `mustPass` chrome; Photo test still skips without R2 | silent regression if the destroyed test is not run | **P0** |
| Push notifications | `usePushNotifications`, `pushSupport` | there is already a unit test gate; real path needs HTTPS + permissions | P2 |
| Client version gate | `ClientVersionRequiredPage` | ✅ `clientVersion.spec.ts` (2026-11-28): 426 `CLIENT_TOO_OLD` from login request displays full screen without continue button; 426 `CLIENT_VERSION_REQUIRED` can be closed and the form remains alive. The server does not need to actually reject — tested connection `api.ts` → store → overlay | P1 |
| Error boundary / chunk failed | `web/src/components/ErrorBoundary.tsx` | ✅ `errorBoundary.spec.ts` (2026-11-28): lazy page module blocked at network level (not an error injected via hook), recovery screen appears and URL does not change | P1 |

### 43.10.3 Suite plan (Phase G)

- ✅ **Broken two labels** (2026-11-28): `test:e2e:core` (15 files/18 tests in
  `web/e2e/core-specs.json`, all `mustPass` chromium + panic/offline/story)
  for PR, `test:e2e:full` for full suite. CI runs core as
  **two parallel shards** (`--shard=1/2` and `2/2`, `workers: 1` per shard) with
  DB respectively (`ci_db_shard1/2` via `NYX_E2E_DATABASE_URL`); report blob
  combined `playwright merge-reports`, then gate is run on the combined report
  with `--core`. Other stack steps (OPFS, PQ v2, OHTTP, scrape alert) move to
  job `e2e-extras` running in parallel. Job named
  `E2E (Playwright, Chromium)` still exists because it is a mandatory branch context
  protection — he is now the one who puts together the report and runs the gate.
  `storage.spec.ts` remains in its own config/step (stack without API), not in
  suite inti.
- **Fixture via API**, not UI: UI registration takes 20–40 sec per spec and
  The modal chain is the source of flake. Specs that don't test onboarding use helpers
  who creates an account via `POST /api/auth/register` then injects the result key
  Existing `registerUser`.
- **New spec required**: ✅ `storage.spec.ts` (two tabs; COOP/COEP + OPFS via
  `opfsApp.spec.ts`) and ✅ `offlineQueue.spec.ts` (offline queue,
  2026-11-23); ✅ a11y expanded to chat/privacy/modal story (2026-11-24),
  the Settings keys/sessions subpage, and the group flow create → info → Add
  Participant (2026-11-26). ✅ quota, PWA produksi, `panic.spec.ts`,
`clientVersion.spec.ts` (2026-11-28), and `errorBoundary.spec.ts` (chunk failed,
  2026-11-28) already exists. **`i18n.spec.ts` decided not created**: parity key
  in 4 languages it is locked `web/src/lib/__tests__/i18nLocaleParity.test.ts`, and
  translation remains manual — E2E language will only test the same text.
- ✅ **Flake metrics** (2026-11-28): `web/scripts/e2e-flake-summary.mjs` wrote
  `flake-summary.json`/`.md` (pass/flaky/fail/skip per project + test title
  flaky) and job `e2e` uploads it with `if: always()`. `quarantine.json`
  keep it blank: flake is seen as a trend, not hidden.
- ✅ **Firefox in PR** (2026-11-29): smoke `auth` + `settings` on build
  production runs on job `e2e-extras` (4/4 passes on run `46240877571`).
  Since `1e6cb578` config also contains `transportFallback` (5 tests), but results
  Those 5 tests aren't in CI yet because the commits haven't been pushed yet.
- **WebKit** (updated 2026-11-30): Playwright WebKit Linux in-memory context
  failed to create VFS OPFS (`sqlite3mc_vfs_create('opfs')`, rc 12) because
  `createSyncAccessHandle` inside the worker throws `UnknownError`. Profile on
  disk fix it: `web/e2e/helpers/engine.ts` put on
  `webkit.launchPersistentContext` when `NYX_PERSISTENT_CONTEXT=1` (nightly),
  and nightly `46276244195` (4 tests: auth + settings) running WebKit **2
pass + 2 reasonable skips** (44.7 sec registration and 5.6 sec login-failure pass;
Login successful and emergency eject still `SQLite worker timeout setelah 30000ms`
  — suspected exclusive OPFS handle between tabs, noted as a Safari risk
  open in docs/41 §7.1, not hidden). After `1e6cb578` (yet
  on push) config loads 5 tests including `transportFallback`; next night
  which will determine the outcome. The old "don't add skips in spec" note doesn't
  valid again since `de49a787`: skip only for project `webkit`, within reason
  written, and the same path remains tested in Firefox/Chromium.
- **WebTransport on non-Chromium engines** (probe 2026-11-29): Playwright WebKit
  26.6 **and** Firefox 155 does not provide `WebTransport` at all
  (`typeof WebTransport === 'undefined'`), so `transport.spec` on both engines
  always skip and "test webkit against the same sidecar" (§43.12.2) doesn't work
  proven via Playwright — all that can be proven there is the fallback path
  WSS (`transportFallback.spec.ts`). The real WT still belongs to project `chrome`
  (`e2e-chrome`, live sidecar).
- ✅ **E2E job composition** (2026-11-29): full suite `chrome` now belongs
`e2e-stack` (all services; context is mandatory), `e2e-chrome` is just a subset
  `web/e2e/wt-specs.json` with gate `--core --core-specs`, and core shard
  chromium remains a fast PR signal. Initial plan "full only at night"
  no longer applies to `chrome`.

---

## 43.11 Client storage: Dexie → SQLite-WASM on OPFS

### 43.11.1 Why Dexie is a growth limit

Current state: `web/src/lib/db.ts` 455 rows containing **16 schema versions**
(v1–v16) for **25 tables**, plus `keychainDb.ts` 1,002 rows and
`store/message.ts` 3,450 lines. All sorted/filtered columns are sealed
`ENC1:`, so the IndexedDB index is only useful for `conversationId` and
`orderBucketMs`; remainder `.filter()` = linear scan in memory. Nothing
aggregation, join, or full-text search — message search and conversation count
JavaScript works on arrays.

Documented limitation in Dexie itself: `filter()` runs above the line
index results, `bulkDelete` 100k rows ≈ 10 seconds, and query outside index
be scan ([#1170](https://github.com/dexie/Dexie.js/issues/1170),
[#1984](https://github.com/dexie/Dexie.js/issues/1984)). It's not a Dexie bug;
IndexedDB is not a query engine.

### 43.11.2 Compared options

| Options | Multi-tab | Custom header | Page encryption | Notes |
|---|---|---|---|---|
| Dexie (now) | yes | no | no (per-field `ENC1:`) | 16 versions, no SQL/FTS/aggregation |
| `@sqlite.org/sqlite-wasm` + VFS `opfs` | yes (with `SQLITE_BUSY`) | **COOP+COEP** (`SharedArrayBuffer`) | SQLite3MC / custom VFS | official from the SQLite project, worker-only |
| `sqlite-wasm` + `opfs-sahpool` | **no** (one connection) | no | same | fastest for batch, second tab failed to open |
| SQLocal (wrapper) | yes via VFS `opfs`, cross-tab event | COOP+COEP | same | worker + reactive + driver Drizzle/Kysely |
| PGlite | yes (IndexedDB) | no | no | Postgres-WASM, size and latency overload for 25 tables |

Sumber: [dokumentasi persistensi SQLite-WASM](https://sqlite.org/wasm/doc/trunk/persistence.md)
(OPFS worker-only, Safari 16.4+, perbedaan `opfs` vs `opfs-sahpool`),
[PowerSync, May 2026](https://powersync.com/blog/sqlite-persistence-on-the-web)
(wa-sqlite/SQLocal, SQLCipher doesn't have an official WASM build),
[Notion](https://www.notion.com/blog/how-we-sped-up-notion-in-the-browser-with-wasm-sqlite)
(one writer pattern), and [benchmark OPFS](https://opfs.dev/benchmarks)
(Safari has file-handle problems on some wrappers, not on sqlite-wasm).

### 43.11.3 Decisions

**Use `@sqlite.org/sqlite-wasm` on dedicated worker, VFS `opfs`, encryption
SQLite3 Multiple Ciphers (sqleet: ChaCha20-Poly1305 + HMAC), random 32 byte key
wrapped in `masterSeed` and lives only in worker memory.** Reason per choice:

1. **`opfs`, not `opfs-sahpool`**: NYX is actually used in some tabs, and
   `opfs-sahpool` refused the second connection. `opfs` requires COOP/COEP; it can
   added in nginx/Vite and does not conflict with existing strict CSP.
   The consequence should be tested: `Cross-Origin-Embedder-Policy: require-corp`
   requires `Cross-Origin-Resource-Policy` on cross-origin assets (avatar R2,
   media) — otherwise the image turns off. This is Phase B work, no surprise.
2. **SQLite3MC, not VFS crypto itself**: custom primitives means writing
   reset nonce, per-page integrity, and rollback — areas that are no-nos
   experiment. MIT's SQLite3MC, SQLCipher-4 format compatible, has WASM build,
   and adds ±25–35% time on WebKit acc
   [benchmark Evolu](https://www.evolu.dev/blog/evolu-builds-its-own-sqlite).
Fixed key one: `PRAGMA key = "x'…'"` before the first query.
3. **SQLocal as a wrapper?** Not right now. All that is needed is
   worker + query API; adding wrapper + ORM driver adds dependencies and
   layers that must be audited. Use `@sqlite.org/sqlite-wasm` directly with
   layer `web/src/lib/storage/` is of type; Drizzle/Kysely can be added later
   without changing the schema ([SQLocal](https://sqlocal.dev/guide/introduction)).

> **Implementation correction 2026-11-19.** `@sqlite.org/sqlite-wasm` does not load
> SQLite3MC; The runtime used is `@aztec-labs/sqlite3mc-wasm@6.0.0`,
> while the official package is only devDependency for types. What's more important:
> VFS `opfs` (and `opfs-sahpool`) **rejects** `PRAGMA key` with
> `Setting key failed. Encryption is not supported by the VFS.` Database
> Encryption must be opened via the registered wrapper
> `sqlite3mc_vfs_create('opfs', 0)`, namely VFS `multipleciphers-opfs`.
> The wrapper is what makes the file truly encrypted and a wrong key
> is rejected with `SQLITE_NOTADB`.

**Never silently fallback to `:memory:`** when OPFS is not available
(Safari < 16.4, private mode, storage blocked). In-memory DB that appears to work
then lost on reload is data loss disguised as a feature.
If `getDirectory()` fails: show status "local storage not available",
don't allow new sessions, and redirect to `.nyxbak`.

### 43.11.4 Schemes and behavior

- **One `this.version`** replaced by one idempotent `schema.sql` (`CREATE TABLE IF NOT EXISTS` + `PRAGMA user_version`). No data migration: dev sessions are allowed
  delete DB (postulate §43.1.5).
- **`messages`**: PK `(conversationId, orderKey)`; `orderKey` = `orderBucketMs`
which has existed; fixed sealed column `ENC1:` (property, not format — §43.9).
  FTS5 (`unicode61`, `content=''`) for local search; the contents of the FTS are inside
  The page is encrypted, so it doesn't add to at-rest leaks.
- **Keys & ratchets** remain in separate tables with `ENC1:` per value; don't
  move it to a plaintext column just because SQLite has a type.
- **Transaction**: one writer, `BEGIN IMMEDIATE` for write read first,
  `busy_timeout=5000`, `foreign_keys=ON`, `synchronous=FULL` for messages
  (durability is more important than 1 ms). **WAL not available on VFS OPFS**:
  `PRAGMA journal_mode=WAL` falls to `delete` (confirmed in Chromium), so
  do not claim WAL; rollback journal remains in use and `synchronous=FULL`
  still applies.
- **Cross tab**: SQLocal/SQLite does not send events; send `BroadcastChannel` its own `'nyx-db'` after commit, and other tabs use `liveQuery`. Test two
  tab in `storage.spec.ts`.
- **Backup `.nyxbak`**: `VACUUM INTO '/tmp/backup.db'` → read file → seal with
  existing envelope. Restore = open the decrypted file as a new DB.
  This deletes the entire table enumeration code in `BACKUP_TABLE_ORDER`.
- **Attachments** remain in OPFS (`opfsStorage.ts`, 500 MB, already encrypted); SQLite
  only stores metadata. Don't move large blobs to SQLite BLOBs.

### 43.11.5 Size and risks

- `sqlite3.wasm` ±1.3 MB (≈400 KB gzip). Workers load lazy on unlock; PWA
  precache is **required** to load it (`**/*.wasm`) so offline still works — costs
  This is paid once, not per message. Dexie + `dexie-react-hooks` (±50 KB)
  are gone.
- **Safari ITP**: all script-writable storage is deleted after 7 days without
  interaction, and browser quota ±60–80% disk (WebKit
  [kebijakan storage](https://webkit.org/blog/14403/updates-to-storage-policy)).
Therefore `navigator.storage.persist()` is called during onboarding (not
  silently), and `.nyxbak` remains the only cross-device guarantee.
- **Encryption ≠ anti-XSS**: key is in tab memory when unlocked; SQLite3MC only
  protect files on disk (stolen browser profile, profile backup). That's fixed
  worth it: now per-field ciphertext can also be read page code.

### 43.11.6 Work order (replaces §43.3.1)

| Step | Contents | Evidence |
|---|---|---|
| B1 | `web/src/lib/storage/` (interfaces `MessageStore`, `KeyStore`, `KvStore`) + SQLite worker + `schema.sql` + SQLite3MC | Contract units run against Dexie **and** SQLite |
| B2 | Move the readers (`store/message.ts`, `keychainDb.ts`, `contactStore.ts`, KT) to the interface; dual-write behind the DEV flag | E2E cores + `storage.spec.ts` |
| B3 | Remove Dexie, 16 version, `dexieMigration.test.ts`, `db.ts`; `BACKUP_TABLE_ORDER` replaced `VACUUM INTO` | `pnpm -r run build`, unit, full E2E 2× |

**Status 2026-11-19 — B1 completed; B2 core behind the flag.** The foundation of the contract is in
`web/src/lib/storage/`: `types.ts` (`KvStore`, `MessageStore`, `KeyStore`,
`SqlDriver`), `schema.ts` (skema idempoten `kvStore` + `messages`),
`sqliteStores.ts` (implementasi SQLite), `dexieStores.ts` (implementasi Dexie),
and `keyStore.ts` (binary key material above `KvStore`). Contract suite
(`__tests__/storesContract.test.ts`, 13 tests) performs the same operation on
Dexie and SQLite, including KeyStore, `getMany`, `listAll`, and cursor bytes
buckets; The SQLite side of the unit uses `node:sqlite` in-memory.

Real worker is at `sqlite.worker.ts` + `sqliteClient.ts`: 32 byte key
transferred to worker then zeroed after `PRAGMA key`, VFS opened via
`multipleciphers-opfs`, `batch` use one transaction `BEGIN IMMEDIATE`,
`busy_timeout=5000`, and RPC has a timeout of 30 seconds. Browser proof (dev and
production build preview): header file is not `SQLite format 3`, reopen
restore data, wrong key rejected `SQLITE_NOTADB`, `journal_mode=delete`,
`synchronous=2`.

Two closed Vite traps: (a) `@aztec-labs/sqlite3mc-wasm` **required**
is at `optimizeDeps.exclude`; otherwise, the OPFS proxy is looked for in `.vite/deps`
and VFS failed to mount — two `optimizeDeps` blocks in config briefly overlapped
override; (b) the production build does not emit `sqlite3-opfs-async-proxy.js`
(The URL is relative to the worker), so plugin `nyx-sqlite-opfs-proxy`
copy it to the current worker directory `closeBundle`.

**B2 (active only with `VITE_SQLITE_MESSAGES=1`).** `storage/dbKey.ts`
create a random 32 byte key, seal it `ENC1:` with masterSeed, and
saving it via `KeyStore` in raw IndexedDB `nyx-key-vault` (since
2026-11-20; previously `kvStore` Dexie — see B3 below) (key exists but fails to open
**not** replaced — better Dexie fallback than the old database looks
empty). `storage/sqliteMessages.ts` hydrates the entire Dexie line once
(marker `sqlite:messages:hydrated:v1`), then mirror every time you write/delete shadow
vault. Pembaca chat (`getMessagesByConversation`, `getMessage`,
`getMessagesForExport`) and search (`messageSearch`) reads SQLite when
available; mirror/read failure degrades the entire session to Dexie, doesn't it
presents partial data. Test `__tests__/sqliteMessages.test.ts` (2 tests,
`node:sqlite` + worker mock) lock hydration, mirror, read, delete, and close.

E2E `storage.spec.ts` runs on a separate stack (`playwright.storage.config.ts`, Vite :5274): two
tabs sharing OPFS database the same thing, the second tab reads the first tab's writing, then the
first tab reads the second tab says. This spec was deliberately set to `testIgnore` from the
default suite so that not considered to pass through Dexie fallback; run with `pnpm --filter nyx-web run test:e2e:storage`.

`e2e/opfsApp.spec.ts` closes the gap that the fixture cannot prove: with
`NYX_E2E_OPFS_APP=1` (which now only determines whether this spec is running),
spec register real account, check
`crossOriginIsolated` in `/login` and `/chat`, records requests/console requests
blocked COEP, then calls `readSqliteMessages` after the vault is unlocked.
This spec is run as a separate step in job `e2e`, not part of the suite
default.

The COOP/COEP header is now installed in `ops/nginx/nyx.conf` for app documents
(`location /`); `/uploads` already sent `Cross-Origin-Resource-Policy: cross-origin` from the API. Other cross-origin assets (R2 bucket, Turnstile, Google
Fonts) still have to send CORP/CORS — that's bucket/provider side configuration,
not nginx. Manually sync nginx to VPS (docs/10 §10.9).

**Completed 2026-11-19:** cross-tab notification `BroadcastChannel 'nyx-db'`
(`web/src/lib/dbBroadcast.ts`) is sent only after SQLite mirrors completely
write (`mirrorMessageRows`/`mirrorDeleteMessage`/`mirrorDeleteMessages`/
`mirrorDeleteConversation`/`mirrorClearMessages`; `withStore` returns
write status). Payload only local id:
`{type:'messages-changed', conversationId: string|null}`, `null` = unknown
scope (delete per ID / clear). The subscribers at `App.tsx` are refreshing
`loadConversations()` and reloads the currently open conversation message
(`/chat/<id>` of `window.location`, not Router hook) only when id matches or
`null`. Proof: `web/src/lib/__tests__/dbBroadcast.test.ts` (3 tests), web suite
141 files/1140 tests, E2E `storage.spec.ts` two tabs 1 pass (22.7 s), E2E
`opfsApp.spec.ts` 1 lulus (1,3 m).

**Completed 11-19-2026:** type keychain moved along. `storage/sqliteMessages.ts`
exported `openSqliteKeyStore()` which uses the SAME client and database
with message (`/nyx-messages.sqlite3`, one worker, one WAL) and returns
`null` if `VITE_SQLITE_MESSAGES` is off, OPFS/key is not available, or store
has been degraded. `keychainDb.ts` uses KeyStore for five key groups
hot — `sessionKeys`, `groupKeys`, `ratchetSessions` (active + FIFO archive 3
slot), `skippedKeys`, `groupSkippedKeys` — with prefixes `sess:`, `gkey:`,
`ratchet:`, `skip:`, `gskip:` (one KeyStore holds all five), while
other tables (preKeys, identityKeys, pendingHeaders, messageKeys, storyKeys,
groupSender/ReceiverStates, pqDrSessions, offlineQueue) remains Dexie. Import
the storage module is DYNAMIC due to the static chain `keychainDb → storage/sqliteMessages → storage/dbKey → keychainDb` is a cycle (key
SQLite database sealed with masterSeed from `keychainDb`). Old semantics
maintained exactly: newest session key = largest key name, ratchet archive
FIFO 3 slots, cap 200 per prefix for skipped key (last `_<n>` order),
`groupSkippedKeys` searches for exact → without `keyId` → suffix `_n` when
`senderDeviceKey` is empty, and an account wipe (`clearAllKeys`) empties all five
prefix before the client is closed. Proof: `__tests__/keychainSqlite.test.ts` (5 tests;
Dexie is mocked to THROW if the KeyStore path touches it) plus web suite
full and E2E storage/opfsApp.

**Completed 2026-11-20:** `contactStore` using `openSqliteKvStore()` (database
Same SQLite, key `contacts:<userId>`) when `VITE_SQLITE_MESSAGES=1`.
Hydrate Dexie only once via marker `meta:contacts:hydrated:v1`; if SQLite
already contains contacts, older copies of Dexie do not overwrite. CRUD, restore
bundle, and wipe use the same backend; SQLite failure goes to Dexie.
`contactStoreSqlite.test.ts` (1 test) locks this path with the Dexie
threw it on purpose. `opfsApp.spec.ts` also writes contacts via contactStore,
ensure row `contacts:` exists in SQLite, reload the page, then read
contact again. Additional proof: `contactStore.test.ts` 33 tests passed together
typecheck; the full web suite was not completed within the 300 second time limit.

**Completed 2026-11-20:** state KT (`ktMonitoring`, `ktGossip`, `ktConfig`)
using the same `KvStore` SQLite via the helper `storage/ktKv.ts` (prefix
`kt:mon:`, `kt:gossip:`, `kt:config:`) and one-time hydration markers from Dexie.
`privacyStatus` reads raw rows via `listKtMonitoringRows()`, no
live Dexie tables. SQLite failure returns to Dexie. Proof:
`ktStateSqlite.test.ts` (3 tests; Dexie made throw), old KT suite 45 tests,
and `opfsApp.spec.ts` writes/reads monitoring, pins, and gossip after reloading.

**End 2026-11-20:** residual keychain table moved to same `KeyStore`:
`preKeys` (`pre:`, base64 stored key bytes in JSON), `identityKeys`
(`id:`), `pendingHeaders` (`ph:`), `messageKeys` (`mk:`, byte mentah),
`groupSenderStates` (`gs:`), `groupReceiverStates` (`gr:`),
`groupCachedParticipants` (`gcp:`), and `pqDrSessionsV2` (`pq:`, fill in `state`
remains sealed by `shadowVaultDb`). Group deletion/archive, identity rotation,
restore backup, and clean receiver state on `PROTOCOL_RESET` using
same keychain helper, so there's no more Dexie writing on that line at the moment
active flag. `wipeKeychainKeys` clears all prefixes. Proof:
`keychainResidualSqlite.test.ts` (6 tests; Dexie is made to throw) plus round-trip
`opfsApp.spec.ts` after reload for prekey, message key, and peer pin.

**Completed 2026-11-20:** remaining four tables (`conversations`, `profileCache`,
`storyKeys`, `offlineQueue`) uses logical line adapter `storage/appStorage.ts`
in `KvStore` SQLite (prefixes `conversation:`, `profile:`, `story:`, `offline:`),
with Dexie fallback when the flag is off. `shadowVaultDb`, profile store, offline
queue, wipe, and at-rest migration use that adapter. Proof:
`appStorageSqlite.test.ts` (3 tests; Dexie is made to throw) and `opfsApp.spec.ts`
write/read all four tables after reload.

**Completed 2026-11-20 — SQLite-aware backup:** `.nyxbak` now carries three
dump tables (`sqliteMeta`, `sqliteKv`, `sqliteMessages`) when SQLite is active, and
**doesn't** read the 19 Dexie tables that have already been migrated. The frame still wears
AEAD backup; SQLite database key is in `sqliteMeta` so restore is possible
opens a new DB before the vault opens. Restore validates keys/rows,
deletes old OPFS files, writes SQLite first, then **no** writes
`kvStore` to Dexie when SQLite dump exists (the rows are restored via `sqliteKv`).
If the runtime does not have the SQLite Worker/flag, restore fails
before touching Dexie — not writing to the wrong backend. Proof:
`opfsApp.spec.ts` reads the dump, restores it, then confirms the application line
still legible; `backupRestore.test.ts` locks table selection.

**Completed 2026-11-20 — `kvStore` moved to SQLite:** fourteen users
(KT identity, group admin token, SPQR state + era archive, Privacy
Pass, group epoch, fingerprint verification, installation ID, auto-unlock, retry
history) now through one door `lib/storage/appKv.ts`; there is no Dexie fallback.
*(Correction 2026-11-27: panic hash **no** longer user `kvStore` — verify
panic must run before the vault/SQLite opens, so the record moves to the vault
IDB `nyx-key-vault`, lihat §43.10.2.)*
SQLite is always on and there is no hydration: this build is pre-launch, so row
The old Dexie was intentionally not copied. `KvStore.deleteByPrefix` replaces
Dexie's `where('key').startsWith()` (used `clearSpqrStates`), and
`clearAllKeys` empties kv **before** SQLite worker closes. Proof:
`appKv.test.ts` (SQLite delegation + error without fallback) and green related suites.

**B3 step 1 completed 2026-11-20 — Dexie free DB lock.** `storage/idbKv.ts`
is `KvStore` over raw IndexedDB (`nyx-key-vault`); `dbKey` wears it,
so the key no longer depends on the database that you want to delete. Restore now
wrote the key from the archive to that vault (`persistSqliteMessagesKey`) — previously
the restored key is never saved so the next reload opens the DB
new with the wrong device key. Wipe/panic deletes the vault through
`clearSqliteMessagesKey`. Proof: `idbKv.test.ts` (3 tests, `fake-indexeddb`) +
suite storage/backup hijau.

**SQLite-free vault bootstrap (2026-11-21).** Putting encrypted private keys
and the installation ID in SQLite makes the boot hang: the SQLite key is sealed
masterSeed, masterSeed comes from encrypted keys, and encrypted keys are in
in SQLite. Both (and installation ID, a public identifier) move to
`nyx-key-vault`; `getMasterSeedIfUnlocked` stopped before reading key storage
when auto-unlock is not available. SQLite key remains sealed `ENC1:` masterSeed.
Proof: `bootstrapStorage.test.ts` (2 tests, `appKv` made throw) and E2E
`opfsApp.spec.ts` passes `/register` without spinner.

**Follow-up 2026-11-21 — per-table fallback removed from production.**
`appKv`, `appStorage` (conversations/profile/story/offline), contactStore, and
three state KT no longer reads or writes Dexie in production; `sqliteMessages`
also no longer hydrating messages from Dexie. `VITE_SQLITE_MESSAGES` no
read again — SQLite is always the backend, and a failure to open it is thrown
to the caller. The old hydration marker (`sqlite:*:hydrated:v1`) remains in name only
key. Proof: `appStorageSqlite.test.ts`, `appKv.test.ts`,
`contactStoreSqlite.test.ts`, `ktStateSqlite.test.ts`, `sqliteMessages.test.ts`,
and E2E `opfsApp.spec.ts`.

**Seam test (2026-11-21).** The jsdom test doesn't have Worker/OPFS, so the module
previously tested via fake `db` using `web/src/lib/storage/testFallback.ts`:
only when `MODE === 'test'` and only after `openSqlite*` fails, `appKv`,
`appStorage`, `contactStore`, `keychainDb`, `ktKv`, and ShadowVault readers
using a Dexie adapter. Production/dev builds remain fail-closed. With this seam
full suite **150 files / 1168 green tests**. This is not a replacement for store injection:
when the test has fake SQLite, the fallback `testFallback.ts` should be removed.

**P1a — dual-write messages removed (2026-11-21).** `shadowVault` now uses one
backend for messages: `writeMessageRows`, `deleteMessageRow`,
`deleteConversationMessageRows`, `exportDatabase`, `importDatabase`,
`normalizeOrderIndex`, `migrateAtRestSealing`, and cleanup are all expired
writing to SQLite in production. Dexie is only used if `openSqlite*` fails in
`MODE=test`; no more `bulkPut` SQLite + Dexie for the same row.
Getter `shadowVault.messages` persists as a test/compatibility read fallback,
not a production write line.

**P1b — migrasi at-rest keychain SQLite (2026-11-21).**
`migrateKeychainAtRestEncryption` now reads and writes prefixes `gs:`/`gr:`/`gskip:`
via KeyStore SQLite; the Dexie branch is only left for jsdom test fallback.
`keychainMigrationSqlite.test.ts` forces all Dexie table access throws,
verify CK/initialCK/skippedKeys to `ENC1:`, and prove migration
idempotent. This test also caught a realm bug: `TEXT_ENCODER.encode()` should
normalized with `Uint8Array.from(...)` before entering KeyStore.

**P1c — Dexie keychain branch revoked (2026-11-21).** `sqliteKeys()` always returns
`KeyStore` (SQLite production; jsdom test uses `createDexieKvStore(db)`), so the
entire CRUD keychain — session, group key, ratchet + archive, skipped key, prekey,
identity, pending header, message key, PQ-DR, participant cache, and at-rest migration
— running on a single path without `if (keys)`/`else db`. `keychainDb.ts` dropped from
1,570 to 1,253 lines. `clearAllKeys` intentionally KEEPS the Dexie table of old type:
device empty an upgrade from a pre-SQLite client should not leave any locks after a
wipe, and the table just disappeared along with `db.ts` in B3. Proof: 22 tests in five
files keychain/shadowVault (including `shadowVaultDelete` which now checks prefix
`ratchet:`/`gs:`/`gr:`/`gskip:` in `db.kvStore`), web suite 150 files/1168 tests, `tsc --noEmit` 0, oxlint 0 error.

**P2 — at-rest migration no longer writes Dexie (2026-11-21).**
The block `db.contacts` in `migrateAtRestSealing` (`shadowVaultDb.ts`) is removed:
`conversations`/`profileCache` is past `appStorage` (KvStore SQLite), and
`ContactRow.updatedAt` does not need to be migrated because the contacts are saved as
one record in KvStore and `saveContactRecord` seals `updatedAt` when writing
(no Dexie hydration → old line in Dexie not read which production code
anyway). The `shadowVaultOrderIndex` test locks a new invariant: the migration result `2`
(messages + conversations), Dexie's contact line is left as is as a keeper
that the migration should not write Dexie again, and the second round of `0`.

**B3 completed 2026-11-22 (P6/P7):** `db.ts` removed. The last remaining — benchmarks
`devicePipelineBench` which still measures IndexedDB/Dexie — revoked 11-2026-29
(the storage part measures the backend that the application is no longer written to), then
`dexie` dependency removed. Remainder: (a) `VACUUM INTO`
not portable in WASM workers, so backups remain via SQL dump.

**P3 — OPFS header is always active on dev (2026-11-21).** B3 revoke path Dexie
backup, so the VFS `opfs` that failed to mount (`sqlite3mc_vfs_create` rc 12
without cross-origin isolation) makes the app not work the same once, not
degrade. That regression goes into `main` without being seen because default E2E
suite runs without COOP/COEP: run `8f882c06`, `7f9ee131`, `13803ae0`, and
`ba6bce64` are all `cancelled` in job E2E (timeout 40/45 minutes, each spec
failed ~3 minutes), last green `0de3794f` (2026-11-19). `web/vite.config.ts` now
always sets `Cross-Origin-Opener-Policy: same-origin` +
`Cross-Origin-Embedder-Policy: require-corp` (same as `ops/nginx/nyx.conf`), and
`playwright.config.ts` / `playwright.storage.config.ts` no longer sets either
`NYX_SQLITE_OPFS` or `VITE_SQLITE_MESSAGES` (both remaining dead). Proof:
`auth.spec` register 1.1 m (previously 3.2 m timeout), `backupRestore.spec` 1.4
m, `chat.spec` 2.9 m — all three passes without additional environment variables.

**P4 — SQLite test seam per file (2026-11-22).** After Dexie was unplugged from
`keychainDb`, `appKv`, `appStorage`, contact, and state KT, jsdom suite no
may no longer rely on Dexie tables as a backend. Mock experiments
`sqliteClient` globally in `SetupTests.ts` creates 16 other test files as well
switched backends (messages still in Dexie) and 69 tests failed; the harness was thrown away.
Instead each suite mocks its own seam:
`storage/sqliteMessages` (`openSqliteKvStore`/`openSqliteKeyStore`) for
keychain, contacts, SPQR, Privacy Pass, and KT; `storage/appStorage` for
conversation/profile. `contactStore` uses a static import to the seam because it is an import
dynamic inside `Promise.all` is not always exposed to mock Vitest. Web suites
returned 150 files / 1168 tests, and `nodeSqliteTestDriver.ts` was deleted because
there are no users.


**P5 — row type moved, keychain removed from Dexie (2026-11-22).** Row shape
domain (`DecryptedMessageRecord`, `PqDrSessionRecord`, `ConversationRecord`,
`ProfileCacheRecord`, `ContactRow`, `KtMonitoringRecord`, `KtConfigRow`, row
keychain) move from `lib/db.ts` to `lib/storage/types.ts`; `keychainDb` no
longer imports `db` at all — `clearAllKeys` only cleans up SQLite and the
appStorage table, `closeDatabaseConnection` only closes the worker. The remaining
`db.ts` users are the message paths: `shadowVaultDb` (runtime), `backupRestore`, and
`dexieMigration.test.ts`.

**P6 — `db.ts` removed, SQLite-only message path (2026-11-22).** `shadowVaultDb`
no longer read/write Dexie: read/write/delete messages directly to
`storage/sqliteMessages`, `messages` getters (Dexie tables) are deleted, and
`backupRestore.liveBackupStore` only reads SQLite dumps (`sqliteMeta`,
`sqliteKv`, `sqliteMessages`) — non-SQLite tables already live in `sqliteKv`.
Test message path using `__tests__/helpers/memoryMessageModule.ts` as
replacement seam, `dexieMigration.test.ts` replaced by
`storage/__tests__/schema.test.ts` (SQLite schema invariant), and `db.ts`+
`testFallback.ts` deleted. Dexie was left only in the benchmark
`devicePipelineBench`; that section was also repealed 11-2026-29 (see note B3
above).

**P7 — Dexie remnants and old archives (2026-11-22).** Oracle contracts
`storage/dexieStores.ts` deleted; `storesContract.test.ts` is now running
contracts only against SQLite. Helper off `needsDexieRead`/`isSqliteBackupTable`
(including its `SQLITE_*` set) is stripped from `backupRestore.ts`. Adapter
`readTablesFromDexie`/`writeTablesToDexie` was retained because
`web/scripts/client-restore-drill.ts` still uses it to act
pre-SQLite devices; both were removed in P8 after drill moved to SQLite.
Restore `liveBackupStore` rejects archives without `sqliteMeta`/SQLite lines
(`assertRestorableBackupTables`): archive of previous pre-SQLite clients
"succeeded" without recovering anything. `dexie` is still a dependency for the benchmark
Lazy loaded IndexedDB on `/bench/pq` — until the benchmark was unplugged
2026-11-29 with dependencies.

**P8 — client drill using production line (2026-11-23).**
`web/scripts/client-restore-drill.ts` no longer fakes the Dexie:device table
opened with `initializeStorageSchema` + `createSqliteKvStore`/
`createSqliteMessageStore` above driver `node:sqlite`
(`web/scripts/lib/nodeSqliteDriver.ts`, `:memory:`), then exported/restored
via `createFramedBackup`/`openFramedBackupWithPhrase` +
`assertRestorableBackupTables` which is the same as production. Because of that
`BackupDexieLike`/`readTablesFromDexie`/`writeTablesToDexie` deleted along with tests
adapter, and drill coverage goes up to 23 tables (`sqliteMeta`/`sqliteKv`/
`sqliteMessages` also contains). Proof: `bash scripts/client-restore-drill.sh`
exit 0 — dump → temporary cluster → fixture → archive → restore, contents identical,
negative control (incorrect phrase, 1 byte corrupted) is rejected without writing the line.
---

## 43.12 Other technology recommendations (by decision)

### 43.12.1 Decision summary

| Areas | Now | Recommendation | Reason |
|---|---|---|---|
| Transport | WebTransport + WSS | **WT mainline**, WSS fallback maintained | Safari 26.4 (Mar 2026) brings WT → Baseline; WSS is still necessary for networks that block UDP/HTTP3 |
| OHTTP HPKE | P-256 (classic) | **hybrid X-Wing completed 2026-11-27**, dual-suite via `Accept` | classic RFC 9458; HPKE PQ draft is already running on `hpke-rs`/Divvi Up. New clients requested the X-Wing, old clients remained the P-256; do not send PQ-only before the gateway advertises it |
| Group | SPQR custom braid | **still SPQR**, MLS postponed | OpenMLS WASM exists (`js` feature), but its ciphersuite is X25519/P-256 — violates §43.1.3 |
| PIR | XOR-PIR 2 servers | **fixed**, SimplePIR benchmark when directory grows | XOR-PIR without hint; SimplePIR requires a hint of 121 MB/1 GB DB; ZipPIR 2026 without client storage |
| Blind signature | Blind RSA (deleted) | **don't adopt the PQ blind signature yet** | BRaccoon 2026: 28 KB sig, 847 KB transcript, 2 rounds; MSIS 4.7 KB still preprint |
| Local search | JS filters | **FTS5** in encrypted DB | aggregation & FTS inside SQLite, not array |
| State UI | Zustand + full array | SQLite query + page window | `store/message.ts` 3,450 lines is a symptom of storing the entire history in memory |

### 43.12.2 WebTransport is Baseline

Safari 26.4 (March 24, 2026) enables `WebTransport` by default, and MDN marking it **Baseline 2026**
([WebKit](https://webkit.org/blog/17862/webkit-features-for-safari-26-4),
[MDN](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport)). Consequences for NYX: Rust
sidecar is no longer a "Chromium only" path. Three properties are must be maintained, and the status as
of 2026-11-29:

- **WT failed → WSS without message loss**: ✅ two-layer locked. Units
`web/src/lib/__tests__/transportQueueSwitch.test.ts` proves `connectWss()` move queue
WT (`drainWtQueueToWss()`) **before** guard and discard `START_HANDSHAKE` (WT-only);
E2E `web/e2e/transportFallback.spec.ts` (config `playwright.browsers.config.ts`,
`VITE_TRANSPORT_URL` are directed to the endpoint dies so that the failed path is
actually executed) proves the fallback log appears, two messages reach the peer, and
mode `wss` remains in use for the messages second.
- **Single source negotiation capability**: `SERVER_CAPABILITIES` in
  `packages/shared` read both relays (HELLO sidecar WT and answer
  `handshake.auth.capabilities` gateway socket.io); there is no second list.
- **Test `chrome` and `webkit` against the same sidecar**: ❌ not yet possible
  via Playwright. 2026-11-29 Probe proves Playwright WebKit 26.6 **and**
  Firefox 155 does not provide `WebTransport` (`typeof WebTransport === 'undefined'`), so `transport.spec` always skips there and that can
  proven only WSS fallback. Real test engine (Safari) requires an outside browser
  Playwright — doesn't exist yet, and `transport` is therefore not `mustPass` in WebKit.

Implementation note: Safari uses the older WebTransport wire format in
several versions and it has failed before `ready` against non-standard servers
([interop report](https://github.com/WilliamSmithEdward/embedio-neo/issues/525));
therefore real engine testing remains a requirement before considering the WT universal.

### 43.12.3 MLS: postpone, do not interfere

OpenMLS 0.9.x can be compiled to WASM (`js` feature) and has a `mls-ts` facade
([OpenMLS](https://book.openmls.tech/user_manual/wasm.html), [mls-ts](https://mls4rn.dev/)).
But all supported ciphersuites are X25519/P-256 + AES-GCM/ChaCha20 —
classic, without ML-KEM. Adopting it now means adding a classic-only protocol,
reverse of §43.1.3. Decision: **wait for PQ MLS ciphersuite** (IETF draft),
then evaluate OpenMLS; until then SPQR remains and the v1 header is discarded (§43.3.2).

### 43.12.4 OHTTP: hybrid HPKE, dual-suite

OHTTP (RFC 9458) uses HPKE; PQ implementation is already available as a draft: `hpke-rs` in
libcrux and the Divvi Up gateway already advertise a hybrid suite ([CE
Labs](https://celabs.eu/blog/pq-hpke), [Divvi Up](https://divviup.org/blog/pq-secure)).
**Implemented 11-27-2026.** Gateway advertises **two** suites: collection P-256 remains at
`GET /api/ohttp/config`, while the new client sends `Accept: application/ohttp-keys+xwing`
and receive the X-Wing collection (key id 3/4). Request remains one envelope; `enc` 1120
bytes and public key 1216 bytes determined from `kemId` (0x647a), not 65 fixed bytes.
Libraries: `@hpke/hybridkem-x-wing` (hpke-js), not a hand implementation.

Rollout and failure:
- the old client didn't send `Accept`, so it never received that config
cannot be parsed;
- new clients request hybrid first and fall to P-256 only when gateway
  doesn't have an X-Wing slot yet;
- hybrid pins are kept separate (`nyx_ohttp_hybrid_pin_v1`); if it's a hybrid key
  once pinned then disappeared from config, the client **rejects** it (`OHTTP_HYBRID_REMOVED`)
  instead of silently downgrading;
- operator fills `OHTTP_XWING_PRIVATE_KEY`/`OHTTP_XWING_PUBLIC_KEY` together;
  `OHTTP_XWING_NEXT_*` for rotation. Deleting a hybrid slot is a rollback
  requires client pin reset — don't do it without a plan.

Cross-verification is in place, and two-suite E2E is already running. Vector
`server/tests/fixtures/hpke-xwing-ohttp.json` is created by the implementation
**independent** `hpke` Rust 0.15.2 (`tools/hpke-xwing-vector`), not `@hpke/*`:
Encapsulated Request X-Wing + AES-256-GCM from Rust decapsulated by
`decapsulateOhttpRequest` in `server/tests/ohttp.test.ts`, including comparison
Binary HTTP plaintext byte-by-byte. The reverse direction was also tested: TS client
encapsulates with `ekm` 64 bytes fixed and the body must be identical
byte-by-byte with Rust fixture; Rust test opens the fixture through
`setup_receiver` (`cargo test --locked --manifest-path tools/hpke-xwing-vector/Cargo.toml`).
Deterministic regeneration:
`cargo run --quiet --manifest-path tools/hpke-xwing-vector/Cargo.toml > server/tests/fixtures/hpke-xwing-ohttp.json`.

E2E `web/e2e/ohttp.spec.ts` (stack `pnpm --filter nyx-web run test:e2e:ohttp`)
now fill the X-Wing slots and prove the client sends
`Accept: application/ohttp-keys+xwing`, uses hybrid pins
(`nyx_ohttp_hybrid_pin_v1`), and **doesn't** fall to pin P-256. KEM codepoint
still IANA draft (0x647a); don't claim standardization, and don't delete it
hybrid slot without client pin reset plan.

### 43.12.5 Blind RSA: replacement in §43.4.1 completed 2026-11-27

Research status 2026: BRaccoon is the first blind signature lattice
concurrently secure with identical signatures (28 KB, 847 KB transcript, 2 rounds)
([ePrint 2026/1084](https://eprint.iacr.org/2026/1084)); MSIS version 4.7 KB still
preprint ([2026/1690](https://eprint.iacr.org/2026/1690)). Both are not enough
ripe for production. Decision §43.4.1 (random token from client, server only
save HMAC commits, anonymity from OHTTP) fixed: **replaced mechanism,
not the primitive**. Add one condition: 256-bit token of `crypto.getRandomValues`,
not the KDF result of the identity.

### 43.12.6 PIR: maintain XOR-PIR, set up alternate benchmarks

SimplePIR achieves 10 GB/s/core but requires a hint of 121 MB for a 1 GB DB
([USENIX 2023](https://www.usenix.org/system/files/usenixsecurity23-henzinger.pdf));
ZipPIR 2026 achieves >2 GB/s without client hints
([USENIX 2026](https://www.usenix.org/system/files/usenixsecurity26-mahdavi.pdf)).
The NYX directory is much smaller than 1 GB (100K users × ~200 B ≈ 20 MB),
so the SimplePIR hint will be small — but there will still be an initial download and
preprocessing. XOR-PIR two servers remains the correct choice because it does not store hints
anything on the client and has been proven to be 2.5 ms p50 (§6.7).

**Status 2026-11-29 — `scripts/bench/pir-variants.mjs` intentionally not created.**
There is no SimplePIR/ZipPIR implementation in the repo or vendor dependencies;
scripts that "compare" without implementation will just print the model numbers,
not a measurement, and that's worse than no script. Conditions for order
the script is worth writing: (a) `PIR_ENABLED` fires in one deployment with
round-trip proof (§43.15.4), (b) one in-vendor comparator implementation and
audited like other Signal vendors, (c) the directory is well above its current size
(100K users × ~200 B ≈ 20 MB). Until then XOR-PIR remains and nothing
replacement; `scripts/bench/pir-query.mjs` remains the lane performance gate
produksi.

### 43.12.7 Domain produksi

As of November 16, 2026 13:59 UTC, `nyx-app.my.id`, `app.nyx-app.my.id`, and
`api.nyx-app.my.id` answered **HTTP 502 from Cloudflare** (DNS to `2606:4700:*`,
`server: cloudflare`, `retry-after: 60`). This means the edge is alive but the origin/tunnel is
off — consistent with the service being intentionally turned off. Before service
turned on again: `deploy.yml` (manual) → check `/health` API → `/api/system/status`
→ sidecar → KT → PIR. Don't think of 502 as a DNS problem.

---

## 43.13 Which is not changed by this document

- Primitives and properties in §43.9 (8 KB padding, `ENC1:` as property,
  `SERVER_CAPABILITIES`, KT fail-closed, LevelDB single-writer).
- Wire format SPQR v2, group header v4, and envelope `base64url(nonce||ct)` up
  the replacement phase is completely completed and tested across implementations.
- Gate CI 16/16 and branch protection 15 context; the new phase adds jobs, right?
  change the name of the job that is required.

## 43.14 Measures of success

| Phase | Metrics that must be measurable |
|---|---|
| B | single DB ≤ 2 MB wasm; reload 1,000 messages < 50 ms; without chain version; `storage.spec` green |
| G | PR core suite ≤ 12 min; 0 non-optional tests beyond `mustPass`; 4 new green specs |
| H | OHTTP dual-suite accepted gateway; WT failed → WSS without missing messages |
| I | written MLS decision with date and reason, not "later" |
| J | 0 "half installed" features in §43.15; 0 default flags-off without documentation + tests; single env template |
| K | 0 full-precision non-ordering time columns (scheme test); 0 URL/filename containing userId; payload push without conversation id |
| L | 0 tenant/B2B/embed references remaining in code, schema, locale, and marketing; `/api/engine` answered 404 |

---

## 43.15 Audit half-finished implementations and dead features

Checked November 16, 2026 with repeatable method: `rg` for
`TODO|FIXME|HACK|XXX` (without `vendor/`, `dist/`, `docs/`), all
`process.env.*` in `server/src` and `import.meta.env.*` in `web/src`, register
routes that are actually mounted in `server/src/app.ts`, the importer of each file
`web/src/lib/*` (including `React.lazy`/dynamic import), and E2E spec mapping.
The result is two **different** classes of problems: (a) features whose code is intact but
accidentally turned off because it needed infra/keys, and (b) really half features.
Both should be visible, as the unregistered "default off" changes
to "never tested" within a few weeks.

### 43.15.1 Features intact but default is OFF

All rows below are **connected end-to-end** (server, client, metrics). What is
missing is just the operator configuration — so don't write any new code before
this part is powered on and tested.

| Features | Default flags | What must be present to turn on | Risk if switched on without sequence |
|---|---|---|---|
| PIR two servers | `PIR_ENABLED` is empty; client `VITE_PIR_ENABLED` is empty | 2 sidecar roles a/b, `PIR_SERVERS`, `PIR_MANIFEST_KEYS`, `PIR_SIGNING_KEYS`, `PIR_SHARD_DIR`, `PIR_ADMIN_TOKEN`; clients need OHTTP + OPRF | **Empty index**: `oprfIndex` is only written when `PIR_OPRF_ENABLED=1` (`utils/searchOprf.ts:67`), so PIR fires without OPRF = all queries "not found" |
| OPRF search | `PIR_OPRF_ENABLED` is empty; client `VITE_PIR_OPRF_ENABLED` is empty | seed (`NYX_OPRF_SEED` or pepper), server **and** client flags together | The old account doesn't have `oprfIndex`; just filled in when logging in (`routes/auth.ts:598`). Server-side backfill is **impossible** because `User.usernameHash` is HMAC peppered and raw Argon2 identifiers are not stored; measure readiness with `pnpm --filter nyx-server run oprf:readiness -- --require-ready` (aggregate, read-only) |
| OHTTP | `OHTTP_ENABLED` is empty; client `VITE_OHTTP_ENABLED` is empty | key pair (`ohttp-key:generate`), separate process relay, same `OHTTP_INTERNAL_TOKEN` in API+relay | The client doesn't have the usual HTTP fallback; relay off = search off, not "slow" |
| KT read | `KT_QUERY_URL` is empty | `nyx-kt-query-v2` + config ABI 2 | `/api/keys/kt/*` 503; all verdicts `unavailable`, banner appears (fail-closed, not silent) |
| KT wrote | `KT_V2_SERVER_URL` is empty | gRPC v2 writer + `KT_V2_SERVER_URL` | Unaudited key rotation; monitor cannot be "active" |
| Push notifications | `VAPID_SUBJECT/PUBLIC/PRIVATE` is empty | all three in `server/.env` (deploy just forwards `VITE_VAPID_PUBLIC_KEY` from secret, `deploy.yml:70`) | The server records "push disabled"; The UI persists and fails silently when subscribing |
| Gate client version | `MIN_CLIENT_VERSION` is empty; `CLIENT_VERSION_REQUIRE_MUTATIONS` is empty | version number after client population stabilizes | Locking old clients from sending messages; do not turn on before metric 426 is visible |
| Anti-abuse registration | `ABUSE_REGISTRATION_GUARD=off`, `ABUSE_REQUIRE_ATTESTATION=off` | guard `on`/`shadow`, bundle root attestation, decision `ALLOW_*` | `shadow` first; `on` can reject devices without an authenticator |
| Privacy Pass is mandatory | `PP_SYNC_REQUIRED` is empty | `NYX_AT_REST_PEPPER` stable + all clients use random/committed tokens (`docs/43` §43.4.1) | The old anonymous sync still passes without proof (by design, but don't call it "mandatory") |
| Group release jitter | `GROUP_RELEASE_JITTER_MS` is empty | numbers ≤ 2000 ms | Increases latency; metric `nyx_group_release_delay_ms` should be monitored |
| Link history archive | **`LINK_HISTORY_ENABLED=on`** (default on) | credentials R2 + lifecycle rule `link-history/` | Without R2, `/limits.available=false` and presign 503 — already visible, not silent |
| Crypto payments | `NOWPAYMENTS_*` is empty | API key + IPN secret | ✅ guard 2026-11-22 (§43.15.2 #3): `POST /create-crypto-transaction` answered 503 `PAYMENTS_NOT_CONFIGURED` before calling NOWPayments; webhooks also 503 |

Note the order that cannot be reversed: **OPRF → backfill `oprfIndex` → PIR →
OHTTP for clients**. PIR without OPRF is not "degraded mode", but rather directory
empty; The PIR snapshot only contains user `where oprfIndex != null`
(`jobs/pirSnapshot.ts:57`).

`jobs/pirSnapshot.ts` also refreshes the shard **every 3 minutes if available
new write** (`PIR_DIRTY_REFRESH_CRON`, default `*/3 * * * *`), not just 04:15.
The trite sentence "new accounts cannot be searched until 04:15" was corrected 2026-11-24:
`AGENTS.md`, `docs/10` §10.19, and `docs/42` §42.8 now call dirty-refresh
3 minutes and put 04:15 as a full safety net.

### 43.15.2 Half/inconsistent implementation (must be fixed)

| # | Findings | Evidence | What is lacking (definition of done) | Priority |
|---|---|---|---|---|
| 1 | `server/.env.example` **stale** | does not contain `PIR_ENABLED`, `OHTTP_ENABLED`, `PIR_OPRF_ENABLED`, `PP_*`, `NYX_AT_REST_KEYRING`; still contains `GROUP_ISSUER_KEY_PKCS8/VERSION` for blind-RSA group **deleted 2026-10-23** | one template only (root) or sync; delete unread feature keys | **P0** |
| 2 | Root template typo | `.env.example:321` reads `VITE_PIR_RELAYS==` | `VITE_PIR_RELAYS=`; add template check in `check:status` or small script | **P0** |
| 3 | Payment without guard | `routes/subscriptions.ts:21,47` does not check `nowPaymentsApiKey`; webhook has 503 | answer 503 `PAYMENTS_NOT_CONFIGURED` before fetch, and hide the upgrade button if `available:false` | **P0** |
| 4 | Zombie group credentials endpoint | `POST /api/groups/:id/credential/present` is still there (`routes/groups.ts:474`) and reading `CREDENTIAL_SUITE_ALLOWLIST`, but no verifier sent → always 403 `no_verifier` | ✅ done 2026-11-23: routes, `utils/credentialPresentation.ts`, metrics `CREDENTIAL_PRESENT`, flags `CREDENTIAL_SUITE_ALLOWLIST`, and the tests were removed | P1 |
| 5 | `/api/engine` + `/embed/chat/:id` ownerless | `server/src/routes/engine.ts` creates a room iframe and returns the URL; embed page exists; **no caller of `/api/engine` from the web, no E2E, no mention in docs/STATUS**; prefix `/api/engine` excluded from CSRF (`app.ts:435`) | **Decided: delete all tenants/B2B/embeds.** ✅ done 2026-11-17 (`0ddaa0a0`): code, schema, UI, i18n, tests, and marketing removed; drop physical column following `prisma db push` when deploy | **P0** |
| 6 | Story does not have E2E | UI is active (`ChatList.tsx:555` → `StoryTray` → `CreateStoryModal`/`StoryViewer`), server has blocklist + rate limit + 24 hour expiry; **no E2E spec** and no story key distribution test | ✅ completed 2026-11-23: `web/e2e/story.spec.ts` posts via UI, proves `STORY_KEY` arrived and decrypted at recipient, ciphertext filtered on client without key, blocklist 403 `STORY_BLOCKED`, and expiry (line advanced via `psql`) → empty list + 410 | P1 |
| 7 | Offline queuing without E2E | `offlineQueueDb` is used `store/message.ts` (write on break, retry ≤5, drop + `FAILED`); no spec reloads page when offline | ✅ done 2026-11-23: `web/e2e/offlineQueue.spec.ts` typed via composer when transport dropped out, read `offlineQueue` lines directly from SQLite, proved drain reconnected exactly once, and reload did not resend. Composer now allows offline captions; attachments/voices, edit messages, and burners still need a connection | P1 |
| 8 | TODO in KT fork | `packages/keytrans-v2/src/proto/wire.proto:115` (`signature = 5; TODO`) and `src/log.rs:432` (`PathMismatch maybe?`) | ✅ finished 2026-11-24: `NOTICE` §2 logs both TODOs as upstream behavior carried as is; do not "repair" without moving the pin | P2 |
| 9 | SSH deploy using password | `.github/workflows/deploy.yml` sends `secrets.VPS_PASSWORD` in the scp and ssh steps | ✅ completed 2026-11-29: both steps use `secrets.VPS_SSH_KEY`, `VPS_PASSWORD` is not read again, and `server/tests/deployWorkflow.test.ts` fails when the password is returned. The secret must be installed before the next deploy | P2 |
| 10 | Stale 04:15 PIR claim | see §43.15.1 | ✅ finished 2026-11-24: `AGENTS.md`, `docs/10` §10.19, and `docs/42` §42.8 have mentioned rebuild dirty every 3 minutes; 04:15 keep safety net full | P1 |
| 11 | new a11y 3 pages | `web/e2e/a11y.spec.ts` (login, register, settings) | ✅ completed 2026-11-24: fourth test scans chat, privacy status, and modal story in one registration (rate limit holds third registration in a row). Findings fixed in UI: notification bell button name, contrast empty-state chat + Refresh privacy button, and sr-only on story button itself (label-content-name-mismatch) | P2 |

> **Status 2026-11-22:** #1–#3 completed — `server/.env.example` synced
> (group blind-RSA key removed, OHTTP/OPRF/PIR/PP/keyring added), typo
> `VITE_PIR_RELAYS==` fixed, and `POST /create-crypto-transaction`
> answer 503 `PAYMENTS_NOT_CONFIGURED` before calling NOWPayments.
>
> **Status 2026-11-23:** #5 completed 2026-11-17 in `0ddaa0a0` — residual
> `tenant|externalIdSealed|/api/engine|embed_at|EmbedChat` in code, schematic,
> locale, and marketing is zero (§43.17.4). #4 (zombie credential route)
> completed 2026-11-23. **Status 2026-11-24:** #6–#8, #10, and #11 completed.
> **Status 2026-11-29:** #9 complete — deploy using SSH keys, not passwords
> (secret `VPS_SSH_KEY` must exist before next deploy). All findings
> §43.15.2 is now closed.

### 43.15.3 Checked and **not** problematic

So that this audit is not repeated from scratch: `offlineQueueDb` (used, not dead),
`opfsStorage` (attachment), `shadowVaultDb` (story key, 33 references),
`searchIndex`/`messageSearch`, `coverTraffic` (default **on**,
`store/settings.ts:35`), `deliveryReceipts`, `groupMailbox`, `groupSync`,
`groupEpochRotation`, `groupPseudonyms`, `ktSubject`, `ktConfigPin`,
`pqBoxSeal`, `chaff`, `presenceSubscribe`, `refreshLock`/`refreshRetry`,
`linkHistoryExport/Import/Retry`, and the entire file `*Bench` (just called
script, it's not a gate). Mounted route `app.ts` is complete; nothing
orphaned routers in addition to finding #5.

### 43.15.4 Safe work order

1. **P0 docs/ops** (#1, #2, #3): one env template, typo, payment guard.
✅ completed 2026-11-22.
2. **OPRF without server-side backfill** (#43.15.1): `User.usernameHash` already
   peppered, so `oprfIndex` can only be calculated when logging in (the existing path
   exists). Before the PIR is turned on, measure the aggregate readiness with
   `pnpm --filter nyx-server run oprf:readiness -- --require-ready`; the script
read-only, does not print identity, and fails if there are still accounts without
   an OPRF index or the gate is off.
3. **PIR**: sidecar a/b → manual rebuild → `/admin/rebuild` → E2E query across two
   relays → then `PIR_ENABLED=1`.
4. **OHTTP**: lock → separate process relay → `OHTTP_INTERNAL_TOKEN` same →
   client `VITE_OHTTP_ENABLED=1` → prove no fallback.
5. **KT**: read → write → backfill → monitor `active` in Privacy Self-Check.
6. **Push**: three VAPIDs + real delivery test (not just a subscribe button).
7. **Latest version + anti-abuse** gate; both can lock out users.
8. **Delete/keep decision**: ✅ #4 and #5 have been removed (2026-11-23 /
   11-17-2026, §43.17); ✅ E2E #6–#7 exists (`story.spec.ts`,
   `offlineQueue.spec.ts`, 2026-11-23).

The rule remains: each flag that is lit must have one proof of round-trip
(metrics, DB rows, or E2E) that can be shown — not just "env already
set". This is the same rule that `privacyStatus.ts` uses (`active` vs
`configured`), and the reason the panel doesn't raise the status is simply because of the flag.

---

## 43.16 Metadata audit: transit and server (linkability)

November 16, 2026 static audit of 20 models in `server/prisma/schema.prisma`,
all timestamp writing, preview/upload/push paths, request logging, and so on
response header. This is **not** a runtime dump-audit (that tool already exists in
`utils/dumpAudit.ts`); The goal is to find remaining metadata that is still possible
associate accounts, devices, conversations, or times — not repeat claims
"already sealed" that already exists. `AGENTS.md` pre-launch mode sets
anti-linkability as a north star, so finding **P0** in §43.16.2 is
mandatory, not optional.

### 43.16.1 What is correct (do not change)

- **IP/UA not persisted.** `RefreshToken` does not have `ipAddress`/`userAgent`;
  register session using `Device.nameSealed` + `jti` + `isCurrent`
  (`routes/sessions.ts:54`). Rate limit uses the HMAC tag `clientIpTag`, not IP.
- **Sealed/tagged identity:** `UserHiddenConversation.userId`, `ReceiptBatch.readerTag`
(per-conversation tag), `Message.senderId` (NULL in 1:1 / group pseudonym),
  `Story.authorTag`, `BlockedUser.blockerTag/blockedTag`, `Device.nameSealed`,
  `Device.installationTag`, `PushSubscription.endpointSealed`.
- **Peppered blind index:** `usernameHash`, `oprfIndex`, random `shareId`; PK
`uuid()` (not time-ordered `cuid()`).
- **Times already roughed in hot lane:** `Message.createdAt` + `expiresAt`
  (15 minutes, `routes/messages.ts:235-240`), `ReceiptBatch.createdAt`,
  `Device.lastActiveAt` (15 minutes), `User.lastActiveDay` (daily).
- **No per-conversation activity clock:** `Conversation.lastMessageAt` is gone
  (docs/44 J2); chat-list order is client state.
- **Group without graph:** membership only `tokenHash`, mailbox without a
  sender/recipient column, `kind` + `tag` HMAC, `COVER` available.
- **Upload only `application/octet-stream`** (encrypted blob), size locked
  in presign, retention is clamped.
- **Basic transit:** API `Cache-Control: no-store`, per-installation CSRF,
`trust proxy` exactly 2 hops, CORS allowlist, HSTS/Referrer-Policy from helmet,
  Raw `X-Forwarded-For` is not trusted.
- **Generic push body** ("New Secure Message"), not the message body/sender name.

### 43.16.2 Transit — findings

| # | Findings | Evidence | Impact | Repair (DoD) | P |
|---|---|---|---|---|---|
| T1 | **Preview link sent to server when typing** | `store/messageInput.ts:134-150` (`fetchTypingLinkPreview`) calls `POST /api/previews`; server fetch URL (`routes/previews.ts:14`), log failure to load full URL (`:22`, `sanitizeForLog` only removes control characters), image via query (`components/LinkPreviewCard.tsx:40`) with `Cache-Control: public, max-age=86400` (`previews.ts:84`) | The server sees a **URL that is not necessarily sent**; nginx/Cloudflare access log login URL and browser history; shared cache stores images per URL; target sees `NYX-Preview-Bot/1.0` + VPS IP | Don't fetch while typing: only after submit or opt-in. Image via body/opaque id, not query. `Cache-Control: private, no-store`. Log only the hostname/hash. Test: URL in log does not contain query | **P0** |
| T2 | **Upload URL contains userId + original extension** | `routes/uploads.ts:93` forms `key = `${folder}/${req.user.id}-${nanoid()}.${ext}`` and returns `publicUrl`; `/uploads` uses `Cross-Origin-Resource-Policy: cross-origin` + a 1-year cache (`app.ts`) | One leaked attachment links every file to the account; the extension leaks the media type even when the body is `octet-stream`; cross-site hotlinking | Random key without userId/extension (`${folder}/${uuidv4()}`), type metadata only on the client; test the regex key does not contain the userId and does not end in the extension | **P0** |
| T3 | **Push brings `conversationId`/`messageId` to FCM/APNs** | `utils/sendPushNotification.ts:29-45` puts both ids in `data` every notification | Push providers can correlate devices, conversations, and message cadence across time | Remove id from payload; send only "no message" signal + per-subscription opaque token. Test payload does not load `conversationId`/`messageId` | **P0** |
| T4 | **Stack fingerprint header** | `app.ts:180-185` sets `X-Edge-Relay`, `X-Sec-Protocol`, and `X-Powered-By: NYX-Engine` **after** `app.disable('x-powered-by')` | Adding non-standard fingerprints; `NYX-Engine` also pastes the name of the feature to be removed | Remove all three (or one neutral header with no internal name) | P1 |
| T5 | **Raw UserId in log** | `realtime/gateway.ts:289` (`Handler ${event} gagal untuk user ${userId}`), `network/redisBridge.ts:86` (error object from upstream payload) | Aggregator/operator logs get account timeline; leaked log = leaked identity | Replace with HMAC tag (`userIdTag`), do not log payload/identifier; test no raw userId | P1 |
| T6 | **Global compression includes `/api`** | `app.ts:79` `app.use(compression())` | BREACH Class: CSRF token in JSON + bounceable input; The ciphertext itself is fortunately high-entropy | Filter: do not compress `/api`, or `no-transform` for tokenized responses | P1 |
| T7 | **TURN plaintext comes first** | `.env.example:76` puts `turn:...?transport=udp` before `turns:...:5349` | Call metadata (peer IP, time) is visible on the network when the client selects UDP | `turns:` is the first/only in production example; document that coturn still sees the peer (residual) IP | P1 |
| T8 | **Default OHTTP/PIR off** | see §43.15.1 | Search is not yet anonymous in the default deployment | 🟡 code prerequisites completed 2026-11-24: no server-side backfill is possible (raw identifiers are not saved), and `oprf:readiness --require-ready` becomes the gate before PIR. **Fixed enable operator actions** (two sidecars + relay + lock), instead of default changes in repo | P1 |

> **Status 2026-11-24:** T1–T7 ✅ verified in code — `fetchTypingLinkPreview`
> no longer exists, key upload `<folder>/<uuid>` without extension, payload push without
> `conversationId`/`messageId` (deep link `pushToken`), header `X-Edge-Relay`/
> `X-Sec-Protocol`/`X-Powered-By` just left a comment, gateway log is using
> `identityTag`, compression excluded for `/api`, and `TURN_URLS` put
> `turns:` comes first. **T8 remains open in repo** (default off, §43.15.1),
> but the round-trip has been proven to be local 2026-11-29 with gate order
> as is: `oprf:readiness --require-ready` fails on empty DB, then
> `test:e2e:pir` (two real XOR-PIR sidecars, shard from DB, OPRF search
> without `/api/users/search`) pass and `test:e2e:ohttp` (envelope
> `message/ohttp-req`, X-Wing hybrid pin, no fallback P-256) pass; after
> registration readiness `total=2 usable=2 missing=0`. Activation remains an action
> operator (key + relay + `OHTTP_RELAY_EXTERNAL=1`); evidence and orders
> in `docs/10` §10.18–§10.19.

### 43.16.3 Unpolished precision timestamp

Principle already used (`temporalBucket.ts`): unnecessary time
for the sequence must not be precise; if used for sequence, use bucket +
tie-breaker `id`. Unfortunately, this principle has only been applied to message lines.

| Areas | Column | Evidence | Why is it leaking |
|---|---|---|---|
| Account | `User.createdAt`, `User.updatedAt`, `User.bannedAt` | `schema.prisma` model `User` | List time, profile change time, ban time — seconds precision |
| Subscription | `User.subscriptionExpiresAt` | model `User` | Payment cycle; quite precise day |
| Device/session | `Device.createdAt`, `RefreshToken.createdAt`, `RefreshToken.lastUsedAt`, `SessionKey.createdAt`, `PushSubscription.createdAt` | related models | `lastUsedAt` = online hours per device (used sequentially in `sessions.ts:50`); 15 minute bucket while maintaining sequence |
| Conversations/groups | `Conversation.updatedAt`, `Conversation.epochRotatedAt`, `UserHiddenConversation.createdAt/expiresAt`, `GroupMailboxItem.createdAt`, `BlockedUser.createdAt` | related models | Join/leave times, key rotation, envelope distribution, and blocking |
| Content | `Story.createdAt` **and** `Story.expiresAt` | model `Story` | `expiresAt = createdAt + 24 hours` **defeats** the bucket: exact precision is readable from the difference. View-once state lives in Redis since 2026-12-09 (docs/44 C), so it adds no Postgres timestamp |

DoD: one round of changes roughing all of the above columns (15 minutes for
activity, daily for subscriptions), `expiresAt` is derived from the same time,
and test a schema that **enumerates fields** (not just `MessageStatus`) so that
the new model didn't make the cut. `lastUsedAt` can still be sorted; the resolution is sufficient
15 minutes.

### 43.16.4 Residual linkability and tables

| # | Findings | Evidence | Status / DoD |
|---|---|---|---|
| R1 | **Edge graph remains plaintext** | `Device.userId` (FK), `SessionKey.deviceId` + `conversationId`, `Message.conversationId`, `UserHiddenConversation.conversationId`; only `userId` membership is sealed | Inevitable for routing, but dumps can still draw accounts→devices→conversations. Document as residual; maintain purge `SessionKey` 30 days; **do not add new plaintext edges** |
| R2 | **Message volume** | `Conversation.messageSeq` + `Message.seq` | The number/sequence per conversation is visible even though the content and size are padded. Residual; do not add unnecessary counters |
| R3 | **`banReason` free text** | ✅ finished 2026-11-17: `BanReason` enum in `schema.prisma`; `toBanReason()` maps free sentences, 403 response carries code |
| R4 | **Fingerprint authenticator** | `Authenticator.credentialID`, `transports`, `credentialDeviceType`, `credentialBackedUp` | **Fixed (2026-11-18):** `transports` is not decorative metadata — used `routes/auth.ts:1666/1725/1820` + `utils/webauthnCredentials.ts:50` (`allowCredentials` list and assertion verification). Removing it lowers the passkey UX without removing the fingerprint (credentialID + deviceType + backedUp is enough). Low risk, recorded as residual |
| R5 | **Push key + deviceId** | `PushSubscription.p256dh`/`auth` plaintext, `deviceId` FK | Not an identifier per se, but device bound. Endpoint is sealed; let |
| R6 | **Unused table** | `PreKeyPage`, `PreKeyBundle`, `GroupMailboxItem` are used via `utils/preKeyPage.ts`, `utils/keyBundle.ts`, `utils/groupMailbox.ts`; `MessageViewOnceOpen`/`MessageViewOnceRecipient` were removed on 2026-12-09 (view-once state in Redis, docs/44 C) | ✅ `Tenant` deleted 2026-11-17 (§43.17), view-once tables 2026-12-09; no orphan tables left |
| R7 | **Deterministic identifier** | `usernameHash`, `oprfIndex` unique | It's peppered, so a dump without an env can't flip; Online enumeration is limited by rate limits. Maintain |
| R8 | **Authority secret hash** | `Conversation.authSecret`, `adminSecretHash`, `Message.deleteSecret` | SHA-256 of a random 256-bit token — correct, do not replace |
| R9 | **Dump audit has not checked time/graph** | `utils/dumpAudit.ts` | **Done 2026-11-18:** `auditTemporalBuckets()` reads `TEMPORAL_BUCKETS`/`TEMPORAL_EXCEPTIONS`/`DERIVED_TIME_MODELS` and fails if timestamp value does not fall in bucket limit (15 minutes / daily); `auditResidualPlaintextEdges()` scans ALL dump columns and only allows the original userId in `User.id` + `Device.userId` (R1), so new columns that you forgot to seal are immediately caught; `parseDumpTimestamp()` respects zone offset. The script `scripts/privacy-dump-audit.ts` uses `auditDumpComprehensive()`; 7 tests on `server/tests/dumpAudit.test.ts` (19 total) locks including negative controls (leaked precision & userId in unregistered column → FAILED) |

### 43.16.5 Repair sequence

> **Status 2026-11-17 — P0 implemented.** T1: previews are no longer taken when
> type, image via body + `Cache-Control: private, no-store`, log only
> hostname. T2: key `<folder>/<uuid>` without userId/extension, ownership remove
> proven HMAC token from presign. T3: payload push without
> `conversationId`/`messageId`; deep link uses `pushToken` opaque per
> shipping per subscription (Redis `push:link:<token>`, TTL 24 hours, exchange
> via `POST /api/push/link`; the token is put on the hash `/chat#push=…` so that it doesn't
> enter access log). Buckets
> `Story` uses `messageTimeBucket()`, `@default(now())` removed. Test:
> `pushPayload.test.ts`, `uploadLimits.test.ts`,
> `temporalBucket.test.ts`, `viewOnceState.test.ts`.
>
> **Status 2026-11-17 — P1 transit (T4–T7) implemented.** Header sidik jari
> removed from Express and nginx; gateway/redis logs use `identityTag`
> (upstream error object no longer printed); `gzip` compression is turned off for
> `/api`; TURN example puts `turns:` first with a residual record
>coturn. Test: `transitPrivacy.test.ts`.
>
> **Status 2026-11-18 — P2 completed (R9 + R4/R1).** `utils/dumpAudit.ts` now
> proves §43.16 claim via dump, not manual reading: `auditTemporalBuckets()`
> checks every column in `TEMPORAL_BUCKETS` (and fails if column is missing, so
> audit is not green because the column is not found), `auditResidualPlaintextEdges()`
> scan all columns and only allow userId in `User.id` + `Device.userId`
> (R1), and `parseDumpTimestamp()` respects the time zone offset. Script
> `scripts/privacy-dump-audit.ts` calls `auditDumpComprehensive()`; 7 new tests
> (19 total in `server/tests/dumpAudit.test.ts`) lock in positive behavior and
> negative. R4 determined **fixed**: `transports` used WebAuthn verification
> (`routes/auth.ts`, `utils/webauthnCredentials.ts`) so throwing it lowers
> UX passkey without deleting fingerprint. R1/R2 remain documented residuals.
>
> **Status 2026-11-17 — remaining P1 completed (timestamp + `banReason`).**
> Time buckets are not patched per write point (50+ sites are easy to miss), but
> via one Prisma client extension: `server/src/lib/temporalBuckets.ts`
> maps model→field, and `lib/prisma.ts` calls it for each
> `create`/`createMany`/`update`/`updateMany`/`upsert`. `User.updatedAt`,
> `Conversation.updatedAt`, and `RefreshToken.lastUsedAt` releases `@updatedAt`
> (that annotation overwrites the bucket value with seconds precision) and replaced
> `@default(now())` which is then filled in with the extension. Column `expiresAt` is mandatory
> exactly `createdAt + TTL` is listed in `TEMPORAL_EXCEPTIONS` for reasons, and
> `Message`/`Story` still drops `expiresAt` in route. `BanReason` is now an enum
> (`TOS_VIOLATION`, `SPAM`, `ABUSE`, `IMPERSONATION`, `SECURITY`, `OTHER`);
> `POST /api/admin/ban` maps free sentences via `toBanReason()`, response
> 403 and kick payloads carry codes, not operator sentences. Test:
> `temporalSchema.test.ts` (12, including field enumeration of `schema.prisma`
> so the new time column doesn't pass silently) and `banReason.test.ts` (4).

1. **P0 (one small PR):** T1 preview, T2 key upload, T3 payload push, plus
   bucket `Story.createdAt/expiresAt`.
2. **P1:** T4 header, T5 log, T6 compression, T7 TURN, remaining timestamp in §43.16.3,
   `banReason`.
3. **P2:** R9 expansion `dumpAudit`, R1/R2 residual documentation, R4.

Tests that must accompany: (a) `temporalBucket.test.ts` enumerates all fields
non-ordering time; (b) the upload key does not contain the userId/extension; (c) payload
push does not load conversation id; (d) the preview log does not contain the query string;
(e) no raw `userId` in the gateway logger. Without tests, this rule will
leaked again on the next model.

### 43.16.6 Unchanged

Padding 8 KB, sealed sender, pseudonym group, mailbox without graphics, `uuid` PK,
IP/UA banning, traffic cover, and `ENC1:`/`ENC2:` separation remain as
§43.13. These audits add time and transit discipline, not replace primitives.

---

## 43.17 Tenant / B2B / embed removal plan

> **Status (2026-11-17):** executed. Code, schematics, routes, UI, i18n, tests, and
> B2B marketing page deleted; `Tenant`/`externalIdSealed`/`metadata` no
> again it's in the schematic. Physical column drop follows `prisma db push` on deploy.

Decision: **tenant, B2B Engine, and embed page features removed completely**.
The reason is not only "ownerless" (§43.15.2 #5), but also privacy:
`Tenant` groups accounts under one organization, `tenantId` being edge
cross-account linkability, and `/api/engine` is the only prefix that
excluded from CSRF. This is noted **before** the code is touched; the execution is complete 2026-11-17
(status above), so the plan sentence below is historical.

### 43.17.1 Prerequisites

- Greenfield confirmation: `SELECT count(*) FROM "Tenant";` = 0 and does not exist
  `User.tenantId`/`Conversation.tenantId` is filled. If there is a line,
  **stop and investigate** — pre-launch mode does not provide an export path,
  compatibility adapters, or legacy handlers.
- Full backup + `pg_dump` before `prisma db push` (for audit; not a reason
  to block the drop).
- There are no external consumers `/api/engine/rooms` (marketing still
  advertise it — must be updated in the same PR).
- Deployment order: no active users, so short downtime is acceptable,
  but the old process may not serve requests after the column is lost.

### 43.17.2 Code inventory

| Area | Lokasi | Tindakan |
|---|---|---|
| Scheme | `Tenant` (`schema.prisma:84-99`); `User.tenantId`, `User.tenant`, `User.externalIdSealed`, `@@unique([tenantId, externalIdSealed])` (`:72-76`); `Conversation.tenantId`, `Conversation.tenant` (`:264-265`) | Delete model, column, relation, unique; then `prisma db push` |
| Servers | `routes/engine.ts` (entire file); `middleware/tenantAuth.ts` (entire file) | Delete |
| Server wiring | `app.ts:53` (import), `:435` (CSRF exemption `/api/engine`), `:526` (mount), `:183` (`X-Powered-By: NYX-Engine`) | Remove import/mount/exemption; replace header or delete (see T4) |
| API Admin | `routes/admin.ts:138-208` (`GET/POST /tenants`, `PATCH /tenants/:id/toggle`); import `sealAtRest`/`openAtRest` if only used there | Remove the three endpoints + import that became dead |
| Audit/at-rest | `utils/dumpAudit.ts:40-41,65` (target `externalIdSealed`); tenant comments on `utils/atRestSecrets.ts:26` | Clear target/context; update comment |
| Server test | `tests/schemaPrivacy.test.ts:103-105,118,138-142,160-177` (D3/D4/D5/D11); `tests/temporalBucket.test.ts:117` (model list contains `Tenant`); `tests/usernameBlindIndex.test.ts:101,131` (engine) | Delete/change tenant assertions; remove `Tenant` from the list; delete import engine |
| Web | `pages/EmbedChatPage.tsx`; `App.tsx:25` (lazy) + `:732` (route) | Delete page, import, route |
| Embed cookies | `lib/tokenStorage.ts:25,43-58` (`EMBED_ACCESS_COOKIE`, `setEmbedAccessCookie`, `eraseCookie` in clear); `middleware/auth.ts:14-18` (fallback `embed_at`); `app.ts:427` (`SESSION_COOKIES`) | Delete cookies/fallback tokens; `SESSION_COOKIES` returns `['at','rt']` |
| Admin UI | `pages/AdminDashboard.tsx:24-41` (interface), `48-160` (state/function), `195-390` (tenant tab/UI) | Wipe; maintain dashboard, banned users, metrics |
| i18n | `web/public/locales/{en,es,id,pt-BR}/admin.json:23-40` (11 tenant keys); `chat.json:208-211` (`embed`) | Delete in all four languages ​​("all locale" rule remains) |
| Marketing | `marketing/src/pages/api-docs.astro:72-75`; `marketing/src/locales/*/api-docs.json` (B2B description + example `POST /api/engine/rooms`); `commercial.json` (enterprise/B2B) | Delete/page replaced; buildmarketing |
| Docs | `docs/20-subscriptions.md` §20.3 + title/summary; `docs/07`, `09`, `10`, `11`, `12`, `13`, `14` §14.5, `21`, `22`, `28` (D4/D11), `30`; `docs/README` index | Update; archive `docs/audit/*` simply annotated "feature removed" — do not rewrite audit history |
| This document | §43.15.2 #5 | Mark complete after execution (not deleted) |

### 43.17.3 Urutan eksekusi

1. **Documents + marketing** (this/next PR): delete B2B claims, mark them
`docs/20` §20.3 superseded, update §43.15.2 #5.
2. **Server:** delete routes/middleware/admin/wiring; update tests; `tsc` +
   unit test green server without `Tenant`.
3. **Web:** delete page/route/cookie/admin UI/i18n; `tsc -b && vite build`
   green. There is no E2E spec to remove (there never was). 4. **Scheme:**
   stop API, `prisma db push` (agreed
   `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`), verify column is
   missing, turn on the API — once, no dual-run or two schema versions.
   Because no there are active users, short downtime is cheaper than
   compatibility.
5. **Residual verification:** `rg` entire repo; check old dump/backup (still
   contains the tenant sealed line) according to the retention policy; just closed the ticket.

### 43.17.4 Definition of Done

- `rg -n -i "tenant|externalIdSealed|/api/engine|embed_at|EmbedChat"` in
  `server/src`, `server/prisma`, `web/src`, `web/public`, `marketing/src`
**blank** (except audit files and this plan).
- `/api/engine/rooms` → 404; `/embed/chat/:id` → 404/NotFound; no cookies
  Client-written `embed_at`.
- `pnpm -r build`; `npx tsc --noEmit` in `server/` and `web/`; unit tests
  `pnpm -r --if-present run test`; `npx oxlint src`; `node scripts/check-status.mjs`.
- Local schema: `\d "User"` without `tenantId`/`externalIdSealed`, `\dt` without
  `Tenant`; `dumpAudit`/privacy-dump script no longer expects that column.
- One regression test: route engine 404 and embed pages no longer render chat.

### 43.17.5 Risks

- Drop column/table **irreversible**; even if there is no user data, the backup remains
  created for audit and drop is not executed before `Tenant` is confirmed to be empty.
- `prisma db push` in `deploy.yml` was running before restarting pm2; if the code is old
  is still alive when the column is missing, the tenant request will error. Do it in the window
  maintenance or separate steps.
- Removed CSRF exemption `/api/engine` closing surfaces instead of opening them —
  make sure no old clients are still calling him.
- Removing `embed_at` removes non-HttpOnly readable access tokens
  JS — security improvements, but running embed sessions will break.
- Privacy claims in `docs/28` D4/D11 are outdated; mark superseded, don't
delete audit history.
