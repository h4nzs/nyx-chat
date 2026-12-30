# 44 — Data Layer, HA Postgres, and Signal-Inspired Minimization Plan

Status: **B2 (config and drills; not yet deployed on `core-b`), C (batching), A,
B (paged prekeys), C (view-once), D, E, F, G, H (anonymous
send/read/view-once/metadata), I (OHTTP by default), J1/J2 (`GroupState`, no
activity clock), K's dump-replay drill, and M (deliver-then-delete payloads)
implemented.** Normal UI sends, view-once opens, history, receipts and metadata
reads all use the conversation token; the account-authenticated chat socket and
view-once event are removed. Open items are the external review (§44.19 K) and
the B2 deployment itself (§44.3).
Implementation map: §44.15.

Scope: keep PostgreSQL, make the current data layer cheaper to operate, reduce
what the server stores, and plan HA for the 6-host topology (`core` + `core-b`).
This document covers:

- **B** — HA PostgreSQL for the `core`/`core-b` pair (Patroni + etcd + PgBouncer,
synchronous replica, pgBackRest, failover/PITR drills).
- **C** — query batching, index, and write-path improvements.
- **A–G** — Signal-inspired changes:
  - A. remove per-recipient `MessageStatus`, replace with encrypted receipt batches;
  - B. paged one-time prekeys;
  - C. move view-once open state to Redis;
  - D. TTL for abuse/bug reports;
  - E. deleted-account username tombstones;
  - F. monotonic profile versions;
  - G. push-endpoint challenge verification.
- **H–M** — follow-ons that change the protocol or the schema shape; see
  §44.16–§44.22. H, I, J1/J2 and M are implemented; K's dump-replay drill is
  implemented and its external review is not.

This is a planning document, not a commitment to implement every item in one
release. It records ordering, blast radius, test gates, and the decisions that
must be made before code changes.

### Signal source basis

The Signal checkout at `Signal-Server` is used as a design reference,
not as a schema to copy:

| NYX item | Signal source | What is adopted | What is not copied |
|---|---|---|---|
| A receipts | `MessagesManager`, `MessageStream`, message envelope flow | receipts as E2EE data, not a server-side per-user table | per-device queues and FoundationDB/DynamoDB storage |
| B prekeys | `PagedSingleUseKEMPreKeyStore`, `KEMPreKeyPage` | paged one-time keys, claim one, discard page remainder | S3 page objects and AWS-specific plumbing |
| C view-once | `MessagesCacheRemoveRecipientViewFromMrmDataScript` | ephemeral open state in Redis | multi-recipient message (MRM) payload layout |
| D reports | `ReportMessageDynamoDb` | hash-only report + TTL | DynamoDB table |
| E tombstones | `Accounts.DELETED_ACCOUNTS_TIME_TO_LIVE` | 30-day deleted-account reservation | phone-number identity and deleted-account lock tables |
| F profile version | `VersionedProfileV1`, `Profiles` | monotonic version / anti-rollback | per-version partition keys and JSON blob account |
| G push challenge | `VerificationController` push challenge | one-time challenge bound to the push endpoint | phone verification session flow |
| H send and read anonymity | `MessagesAnonymousGrpcService`, `MessageController` sealed sender | accepting a submission or a fetch authorized by a conversation credential instead of an account | sender certificates and unidentified-access keys tied to phone-number accounts |
| I OHTTP default | not adopted from Signal (Signal uses SGX enclaves for contact discovery) | the OHTTP path NYX already implements becomes the default for sessionless calls | enclave-based contact discovery and its hardware assumption |

---

## 44.1 Current system map

> Baseline at authoring time (2026-12-08). Workstreams A and B replaced
> `MessageStatus` with `ReceiptBatch` and `OneTimePreKey` with `PreKeyPage`,
> and C moved view-once open state out of Postgres into Redis (§44.7);
> §44.15 records what is actually in the tree today.

### 44.1.1 Schema

`server/prisma/schema.prisma` had **19 fixed models** at authoring time and has
**18** today (view-once state moved to Redis, §44.7), 44 secondary indexes, and
7 composite unique constraints. There is no JSON attribute column used as a
schema escape hatch; only ciphertext and opaque metadata are variable.

| Group | Models | Nature |
|---|---|---|
| Identity and keys | `User`, `Device`, `PreKeyPage`, `PreKeyBundle`, `RefreshToken`, `Authenticator` | Small rows, frequent updates, unique constraints matter |
| Messaging | `Conversation`, `MailboxItem`, `MailboxCredential` | Phase 8 cutover: opaque sealed mailbox + per-tag capabilities; `Message`/`ReceiptBatch`/`GroupMailboxItem` dropped; local encrypted SQLite is the history source |
| Side data | `SessionKey`, `PushSubscription`, `UserHiddenConversation`, `BlockedUser`, `Story`, `UploadedObject`, `Report` | Mixed TTL, sealed identifiers, some permanent rows |

The database is a **14-day store-and-forward buffer**, not an archive:

- `MAX_MESSAGE_TTL_SECONDS = 14 days` in `packages/shared/src/schemas.ts`.
- `POST /api/messages` defaults to 14 days when `expiresIn` is absent and rejects
  longer values (`server/src/routes/messages.ts`).
- `GET /api/messages/:conversationId` filters `createdAt` to the last 14 days.
- `messageSweeper` deletes `expiresAt <= now` and anything older than 14 days
  every minute (`server/src/jobs/messageSweeper.ts`).

The earlier storage estimate that assumed indefinite growth was wrong. At
steady state the message table is bounded by 14 days. The real cost drivers are
fixed-size padding, group fan-out, and per-recipient receipt rows — not an
unbounded timeline.

### 44.1.2 Access pattern

Nearly every hot query is a key or a short range:

- history: `conversationId + seq DESC`, limit 250;
- status/receipt: `(messageId, userId)` unique;
- group mailbox: `(conversationId, createdAt)` and `(conversationId, tag)`;
- OTPK claim: `UPDATE "PreKeyPage" … RETURNING …` (one row per page, §44.15);
- cleanup: `expiresAt <= now` or `createdAt <= cutoff`;
- auth: short transactions on `User`, `Device`, `RefreshToken`.

There is no full-text search, no wide join, and no analytical aggregation in the
hot path. PostgreSQL is the correct engine for this shape. The weak points are
fan-out writes, not the engine choice.

### 44.1.3 Current retention and data-minimization gaps

| Area | Current state | Risk / cost |
|---|---|---|
| Message receipts | One `MessageStatus` row per `(message, reader)`; group of 500 can create up to 499 rows per message | Storage and write amplification; server can reconstruct per-message reader graph (sealed tag, but still a graph) |
| One-time prekeys | One `OneTimePreKey` row per key; 50 per device | Many small rows and many claim/delete operations |
| View-once | ~~`MessageViewOnceOpen` + `MessageViewOnceRecipient` permanent until message deletion~~ **done (2026-12-09):** Redis sets with TTL, no Postgres rows | Was extra tables/rows for ephemeral state; resolved by §44.7 |
| Reports | No `expiresAt`; sealed title/details remain forever | Sensitive content with no retention bound |
| Deleted accounts | Hard delete frees `usernameHash` immediately | Username can be re-registered, enabling impersonation of old contacts |
| Profiles | `encryptedProfile` has no version | A stale/replayed profile cannot be rejected by clients |
| Push subscriptions | Endpoint is sealed, but ownership is not proven | A client can attach an endpoint it does not control; push abuse |
| HA | One PostgreSQL on `core`; no replica, no PITR, no failover | `core` host loss is both DB and API loss |

### 44.1.4 HA topology facts

The deployed tier is the 5-host topology in `docs/10` §10.1.1:

| Host | Current role |
|---|---|
| `core` 10.44.0.1 | nginx, web, API, WSS relay, PostgreSQL, Redis |
| `edge` 10.44.0.2 | WebTransport, coturn, OHTTP relay |
| `kt` 10.44.0.3 | KT v2 log + snapshot |
| `pir-a` 10.44.0.4 | PIR A |
| `pir-b-ops` 10.44.0.5 | PIR B, KT auditor, Prometheus/Alertmanager/Grafana |

There is no second API host and no second Redis host. Therefore:

> **A PostgreSQL replica alone does not make NYX highly available.** If `core`
> dies, the API, nginx, WSS relay, and Redis die with it. A promoted replica on
> another host gives data durability and a faster database recovery, but users
> still see an outage until an API host exists.

This is the central decision in §44.3.

---

## 44.2 Invariants and non-goals

These are **not** changed by this plan:

- The server never sees plaintext, display names, group metadata, or message
  content.
- At-rest values stay `ENC2:<keyId>:<payload>`; sealed lookup remains a single
  deterministic value.
- Message padding remains uniform (8 KB traffic cover). Do not shrink it to save
  bytes.
- Crypto remains hybrid/PQ (X-Wing, ML-DSA-65, SPQR braid, KT ML-DSA-65).
- One protocol version and one at-rest format. Greenfield means no legacy
  readers, no dual writers, and no compatibility columns kept "just in case".
- Do not split `web/src/workers/crypto.worker.ts`,
  `crypto-worker-proxy.ts`, or the message pipeline.
- E2E gates, the required-tests manifest, and the snapshot are part of every
  change. A schema/API change without an E2E gate update is incomplete.

Non-goals:

- Replacing PostgreSQL with Cassandra, ScyllaDB, DynamoDB, FoundationDB, or
  CockroachDB.
- Multi-region active-active writes.
- Partitioning `Message` now. With 14-day retention and thousands of users it is
  unnecessary. Revisit only if retention grows or measured size approaches
  ~300–500 GB.
- Copying Signal's per-device message queue. NYX needs a conversation timeline
  for catch-up and history pagination; the queue model would be a regression.

---

## 44.3 Workstream B — HA PostgreSQL for the 5-host deployment

### 44.3.1 Decision: DB HA is not service HA

Two viable scopes:

| Option | What it buys | What it does not buy | Recommendation |
|---|---|---|---|
| **B1 — DB-only HA inside 5 hosts** | Synchronous replica, automatic DB failover, PITR, no data loss on `core` disk/host failure | API, nginx, WSS, and Redis are still single-host; users see an outage if `core` dies | Minimum acceptable if the 5-host count is fixed |
| **B2 — service HA with a sixth `core-b` host** | API/nginx/relay/Redis on a second host, DB replica on `core-b`, failover of both tiers | More cost and one more host to patch | **Recommended** for production that claims HA |

Targets (measure before promising them):

| Property | B1 | B2 |
|---|---|---|
| RPO for committed writes | 0 with `synchronous_commit=remote_apply` | 0 with the same setting |
| Database RTO | < 60 s with Patroni | < 60 s |
| API/service RTO | equal to `core` reboot time (may be hours) | 1–5 min with ingress health checks |
| PITR RTO | 2–4 h depending on repository/bandwidth | 2–4 h |

Do not publish these as SLOs until the failover and PITR drills have actually run.

The plan should not pretend B1 is full HA. If the product promise is "the
service stays up when a host dies", B2 is required. If the promise is only "the
database survives and comes back quickly", B1 is enough.

**Decision D-B1 (2026-12-08): B2 approved.** `core-b` is host `10.44.0.6`; it
runs API/nginx/relay/Redis plus the synchronous PostgreSQL standby. `core`
remains the initial primary. Config lives in `ops/ha/`, mesh links in
`scripts/mesh/`, and the failover/PITR drills in `scripts/ha/`. The local sim
mirrors the shape (second API, streaming replica, PgBouncer) but uses plain
streaming replication instead of Patroni so it stays light; see §44.15.

### 44.3.2 Target architecture (B2)

```
                    public 443
                         |
                 nginx (core / core-b)
                    |             |
             nyx-api (core)   nyx-api (core-b)
                    |             |
             local PgBouncer   local PgBouncer
                    \             /
                  Patroni + etcd quorum
                    |             |
             PostgreSQL primary  synchronous standby
                  (core)            (core-b)
                    |
             pgBackRest WAL/archive -> R2 (or off-host repo)
```

- PostgreSQL 18, streaming replication over WireGuard `10.44.0.0/24`.
- Primary on `core`; synchronous standby on `core-b`.
- Patroni on both DB hosts; 3-node etcd quorum (for example `core`,
  `core-b`, `kt`). If `core` is lost, `core-b` + `kt` retain quorum.
- Local PgBouncer on each API host; Prisma connects to `127.0.0.1:6432`, not
  directly to the database host.
- nginx/Cloudflare tunnel sends traffic to both API hosts; sticky sessions are
  required for the socket.io handshake/upgrade path (see `docs/10` §10.10).
- Redis needs its own HA story: replica + Sentinel on `core`/`core-b`/`kt`, or
  an equivalent managed setup. Redis is not made highly available by Patroni.
  Implemented in the sim (2026-12-10): `redis-b` replica on `core-b`, three
  Sentinels on `core`/`core-b`/`kt` (quorum 2), and a local HAProxy that
  forwards only to the node that answers `role:master`. The app keeps one
  `REDIS_URL` and is not Sentinel-aware, the same shape as Prisma behind
  PgBouncer. Production reuses `deploy/sim/redis/*` with WireGuard addresses.
  The behaviour is proved by `scripts/ha/redis-failover-drill.sh` (weekly in
  `.github/workflows/drills.yml`), not by the config files alone.
- `deploy.yml` remains manual and targets one host. `core-b` installation is an
  operator runbook, like `edge`, `kt`, and PIR today.

### 44.3.3 If the host count must stay at 5 (B1)

Use the least-bad placement and document the compromise:

- primary: `core`;
- synchronous standby: `kt` (no public ports, WireGuard only);
- etcd: `core`, `kt`, `pir-b-ops`;
- Patroni on `core` and `kt`;
- local PgBouncer only on `core`.

This makes `kt` hold class I database data in addition to the KT log. That
violates the one-role isolation in §45.2.3 and means one `kt`
compromise exposes both the KT log and the message metadata. `edge` must not
hold the replica (public UDP/TURN parser). `pir-b-ops` is also a poor choice
(ops + auditor + PIR B already share it). If B1 is chosen, record the compromise
in `docs/10` and `docs/45`, not only in this plan.

WireGuard links to add (default-deny, per-host nftables):

| Source | Destination | Port | Purpose |
|---|---|---|---|
| `core` / `core-b` | peer DB host | 5432/tcp | streaming replication + PgBouncer |
| `core` / `core-b` | peer DB host | 8008/tcp | Patroni REST |
| etcd peers | each other | 2379, 2380/tcp | etcd client/peer |
| `core-b` | `core` | 5432/tcp | standby connects to primary |

If B2 is approved, add `core-b` to `scripts/mesh/hosts.tsv` and the links to
`scripts/mesh/links.tsv`; do not hand-edit generated nftables. If B1 is chosen,
the same ports apply between `core` and `kt`.

### 44.3.4 PostgreSQL settings

Starting point, to be tuned after measurement:

```conf
wal_level = replica
max_wal_senders = 10
max_replication_slots = 10
wal_keep_size = 2GB
hot_standby = on
synchronous_standby_names = 'ANY 1 (nyx_core_b)'
synchronous_commit = remote_apply
```

- `remote_apply` gives RPO 0 for committed transactions but adds one
  WireGuard round trip. Measure p95 commit latency before enabling globally.
- If `remote_apply` is too expensive, use `on` and document the narrow window;
  do not silently fall back to asynchronous replication.
- `max_connections` stays bounded. PgBouncer transaction pooling should keep the
  origin connection count near `DATABASE_POOL_MAX × workers`, not per client.
- `shared_buffers` and `effective_cache_size` are host-sized after `core-b`
  exists; do not copy numbers from the old 1 GB VPS notes.

### 44.3.5 Patroni and quorum

- Patroni `ttl=30`, `loop_wait=10`, `retry_timeout=10`,
  `maximum_lag_on_failover=1MB`.
- A failed primary must be fenced before promotion. Use Patroni's watchdog or
  an equivalent STONITH-like mechanism; never promote on a host that can still
  write.
- After failover, run `pg_rewind` on the old primary before rejoining.
- Test a network partition, not only a clean `systemctl stop`. The dangerous
  case is an isolated old primary that still believes it is primary.
- etcd must be on three hosts with an odd quorum. Do not put all etcd members on
  `core` and `core-b` only.

### 44.3.6 Connection path and Prisma

Current `server/src/lib/prisma.ts` creates a `pg.Pool` with
`DATABASE_POOL_MAX` (default 10) and appends `sslmode=require` only for
non-local hosts. The HA path changes only the URL and the local proxy:

```env
DATABASE_URL=postgresql://nyx:...@127.0.0.1:6432/nyx_app
```

PgBouncer requirements:

- `pool_mode=transaction`;
- SCRAM auth;
- no session-level state in application queries;
- `server_reset_query=''` for transaction pooling;
- verify Prisma `@prisma/adapter-pg` behavior before cutover. If prepared
  statements or session state break under transaction pooling, use HAProxy TCP
  with a PostgreSQL health check instead of PgBouncer.

Failover behavior:

- in-flight transactions fail; the API must return a retryable `503` rather than
  a generic `500`;
- reads may retry once with jitter;
- writes must not be retried blindly. Add an idempotency mechanism for message
  creation before promising transparent failover (see C9);
- readiness should include a cheap database probe, but Kubernetes-style
  liveness probes must not restart every worker during a 30-second failover.

### 44.3.7 Backups and PITR

Current state: nightly `pg_dump` on the VPS (`/root/backups/`) and restore drills
in `docs/39`. That is not enough for RPO near zero.

Target:

- `pgBackRest` (or WAL-G) with WAL archiving to an off-host repository (R2 or a
  dedicated backup host), encrypted at rest;
- full weekly, differential daily, WAL retained at least 14 days;
- `archive_command` failure alerts;
- quarterly restore drill: restore to a throwaway cluster, run
  `prisma db push`/read smoke, compare table counts and a known message row;
- document the human decision to promote vs restore. Patroni handles DB
  failover; it does not decide whether to restore from PITR after corruption.

`scripts/client-restore-drill.sh` covers client backup, not server PITR. Add a
separate `scripts/ha/postgres-pitr-drill.sh`; do not overload the client drill.

### 44.3.8 Monitoring and alerts

New metrics/alerts (event-only, no identity labels):

| Signal | Alert |
|---|---|
| `pg_stat_replication` lag bytes/seconds | `NyxPostgresReplicaLag` |
| Patroni primary/standby role changes | `NyxPostgresFailover` |
| etcd quorum / leader | `NyxEtcdNoQuorum` |
| PgBouncer waiting clients / pool saturation | `NyxPgBouncerSaturated` |
| `pg_stat_activity` long transactions | `NyxPostgresLongTransaction` |
| archive_command failures | `NyxPostgresArchiveFailing` |
| disk usage / WAL retention | `NyxPostgresDiskPressure` |

Add `postgres_exporter` per DB host and a Patroni metrics endpoint. They remain
loopback-only and are scraped through the per-host Prometheus agent
(`docs/10` §10.1.2).

### 44.3.9 HA test plan and blast radius

Test gates, in order:

1. `scripts/ha/postgres-failover-drill.sh` on two local PostgreSQL containers:
   create table, write row, stop primary, wait for promotion, write again,
   verify no lost committed row, verify old primary rejoins with `pg_rewind`.
2. Simulated API failover: `/healthz` returns `503` during failover, then `200`;
   a message send that was not committed returns retryable `503`; a committed
   send is not duplicated.
3. PITR drill: restore to a timestamp between two writes; verify the first write
   exists and the second does not.
4. Scheduled CI job (not per-PR, weekly) in `.github/workflows/drills.yml`:
   Docker-based two-node Patroni test, WAL PITR, pgBackRest repository restore,
   and Redis Sentinel failover.
5. Production cutover: maintenance window, `pg_basebackup`, start standby,
   verify replication lag, switch `DATABASE_URL` to PgBouncer, then enable
   `synchronous_commit=remote_apply`.

Blast radius:

- `server/src/lib/prisma.ts` (connection URL only);
- `server/.env`/root `.env` (operator, not committed);
- `deploy.yml` (if it manages the API host; currently only `core`);
- `ops/systemd/`, `ops/prometheus/`, `scripts/mesh/` (new ports/links);
- `docs/10`, `docs/39`, `docs/45`;
- no schema change, no client change.

---

## 44.4 Workstream C — query batching, indexes, and write path

Do this before A where possible. If A removes `MessageStatus`, do not optimize
the receipt upsert path first; optimize the receipt batch only if A is deferred.

### 44.4.1 Measurement first

Enable `pg_stat_statements` on a staging clone and capture:

- top queries by total time, calls, rows;
- `pg_stat_user_indexes` for unused/duplicate indexes;
- table bloat and index-to-table ratio for `Message`, `MessageStatus`,
  `GroupMailboxItem`;
- k6 profile in `scripts/load/run-relay-load.sh` at 1×, 5×, and 10× projected
  load, with group fan-out as a separate scenario.

No index is dropped and no query is rewritten based only on this document.
Numbers decide.

### 44.4.2 Batching list

| ID | Location | Current | Change | Expected effect | Risk |
|---|---|---|---|---|---|
| C1 | `realtimeHandlers.ts` `handleMessageStatusBatchUpdate` | One `findUnique`/`upsert` per message, even in batch | Single `INSERT ... SELECT unnest(...) ON CONFLICT DO UPDATE`; one `updateMany` for TTL grace | Removes N round trips for a 100-message batch | Raw SQL; test with real Postgres, not a fake |
| C2 | `utils/groupMailbox.ts` `postMailboxItems` | `create` in a loop, one query per item | `createMany({ data })`; cap already enforced at 32 | 32 → 1 query per post | Duplicate/constraint behavior; keep validation before write |
| C3 | `routes/messages.ts` target membership loop | `upsertMembership` per target, 2 queries each | Use existing `upsertMemberships(..., { createOnly: true })` | 500 targets → a few queries | Must preserve token-first semantics and failure of a missing membership |
| C4 | `routes/messages.ts` history | Three `findMany` calls (page, 50 system, first system) plus `include statuses` | Two queries: page + system window; separate lightweight status fetch only if needed | Lower latency and payload for a 250-message page | Client schema depends on `statuses`; coordinate with A |
| C5 | `routes/users.ts` profile broadcast | `emitEventToUser` in a peer loop | `emitEventToUsers` once per page | Removes N relay calls | Target list must be deduped; no identity leak in metrics |
| C6 | `schema.prisma` `MessageStatus` indexes | `@@index([messageId])` duplicates the unique prefix; `@@index([status])` low cardinality | Drop after `pg_stat_user_indexes` confirms no scans; keep unique `(messageId,userId)` and `(userId,status)` if used | Fewer index writes per receipt | Verify query plans first; rollback is a normal index create |
| C7 | `Message.content` `Text` base64 | Base64 expands ciphertext by ~33% | Store `Bytes` (`bytea`) and encode only at the API boundary | ~25% less message storage | Migration changes response mapping; client wire can stay base64url |
| C8 | `Message` indexes | `(conversationId, createdAt)` and `(conversationId, seq)` both exist | Keep `(conversationId, seq)` for history; keep `createdAt` for retention; validate the rest with `pg_stat` | Less write amplification | A dropped index is hard to undo under load; measure first |
| C9 | `POST /api/messages` | No idempotency key; client `tempId` is not a server-side unique key | Add a short-lived hashed idempotency key per sender/conversation (Redis or a small table) | Makes retry-after-failover safe | Cannot key on plaintext identity; use HMAC; decide TTL and scope |

C1 SQL shape (illustrative, not final):

```sql
INSERT INTO "MessageStatus" (id, "messageId", "userId", status, "updatedAt")
SELECT gen_random_uuid(), m, $reader, $status, $ts
FROM unnest($ids::text[]) AS m
ON CONFLICT ("messageId", "userId")
DO UPDATE SET status = EXCLUDED.status, "updatedAt" = EXCLUDED."updatedAt";
```

Do not add `gen_random_uuid()` to an extension-less database; PostgreSQL 18 has
it built in, but verify the production extension set.

### 44.4.3 Batching anti-patterns to leave alone

- `filterReadableConversations` is already a batched 4-query gate; do not turn it
  into per-conversation queries.
- `recordViewOnceRecipients` writes one Redis set per message, not one row per
  recipient (§44.7).
- `reserveMessageSeq` + message insert + conversation update must stay in one
  transaction. Parallelizing those writes would break sequence ordering.
- Do not use `Promise.all` over independent writes that must be atomic. It is
  not a transaction.

### 44.4.4 Query test gates

- Unit tests with fake Prisma for branch logic.
- A real-Postgres integration test for C1/C2 (the current fake-based tests
  cannot prove SQL semantics).
- `server/tests/httpContract.test.ts` (`NYX_HTTP_CONTRACT=1`) for response shape.
- k6 before/after with p50/p95/p99 and error rate; record the numbers in the PR.
- `pnpm --filter nyx-server run test:coverage` and `npx tsc --noEmit`.

---

## 44.5 A — Replace per-recipient `MessageStatus` with encrypted receipt batches

### 44.5.1 Why

`MessageStatus` is the largest avoidable fan-out. A group message creates up to
one row per recipient, plus indexes, and the server can still see a per-message
reader graph (sealed with a pepper, but present). Signal has no server-side
per-recipient receipt table: receipts are E2EE messages, and the server only
queues envelopes. NYX needs a persistent conversation timeline, so the closest
safe design is a **batched opaque receipt row**, not one row per message per
reader.

### 44.5.2 Target model

```prisma
model ReceiptBatch {
  id             String   @id @default(uuid())
  // Monotonic cursor key (see step 4): createdAt is bucketed, id is random.
  seq            BigInt   @unique @default(autoincrement())
  conversationId String
  // HMAC(pepper, conversationId || userId) or the group pseudonym.
  // Never a raw userId, never a device id.
  readerTag      String
  // Encrypted batch: { messageIds[], status, readAt } under the conversation key.
  ciphertext     String   @db.Text
  createdAt      DateTime
  expiresAt      DateTime

  @@index([conversationId, seq])
  @@index([expiresAt])
}
```

Properties:

- one row per read batch, not per message;
- server cannot read which messages are acknowledged;
- server still knows that *some* reader acknowledged in a conversation, which it
  already knows from the relay;
- `readerTag` remains per-conversation, so cross-conversation linkage is not
  possible without the pepper;
- 14-day TTL, deleted by the same cleanup path as messages;
- fixed, smaller padding for control envelopes (for example 1 KB) is acceptable
  because the server already sees the endpoint/opcode; this is not message
  content and must be documented in `docs/28`.

### 44.5.3 API and client flow

1. Reader batches acknowledgements (max 100 message IDs, same chunking as today).
2. Reader encrypts `{messageIds, status, readAt}` with the conversation key and
   sends `POST /api/messages/:conversationId/receipts` with
   `{ciphertext, targetRecipient}`.
3. Server verifies the reader is a participant, validates ciphertext shape and
   size, stores one `ReceiptBatch`, and relays `receipt:batch` to the target
   (after checking that the target is a participant).
4. Offline sender fetches receipts with
   `GET /api/messages/:conversationId/receipts?after=<seq>`; the cursor is the
   monotonic `seq` column, not `(createdAt, id)` — `createdAt` is bucketed to
   15 minutes and `id` is a random uuid, so that pair could skip a batch in the
   same bucket.
5. Client decrypts and updates local per-message status. **Decision (2026-12-08):**
   group message details keep a per-member "read by" list, following Signal's
   message-details model — the identities/pseudonyms travel *inside* the
   encrypted receipt batch and never become server-side rows. There is no
   aggregate-only fallback and no plaintext reader graph on the server.
6. Remove `messages:mark_read`, `messages:mark_as_read`,
   `messages:mark_delivered` after the new path is live. Since this is
   pre-launch, there is no legacy client path.

### 44.5.4 Server-side consequences

This is not only a table swap:

- `conversationParticipants.ts` uses `MessageStatus` as one proof of
  participation. Replace it with a `ReceiptBatch` lookup by `readerTag`; the tag
  must be computed with the same `conversationScopedTag` function.
- `sessionKeyRelayGuard.ts` also reads `MessageStatus`; replace the proof source
  or explicitly keep a non-receipt proof (membership/session key). Do not
  silently weaken the gate.
- `handleMessageStatusUpdate` / `handleMessageStatusBatchUpdate` are removed.
  The READ grace-TTL behavior (24 h after read for 1:1) disappears; messages
  remain for 14 days. This is a storage increase for read messages, but removes
  a server-side read signal. Decide explicitly whether to keep a client-driven
  delete request.
- `packages/shared/src/types.ts` drops `MessageStatus` and `statuses` from
  `Message`; `MessageItem`, `message.ts`, `socketListeners.ts`, and
  `deliveryReceipts.ts` move to decrypted receipts.
- `utils/dumpAudit.ts`, `lib/temporalBuckets.ts`, `docs/28`, and `docs/37` are
  updated in the same change.

### 44.5.5 Test and blast-radius gates

New tests:

- `web/e2e/receipts.spec.ts`: 1:1 delivered → read; group read by two members;
  offline sender receives the batch after reconnect; tampered ciphertext is
  ignored.
- Unit: receipt chunking, duplicate message IDs, expired batch, wrong
  conversation key, participant rejection.
- Server integration: `ReceiptBatch` TTL cleanup and participant proof fallback.
- Update `web/e2e/core-specs.json`, `required-tests.json`, and
  `required-tests.snapshot.json` in the same PR. The new spec must be in
  `mustPass` for chromium/chrome.

Blast radius: schema, message routes, realtime handlers, participant proof,
session-key guard, shared types, client message store/UI, socket listeners,
receipt sender, dump audit, temporal buckets, E2E snapshot. This is the largest
client-visible item; treat it as a protocol release, not a table cleanup.

---

## 44.6 B — Paged one-time prekeys

### 44.6.1 Target

Replace one row per OTPK with one row per page of keys:

```prisma
model PreKeyPage {
  id           String  @id @default(uuid())
  deviceId     String
  startKeyId   Int
  endKeyId     Int
  pqPublicKeys Bytes   // concatenated fixed-length X-Wing public keys
  nextIndex    Int     @default(0)

  @@unique([deviceId, startKeyId]) // also serves the claim's ORDER BY startKeyId
}
```

- Client uploads a page of 50 keys (same count as today).
- Server validates monotonic key IDs, page size, and X-Wing public-key length.
- Key IDs are implicit: the key at offset `i` has id `startKeyId + i`, so the
  page stores no per-key id and no `createdAt` (arrival time is metadata).
- Claim one key with a single atomic `UPDATE ... SET "nextIndex" = "nextIndex" + 1
  WHERE ... RETURNING "pqPublicKeys", "nextIndex"`; if the page is exhausted,
  delete it and claim from the next page.
- `GET /api/keys/count-otpk` returns the number of remaining keys across pages.
- The bundle response shape is unchanged: still one `oneTimePreKey` or absent.
- Refill threshold and client upload logic remain in the crypto worker/proxy.

Trade-off: a crash after incrementing `nextIndex` loses one key; that is
acceptable. Unused keys at the end of a page are discarded when the page is
replaced, same as Signal's paged store. This is still far cheaper than one row
per key.

### 44.6.2 Blast radius and tests

- `server/prisma/schema.prisma`, `server/src/routes/keys.ts`,
  `server/src/utils/keyBundle.ts`;
- client OTPK generation/upload/refill (`web/src/utils/crypto.ts`,
  `web/src/workers/crypto.worker.ts`, keychain storage);
- unit tests for page parsing, exhaustion, duplicate IDs, oversized page;
- registration + first-message E2E (`chat.spec.ts` / `pqV2.spec.ts`) must still
  consume exactly one OTPK and fall back to a bundle without one when empty;
- no wire-format change, so the client version gate does not change.

---

## 44.7 C — Move view-once state to Redis (superseded 2026-12-22)

> Superseded: the sealed-mailbox cutover removed the view-once server state,
> Redis keys, route and metric. View-once is now client-enforced over sealed
> `VIEW_ONCE` mailbox items (`docs/15` §15.5). The section below is kept only
> as history.

### 44.7.1 Target

Remove `MessageViewOnceOpen` and `MessageViewOnceRecipient`. Keep only
`Message.isViewOnce` and the message row itself.

Redis keys, per message:

```
viewonce:{messageId}:recipients  SET of conversationScopedTag(reader)
viewonce:{messageId}:opened      SET of conversationScopedTag(reader)
```

- On send: `SADD` all verified recipient tags, set TTL = message `expiresAt` +
  a small grace (never longer than 14 days).
- On open: check participant, `SADD opened`, then `SCARD` both sets. If
  `opened >= recipients`, delete the message; otherwise keep it.
- 1:1: keep the existing behavior of deleting on open; no recipient set is
  needed.
- Redis failure: do **not** delete the message. The content remains until TTL;
  opening state may be lost. This is a degradation, not a data-loss path.
- Redis restart: opened state lost; a recipient can reopen. Document this
  explicitly; if unacceptable, use AOF with fsync every second or keep a
  fallback table. Do not silently promise durable view-once state.

### 44.7.2 Blast radius and tests

- `routes/messages.ts` GET (opened-content masking), send recipient recording;
- the token route `POST /api/messages/:conversationId/view-once-opened`;
- delete `utils/viewOnceRecipients.ts` and its tests; remove schema models,
  dump-audit entries, and temporal-bucket entries;
- E2E: 1:1 open once, group open once by two members, Redis flush/restart
  behavior, expired message cleanup;
- metrics: `viewonce_finalize_total{result}` with no message IDs.

### 44.7.3 What shipped

| Artifact | Purpose |
|---|---|
| `server/src/utils/viewOnceState.ts` | the only writer/reader of `viewonce:{id}:recipients` and `viewonce:{id}:opened`; participant filtering, opaque per-conversation tags, TTL clamp (message `expiresAt` + 1 h, never above 14 days + 1 h) |
| `server/prisma/schema.prisma` | `MessageViewOnceOpen`, `MessageViewOnceRecipient`, and the never-written `Message.isViewed` column removed; `Message.isViewOnce` is the only view-once column left |
| `server/src/routes/messages.ts` | the send path records recipient tags with TTL; `view-once-opened` marks the opener, deletes 1:1 on open, and deletes a group message only when `opened >= recipients` |
| `server/src/routes/messages.ts` | history masking reads `SISMEMBER` per view-once id (one `Promise.all`, no Postgres query); the REST send path records recipients the same way |
| `server/src/utils/metrics.ts` | `nyx_viewonce_finalize_total{result}` with `direct`, `completed`, `pending` — never a message id |
| `server/src/lib/temporalBuckets.ts` | the two view-once timestamp entries removed with the tables |
| `server/tests/viewOnceState.test.ts`, `realtimeAuthorization.test.ts`, `temporalBucket.test.ts`, `schemaPrivacy.test.ts` | tag opacity, TTL clamp, complete-only-on-last-open, idempotent reopen, Redis-less addressed check, no timestamp column |

Behaviour and limits, recorded rather than promised away:

- an empty recipient set is never written, so a message that predates this change
  (or whose Redis write failed) keeps the TTL-only behaviour;
- Redis failure never deletes the message, and a failed `SADD` only leaves the
  group message undeleted until `expiresAt` — degradation, not loss;
- Redis restart or eviction loses `opened`, so a recipient can reopen a message
  that was already consumed; durability would need AOF `everysec` and is not
  claimed;
- unsend and the sweeper do not delete these keys; TTL bounds them, and the
  values are per-conversation HMAC tags only.

---

## 44.8 D — TTL for reports

Add `Report.expiresAt DateTime` (default 90 days, configurable) and an index.
`runCleanup` deletes expired reports. Keep sealed details; do not introduce a
plaintext dedupe key. If dedupe is needed, use a peppered HMAC of
`kind + reporter + reported + coarse day`, not the raw values.

- Files: `schema.prisma`, `routes/reports.ts`, `jobs/cleanup.ts`,
  `utils/dumpAudit.ts`, tests.
- E2E: report submission still succeeds; cleanup unit test; admin read before
  expiry.
- Risk: losing a report before an operator handles it. 90 days is a policy
  decision; make it an env var with a safe default, not a hard-coded surprise.

---

## 44.9 E — Deleted-account username tombstones

### 44.9.1 Target

```prisma
model DeletedAccount {
  usernameHash String   @id
  deletedAt    DateTime @default(now())
  expiresAt    DateTime

  @@index([expiresAt])
}
```

- On account deletion, write the tombstone and delete the user in one
  transaction after cloud-object purge succeeds.
- Registration checks the tombstone before creating a user. A live tombstone
  returns `409 USERNAME_RECENTLY_DELETED`; do not reveal who deleted it.
- 30 days is the starting TTL, matching Signal's deleted-account window. After
  expiry, cleanup deletes the tombstone and the username can be reused.
- Only the blind index is stored. No userId, no profile, no reason.

### 44.9.2 Blast radius and tests

- `routes/users.ts` deletion, `routes/auth.ts` registration;
- `jobs/cleanup.ts`;
- unit test: delete → immediate re-register rejected → after expiry allowed;
- E2E: `auth.spec.ts` or a new API-level test; no UI change required.
- Risk: the deletion transaction must not leave a tombstone for a user that was
  not deleted. Do not write the tombstone before the R2 purge; write it in the
  same transaction as `user.delete`.

---

## 44.10 F — Monotonic profile versions

Add `User.profileVersion Int @default(0)`. Increment it atomically whenever
`encryptedProfile` changes. Return it in `/me`, login/register, participant
mappers, and `user:updated`. Include it in the PIR snapshot.

Client behavior:

- store the highest seen `profileVersion` per user;
- reject a lower version (stale/replay) and keep the cached profile;
- send `expectedProfileVersion` on update; a mismatch returns
  `409 PROFILE_VERSION_CONFLICT` with the current ciphertext for the owner.

This is the same anti-rollback property as Signal's versioned profile, without
copying its per-version DynamoDB key layout.

Blast radius: schema, `routes/users.ts`, `routes/auth.ts`, `utils/mappers.ts`,
`jobs/pirSnapshot.ts`, `packages/shared/src/types.ts`, `useUserProfile`/contact
cache, `profile.spec.ts`. Migration is additive; the client can treat a missing
version as 0 during the one coordinated release.

---

## 44.11 G — Push-endpoint challenge verification (implemented 2026-12-10)

Add `PushSubscription.verifiedAt DateTime?`. Only verified subscriptions are
used by `sendPushNotification`; unverified rows expire after 24 hours.

Flow:

1. Client sends `push:subscribe` as today.
2. Server stores the sealed endpoint and generates a 32-byte random challenge
   bound to `(deviceId, endpointSealed)` in Redis, TTL 5 minutes, rate-limited.
3. Server sends a push with the challenge (random value only; no identity, no
   message content).
4. The service worker receives the push and sends `push:verify` with the
   challenge over the authenticated socket.
5. Server compares in constant time, sets `verifiedAt`, deletes the Redis key.
6. Failed/expired challenges leave the subscription unverified; repeat is
   rate-limited. Do not log the challenge or endpoint.

Why it matters: sealing the endpoint hides it from a DB dump, but does not prove
the subscriber can receive at that endpoint. A challenge prevents attaching an
endpoint the client does not control and reduces push abuse. It is not a
substitute for VAPID authentication.

Blast radius: schema, `realtimeHandlers.ts` push cases, `sendPushNotification.ts`,
service worker, client push registration, tests. E2E with a real push provider is
not available locally; use unit/contract tests and a manual staging check with
VAPID keys. Do not add a fake production push path just to make E2E green.

What shipped (2026-12-10):

- Call 1 is unchanged in shape, so the client goes on sending `push:subscribe`
  after it gets a subscription from the browser.
- The challenge lives in Redis under `push:challenge:<sha256(deviceId + endpointSealed)>`
  (`utils/pushChallenge.ts`). The key holds neither the endpoint nor the raw
  device id, the value is 32 random bytes as hex, and the TTL is 300 s. A match
  is compared with `safeEqualStrings` and the key is deleted, so one challenge
  verifies one subscription once.
- A repeat `push:subscribe` from the same device keeps `verifiedAt` (the client
  re-sends its subscription on every load), but moving the endpoint to another
  device clears it and demands a new challenge.
- `push:verify` validates the shape, re-checks the provider allowlist, is rate
  limited to 10/min, and only accepts the row stored for `(endpointSealed, deviceId)`.
- `sendPushNotification` reads only rows with `verifiedAt != null`. The challenge
  itself is sent by `sendPushVerificationChallenge` with
  `{type:'PUSH_VERIFY', data:{challenge}}` and nothing else.
- `web/src/sw.ts` forwards the challenge to open windows as
  `NYX_PUSH_CHALLENGE` and shows no notification; the app shell (`App.tsx`, not
  the Settings hook — the push can arrive after that page closes) echoes it over
  the authenticated socket. With no open page nothing answers, the row
  stays unverified, and cleanup removes it after 24 hours (`push_subscription`
  step).
- Limit: a browser may show its own fallback notification when a challenge push
  arrives with no page open (silent push). That case cannot verify anything, so
  it only costs one notification before the row expires.
- Not proven here: a real provider send. Local runs have no VAPID keys, so the
  manual staging check stays open.

---

## 44.12 Sequencing, dependencies, and gates

### 44.12.1 Recommended order

| Phase | Work | Depends on | Gate |
|---|---|---|---|
| 0 | Measure baseline (`pg_stat_statements`, k6 1×/5×/10×), decide B1 vs B2 | none | Numbers recorded; no code change |
| 1 | C2, C3, C5, C6/C8 (low-risk batching/indexes) | phase 0 | Unit + real-PG integration + k6 |
| 2 | D report TTL, E tombstone, F profile version | phase 1 | Unit + contract + E2E snapshot update if UI changes |
| 3 | C view-once Redis, B paged prekeys | phase 1 | E2E group/view-once and first-message |
| 4 | C9 idempotency, then B1/B2 HA PostgreSQL | phase 1; C9 before transparent retry | Failover drill, PITR drill, API retry test |
| 5 | G push challenge | phase 2 | Unit/contract; staging manual push |
| 6 | A encrypted receipt batches | C4, C1 decision, participant-proof replacement | Full E2E + required-tests snapshot + two-week soak |
| 7 | Optional C7 `bytea` and index cleanup | phase 1 measurement | Storage measurement and rollback plan |

A is last because it touches the most client and server paths. If A is approved
early, skip C1 (do not optimize a table that will be deleted), but keep C4
because history payloads still matter.

Phases 0–7 describe the path that is now implemented (B2, C batching, A, B, C
view-once, D, E, F, G). H–M (§44.16–§44.22) are outside it: each changes the
protocol or the schema shape, so each shipped as its own change. H, I, J1/J2 and
M are implemented; K's dump-replay drill shipped while its external review is
still open.

### 44.12.2 E2E impact matrix

| Change | Existing gates likely affected | New/updated gate |
|---|---|---|
| HA | `server/tests/httpContract.test.ts`, stack smoke | `ha-drill` script; API 503/retry test |
| Batching | `chat.spec.ts`, group API tests | Real-PG integration, k6 numbers |
| A receipts | `chat.spec.ts`, `groupLifecycle`, `offlineQueue`, `transportFallback` | `receipts.spec.ts` in core + snapshot |
| B prekeys | `chat.spec.ts`, `pqV2.spec.ts`, registration | OTPK exhaustion/refill unit + E2E |
| C view-once | `groupLifecycle`, storage | group view-once E2E + Redis failure |
| D reports | `settings`/API contract | cleanup unit |
| E tombstone | `auth.spec.ts` | delete/re-register API test |
| F profile | `profile.spec.ts` | stale-version unit + E2E |
| G push | push registration path | unit/contract, staging manual |

The current E2E suite has **33 tests per project**, `mustPass` 18 (chromium) / 30
(chrome), and 15 files in the PR core suite. Any new spec must be added to
`core-specs.json`, `required-tests.json`, and the generated
`required-tests.snapshot.json`; run `pnpm --filter nyx-web run test:e2e:snapshot`
from `web/`. A spec that can skip is not acceptable for these security paths.

### 44.12.3 Deployment constraints

- `deploy.yml` is manual and only targets `core`; `core-b`, `edge`, `kt`, and
  PIR hosts are operator-managed. Do not assume a push to `main` deploys the HA
  topology.
- Schema changes use `prisma db push` (there is no migration chain). Pre-launch
  allows destructive changes, but the deploy order is still: server + schema,
  then client, then remove old fields/tables after the new path has been green.
- If the VPS database is reset, `prisma db push` needs
  `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` and a human decision. Scripts
  must set it explicitly; never bypass the guard silently.
- Client/server capability: if a change alters the wire (A), add a
  `SERVER_CAPABILITIES` entry and gate the client on it. Do not ship a client
  that sends receipts the server cannot store.

---

## 44.13 Risks and open decisions

1. **B1 vs B2 — DECIDED 2026-12-08: B2 approved.** The promise is service
   survival, so `core-b` exists as a sixth host (§44.3.1). What remains is the
   deployment and operator sign-off, not the choice.
2. **Replica placement — DECIDED with D-B1: the standby lives on `core-b`.** A
   standby on `kt` violates role isolation and `edge` must never hold one.
3. **Receipt UX — DECIDED 2026-12-09: aggregate only.** The batch carries no
   reader identity (`{status, readAt, ids}`) and the sender sees one state per
   message: `DELIVERED` when at least one recipient acknowledged arrival, `READ`
   when at least one opened it (the Signal model). Per-member "read by" is
   rejected: the group key is shared, so every member can open every other
   member's batch, and a member map would expose the group's whole read graph to
   everyone in it — the opposite of the anti-linkability goal. The cost is that
   a sender cannot see *who* read a group message; do not reuse `receipt` for
   anything but the tick.
4. **Read-delete TTL — DECIDED 2026-12-10: accept 14-day retention.** No
   client-driven delete request. After A there is no server-side read signal,
   so a message lives until `expiresAt` (14 days) and `ReceiptBatch.expiresAt`
   matches that window. A delete request would be a second removal path with
   its own relay and proof rules, and no user data exists yet to justify it. If
   the window must shrink later, change the message retention value, not the
   receipt path.
5. **Report retention — DECIDED 2026-12-10: configurable and visible.**
   Superseded: the report feature was removed, together with `Report` and
   `REPORT_RETENTION_DAYS`.
6. **View-once durability — DECIDED 2026-12-10: accept reopen.** Redis runs
   without persistence (`--save "" --appendonly no`), so a restart or eviction
   loses `opened` and a recipient can open the message again. Persistence would
   keep the state past `expiresAt`, which is worse. A Redis failure never
   deletes the message; do not claim durable view-once anywhere.
7. **Push verification rollout — DECIDED 2026-12-10: immediate enforcement.**
   No grandfather window: an unverified subscription never receives a
   notification and is removed after 24 hours. There is no live user data to
   preserve, and a window would only keep unproven endpoints alive.
8. **Idempotency before HA — MET by C9 (2026-12-10).** A retried
   `POST /api/messages` with the same `idempotencyKey` returns the stored
   message (hashed Redis slot, 24 h), and realtime already dedupes by
   `(deviceId, tempId)`. Failover therefore does not have to rely only on
   retryable errors plus client temp-ID dedupe.

---

## 44.14 Definition of done per workstream

- **B:** replica lag alert, Patroni failover drill green, PITR restore drill
  green, API retry behavior documented, `docs/10`/`docs/39` updated. Evidence
  for the drills is the weekly job set in `.github/workflows/drills.yml`
  (Patroni failover, WAL PITR, pgBackRest repository restore, Redis failover),
  not a one-off manual run.
- **C:** before/after k6 numbers, real-PG tests for raw SQL, no unused indexes,
  no query plan regression.
- **A:** no `MessageStatus` reads/writes, receipt E2E in core gate, participant
  proof still fail-closed, dump audit updated.
- **B (prekeys):** OTPK exhaustion still yields a valid bundle without OTPK,
  page corruption is rejected, refill path tested.
- **C (view-once):** 1:1/group behavior preserved; Redis failure does not delete
  content or expose it to a non-recipient.
- **D:** expired reports removed; no plaintext dedupe.
- **E:** re-registration blocked for 30 days, then allowed; tombstone cleaned.
- **F:** stale profile rejected; PIR snapshot carries the version.
- **G:** unverified push subscriptions never send; challenge replay rejected.

Any implementation PR must include the relevant tests and docs update in the
same change. A plan-only document is not evidence that a workstream is done.

---

## 44.15 Implementation map (2026-12-08)

This section records what is actually in the tree, so the plan does not drift
from the code.

### B2 — service HA with `core-b`

| Artifact | Purpose |
|---|---|
| `ops/ha/patroni.core.yml`, `patroni.core-b.yml` | Patroni scope `nyx-postgres`, synchronous standby, `remote_apply`, pgBackRest archive/restore commands |
| `ops/ha/etcd/etcd.{core,core-b,kt}.yml` | 3-member etcd quorum on WireGuard addresses |
| `ops/ha/haproxy.cfg` | loopback `:5433`, routes PgBouncer to the Patroni primary via `/primary` health check |
| `ops/ha/pgbouncer.ini` | local transaction pooling `:6432` in front of HAProxy |
| `ops/ha/pgbackrest.conf` | S3/R2 repository, AES-256 encryption, 14-day WAL retention |
| `ops/systemd/nyx-{patroni,pgbouncer,haproxy}.service` | unit files; Patroni is the only process allowed to manage PostgreSQL |
| `scripts/ha/postgres-failover-drill.sh` | real two-node Patroni + etcd: write → kill leader → promote → write → rejoin with `pg_rewind` → verify both rows |
| `scripts/ha/postgres-pitr-drill.sh` | base backup + archived WAL restored to `recovery_target_time`; proves a write after the target is absent |
| `scripts/ha/pgbackrest-restore-drill.sh` | full backup + WAL archive to an S3-compatible repository (LocalStack + TLS proxy), wipe PGDATA, restore `--type=time`; before-target row present, after-target row absent |
| `deploy/sim/redis/sentinel.conf`, `haproxy.cfg` | three Sentinels (quorum 2) and a loopback HAProxy that forwards only to `role:master`; the app endpoint is `redis-ha:6379`, so `REDIS_URL` never names one instance |
| `scripts/ha/redis-failover-drill.sh` | master → Sentinel promotion → HAProxy follows; the old master rejoins as a replica and no committed key is lost |
| `.github/workflows/drills.yml` | weekly HA drills: Patroni failover, WAL PITR, pgBackRest repository restore, Redis failover (the DoD B evidence) |
| `deploy/sim/nginx-lb.inc` | sim ingress split across `server`/`server-b` with sticky `nyx_sim_backend` cookie |
| `ops/prometheus/file_sd/{patroni,etcd,pgbouncer}.json` | committed scrape targets; sim runs `prometheus-pgbouncer-exporter` on `:9127` |
| `ops/prometheus/alerts.yml` | `NyxPostgresDown`, `NyxPostgresReplicaLag`, `NyxEtcdNoLeader`, `NyxPatroniNoPrimary`, `NyxPgBouncerSaturated` plus drill cases in `tests.yml` |
| `scripts/mesh/{hosts,links}.tsv` | `core-b` at `10.44.0.6`, replication/Patroni/etcd/API/Redis links |
| `docker-compose.yml` | sim `core-b` group: `postgres-b` streaming standby, `pgbouncer`, `server-b`, `redis-b` replica; application paths are `server → pgbouncer → postgres` and `server → redis-ha → current master` |

Redis HA (2026-12-10): `redis-b` replica, three Sentinels (quorum 2), and a
loopback HAProxy are in the sim and in the drill stack. Verified on this
machine: the drill passed (promotion, endpoint follows, old master rejoins as a
replica, no committed key lost). In the live sim, stopping the `redis`
container moved the master to `redis-b` while `redis-ha` kept answering, and the
old master came back as a replica. `scripts/sim/smoke.sh` reports 65/65 on the
resulting stack. Not verified: the same layout on the VPS, or a network
partition instead of a stopped container.

The four HA drills now run weekly in `.github/workflows/drills.yml`. All four
were also run on this machine on 2026-12-10 and passed: Patroni failover, WAL
PITR, pgBackRest repository restore (a second attempt was needed after a stale
`pgbackrest` lock from an interrupted run), and Redis Sentinel failover.

Operational cutover (still manual, in order): build etcd quorum → install
Patroni on `core` → verify primary → clone `core-b` → verify synchronous
replication → install PgBouncer/HAProxy on both API hosts → point
`DATABASE_URL` at `127.0.0.1:6432` → start `server-b` → add it to ingress →
enable `synchronous_commit=remote_apply` (already the Patroni default) →
run both drills at least once against staging.

### C — batching/indexes/write path

| ID | Implementation |
|---|---|
| C1 | `handleMessageStatusBatchUpdate` uses one `INSERT ... SELECT unnest(...) ON CONFLICT DO UPDATE`; fake-Prisma test records the batched ids |
| C2 | `postMailboxItems` uses one `createMany` (32-item cap enforced before the write) |
| C3 | REST and realtime message paths call `upsertMemberships` once per message instead of two queries per recipient; token-first `createOnly` semantics unchanged |
| C4 | history page + one system window (≤ 50); the extra first-system query runs only when the window is full, and neither query joins unused `MessageStatus` rows |
| C5 | `emitEventToUsers` publishes one `nyx:downstream` frame with `user_ids`; profile broadcast dedupes peers |
| C6 | dropped `MessageStatus.@@index([messageId])` (unique-prefix duplicate) and `@@index([status])` (unused, low cardinality); kept `(userId,status)` for the participant proof |
| C7 | `Message.content` is `bytea`; `utils/messageContent.ts` decodes base64url ciphertext / UTF-8 SYSTEM JSON at the API boundary |
| C8 | dropped `Message.@@index([conversationId, createdAt])`; history orders by `seq`, sweeper uses the global `createdAt` index |
| C9 | REST `POST /api/messages` accepts `idempotencyKey`; a hashed Redis slot (24 h) returns the stored message on retry. Realtime already deduped by `(deviceId, tempId)` |

### 44.15a k6 before/after (local sim, 2026-12-09)

Same machine, same account, separate empty databases. Baseline is `git` HEAD
`e2113204` (before C1–C9) built into its own container with a **direct**
Postgres connection; “after” is the working tree in the sim, whose API path is
`server → PgBouncer → Postgres`. The delta therefore includes the PgBouncer hop,
not only C1–C9. Profile: `NYX_MAX_VUS=50`, `NYX_ITER_SLEEP_SECONDS=25`, 0%
errors in both runs. A 100-VU run was rejected as a comparison because the
baseline dropped 17.5% of sends (connection/pool pressure), so its latencies
were not valid.

| Metric | Before | After | Delta |
|---|---:|---:|---:|
| send p50 | 52.1 ms | 60.4 ms | +15.9% |
| send p95 | 82.3 ms | 112.3 ms | +36.5% |
| fetch p50 | 52.9 ms | 42.5 ms | −19.6% |
| fetch p95 | 83.8 ms | 68.3 ms | −18.5% |
| error rate | 0% | 0% | — |

Reading: the batched read path wins clearly; the write path does **not** show a
clean win at 50 VU and includes one 1.34 s send outlier. Because the after path
also adds PgBouncer, this table cannot attribute the write delta to C9 alone.
These are local sim numbers, not a 500-VU production gate; run
`scripts/load/run-relay-load.sh` at 1×/5×/10× before claiming a production
improvement.

### A — encrypted receipt batches (2026-12-09)

| Artifact | Purpose |
|---|---|
| `server/prisma/schema.prisma` | `MessageStatus`/`DeliveryStatus` removed; `ReceiptBatch` stores one opaque sealed batch per acknowledgement, with `readerTag = conversationScopedTag(conversationId, userId)` and a 14-day `expiresAt` |
| `server/src/routes/messages.ts` | `POST /:conversationId/receipts` validates shape, requires read access, checks the relay target, stores the batch, relays `receipt:batch`; `GET /:conversationId/receipts?after=<seq>` pages batches by the monotonic `seq` column; a cold read (no cursor) returns the newest page first, so a busy group's recent ticks are not buried under two-week-old rows |
| `server/src/network/realtimeHandlers.ts` | `handleMessageStatusUpdate`/`handleMessageStatusBatchUpdate`/`handleAck` and every `message:mark_*` case removed; receipts are never a realtime status write |
| `server/src/utils/conversationParticipants.ts`, `server/src/utils/sessionKeyRelayGuard.ts` | Participant proof now reads `ReceiptBatch.readerTag` instead of `MessageStatus.userId`; group write access still requires a membership row |
| `server/src/jobs/messageSweeper.ts` | Deletes expired receipt batches on the same minute cron as messages |
| `web/src/lib/deliveryReceipts.ts` | Seals `{status, readAt, ids}` (no reader identity, §44.13 item 3) to 8 KB, key = group key or 1:1 session key, posts one batch per (sender, session), applies fetched batches, and records my own READ locally |
| `web/src/lib/socketListeners.ts` | `receipt:batch` replaces `message:status_updated`; unknown key/tampered batch is dropped |
| `packages/shared` | `MessageStatus` type → `MessageReceipt` (`DELIVERED` | `READ`, client-only aggregate); `receipt-batches-v1` capability |
| `web/src/store/message.ts`, `web/src/components/MessageItem.tsx` | `receipt` is aggregate and monotonic; a batch from another member only moves messages I sent, so a member never inherits another member's read state; one grey/blue double check instead of a per-member list |
| `web/e2e/receipts.spec.ts` | API contract: non-participant 403, two opaque batches fetched unchanged, shape 400s, target 403 |

Decisions taken in this implementation:

- READ no longer shortens a 1:1 message TTL. The server has no read signal, so
  messages keep the normal 14-day retention. There is no client-driven delete
  request yet (§44.13 item 4).
- The batch is sealed with the group key in groups and with the message session
  key in 1:1. A group member can therefore open another member's batch; that is
  the same trust model as group messages, and the server still sees only opaque
  bytes.
- A stored 1:1 message often carries no session id (the send path writes
  `sessionId: undefined`), so a batch uses the exact session key when the client
  knows it and otherwise any session key of the conversation. The sender tries
  every key it holds when it opens a batch, so the fallback still opens on the
  sender side. Without it a 1:1 receipt would never leave the reader.
- The relay reaches the sender only, so the reader applies its own batch to the
  local store after the POST. Without that, every render that still sees the
  message as unread would post the same READ batch again.
- Batches are padded to 8 KB so their length does not reveal how many message
  IDs they hold.
- The batch carries no reader identity (§44.13 item 3). The sender's client keeps
  one aggregate `receipt` value per message, and the server's per-reader link is
  only the peppered `readerTag` used as participant proof.

Known limits of this implementation:

- The sim ingress load-balances `/api`, `/uploads`, and `/health` across
  `server` and `server-b` with a sticky `nyx_sim_backend` cookie; `/socket.io`
  still goes to the single `relay` process. Production nginx/Cloudflare must
  keep sticky sessions for the socket.io upgrade path.
- `ops/prometheus/file_sd/{patroni,etcd,pgbouncer}.json` are committed. The sim
  runs `prometheus-pgbouncer-exporter` (`pgbouncer-exporter` service), so
  `NyxPgBouncerSaturated` has real `SHOW POOLS` data there; the VPS still needs
  the exporter package/unit installed (`ops/ha/README.md`).
- `scripts/ha/pgbackrest-restore-drill.sh` restores from an S3-compatible
  repository (LocalStack behind a TLS proxy) and proves PITR: the row before
  the target returns, the row after it does not. The older
  `postgres-pitr-drill.sh` remains the credential-free local-archive drill.
- k6 numbers are recorded in §44.15a above. They are a 50-VU local sim run with
  different DB paths, not a 500-VU production gate.
- A, B (paged prekeys), C (view-once in Redis), and G (push challenge) are
  implemented; §44.13 item 3 is decided (aggregate receipts only, no per-member
  read-by). No Signal-inspired item in this list is still only planned.

### B — paged one-time prekeys (2026-12-09)

| Artifact | Purpose |
|---|---|
| `server/prisma/schema.prisma` | `OneTimePreKey` replaced by `PreKeyPage`: `startKeyId`, `endKeyId`, concatenated `pqPublicKeys`, `nextIndex`; ids are implicit (`startKeyId + i`), no `createdAt`; `Device.preKeyPages`; the only index is `@@unique([deviceId, startKeyId])`, which also serves the claim's `ORDER BY startKeyId` |
| `server/src/utils/preKeyPage.ts` | `packPreKeyPage` validates size (≤100), non-negative consecutive ids and exact 1216-byte X-Wing keys; `claimOneTimePreKey` is one atomic `UPDATE ... nextIndex + 1` that waits for the page row lock (`FOR UPDATE`, **not** `SKIP LOCKED`: a page holds many keys, so skipping would answer “no keys” while it still has dozens — verified on a scratch Postgres, 0 rows with `SKIP LOCKED` vs the next index without), deleting the page once it is exhausted; `countRemainingPreKeys` sums `endKeyId - startKeyId + 1 - nextIndex` |
| `server/src/routes/keys.ts` | `POST /upload-otpk` packs the request into a page, answers 200 for an overlapping page (retry) and for the unique-constraint loser of a concurrent duplicate; `GET /count-otpk` uses the remaining-key sum; `DELETE /otpk` and the identity-rotation cleanup delete pages; both bundle paths call `claimOneTimePreKey` |
| `web/src/utils/crypto.ts` | `OTPK_BATCH_SIZE` 20 → 50, so one refill is exactly one page; wire shape and thresholds unchanged |
| `server/tests/preKeyPage.test.ts`, `preKeyPageUpload.test.ts`, `keyBundle.test.ts`, `tier2Residual.test.ts` | packing/slicing rules, route retry and race over real HTTP, atomic claim statement, no timestamp column, quota-before-claim order |

Trade-off recorded while implementing: the planned `keys Bytes // [keyId, key]`
column was dropped in favour of implicit ids, which removes the array column and
the parsing loop. A crash after `nextIndex + 1` loses one key, and unused keys at
the end of a replaced page are discarded — both acceptable.

### C — view-once state in Redis (2026-12-09)

| Artifact | Purpose |
|---|---|
| `server/prisma/schema.prisma` | `MessageViewOnceOpen`, `MessageViewOnceRecipient`, and `Message.isViewed` removed; `Message.isViewOnce` is the only view-once column left, so a dump can no longer see who opened what |
| `server/src/utils/viewOnceState.ts` | sole owner of `viewonce:{id}:recipients` / `viewonce:{id}:opened`: filters recipients through the participant proof minus the sender, stores only `conversationScopedTag` values, clamps the TTL to `expiresAt + 1 h` (max 14 days + 1 h), and reads opened state per reader |
| `server/src/routes/messages.ts` | send path records the recipient tags with TTL; the token open route marks the opener, deletes a 1:1 message on any open and a group message only when every recipient opened |
| `server/src/routes/messages.ts` | history masking is one `Promise.all` of `SISMEMBER` over the page's view-once ids (no Postgres query); the REST send path records recipients |
| `server/src/utils/metrics.ts` | `nyx_viewonce_finalize_total{result}` with `direct`, `completed`, `pending` — event-only, no message ids |
| `server/src/lib/temporalBuckets.ts` | the two view-once timestamp entries removed with their tables |
| `server/tests/viewOnceState.test.ts`, `realtimeAuthorization.test.ts`, `temporalBucket.test.ts`, `schemaPrivacy.test.ts` | opaque tags, TTL clamp, complete only on the last open, idempotent reopen, addressed check without Redis, no timestamp column |

Limits recorded in §44.7.3: a Redis restart or eviction loses `opened` (a
recipient can reopen); a Redis failure never deletes the message — the group row
survives until `expiresAt`; unsend and the sweeper do not delete the keys, TTL
does. Nothing here is promised as durable.

### G — push-endpoint challenge verification (2026-12-10)

| Artifact | Purpose |
|---|---|
| `server/prisma/schema.prisma` | `PushSubscription.verifiedAt DateTime?`; NULL = unverified, never used for a message push, removed by cleanup after 24 h |
| `server/src/utils/pushChallenge.ts` | `push:challenge:<sha256(deviceId + endpointSealed)>` → 32-byte hex challenge, TTL 300 s; constant-time compare; the key is deleted on a match, so a replay fails; Redis errors fail closed |
| `server/src/network/realtimeHandlers.ts` | `push:subscribe` keeps `verifiedAt` only for the same device and otherwise stores an unverified row, then sends the challenge; `push:verify` checks shape, allowlist, rate limit (10/min), the stored `(endpointSealed, deviceId)` row, burns the challenge and sets `verifiedAt` |
| `server/src/utils/sendPushNotification.ts` | `sendPushNotifications` filters `verifiedAt != null`; `sendPushVerificationChallenge` opens the sealed endpoint and sends `{type:'PUSH_VERIFY', data:{challenge}}` |
| `server/src/jobs/cleanup.ts` | `push_subscription` step removes unverified rows older than 24 h; reported as `pushSubscriptions` |
| `packages/shared` | `PushVerifyPayload` + `push:verify` event and schema (hex challenge, 64 chars) |
| `web/src/sw.ts`, `web/src/App.tsx` | the SW forwards the challenge to open windows and shows no notification; the always-mounted shell echoes it as `push:verify` on the authenticated socket (a Settings-only listener lost the challenge when the page unmounted) |
| `server/tests/pushChallenge.test.ts`, `pushPayload.test.ts`, `cleanup.test.ts` | binding without leaking the endpoint/device id, wrong value rejected, replay rejected, Redis failure fails closed, challenge payload has no identity, 24 h expiry threshold |

Not proven: a real push through FCM/APNs. The manual staging check with VAPID
keys stays open, and no fake provider path was added to E2E.

## 44.16 H — Anonymous send and read (implemented)

NYX hides content, size, timing, and the sender **at rest**: `Message.senderId` is
`null` for 1:1 and a group pseudonym for groups, `Message.content` is `bytea`
ciphertext, and `conversationScopedTag()` keeps receipt and view-once tags
unlinkable. Before H it did not hide the sender **while sending**: `POST
/api/messages` authenticated with the session JWT and derived `const senderId =
req.user.id`, and the read side used `canReadConversation`, so the server knew
which account submitted or fetched which conversation and when. H replaces the
REST send and fetch halves with the membership token, so those calls hide the
account behind an opaque membership. At that point the realtime socket still
carried presence/typing under the account JWT; §44.16.8 closes that path too.

Signal closes that gap with sealed sender: the envelope carries a sender
certificate that the recipient verifies, and the server accepts the submission
through `MessagesAnonymousGrpcService` / `MessageController` without resolving the
account. NYX has the raw material for an equivalent: membership is already
token-first. `UserHiddenConversation` stores `tokenHash` = SHA-256 of a 256-bit
client token, keeps `userId` as a sealed routing identity with no FK to `User`, and
that token already authorizes the unauthenticated `POST /api/groups/sync` and the
group mailbox. Neither the send path nor the history route uses it for authorization.

### 44.16.1 Options

| # | Option | What the server learns per request | Cost and risk |
|---|---|---|---|
| H1 | Token-first send and read | that a valid conversation token submitted or fetched, not which account | medium: authorization rewrite on send, history, receipts and view-once; rate limits keyed on the token epoch |
| H2 | OHTTP + scoped Privacy Pass token | neither the account nor the client IP; only that an anonymous client used the relay | high: needs message upload through the OHTTP gateway, one 8 KB ciphertext body per message, and a relay that is separated from the API host |
| H3 | Signal-style sender certificate + unidentified access key | an anonymous credential; the recipient verifies the sender | high: depends on account identifiers and key distribution NYX deliberately does not store |

H1 first, then H2. H3 is not copied: it presumes a phone-number account model and a
per-account access key that the server can hand out, both of which contradict the
current identity design (`docs/10` §10.17).

### 44.16.2 Frozen contract

The wire and the authorization rules are fixed here so implementation does not
redesign them later. Every request that acts inside a conversation carries:

| Header | Value |
|---|---|
| `X-Nyx-Conversation-Token` | the 256-bit token the client already holds (base64url) |
| `X-Nyx-Token-Epoch` | the `tokenEpoch` the client believes is current |
| `X-Nyx-Token-Time` | unix seconds; rejected outside a 60 s window |
| `X-Nyx-Token-Proof` | `base64url(HMAC-SHA256(token, method ‖ path ‖ sha256(body) ‖ timestamp))` |

Rules:

1. Lookup is `UserHiddenConversation.tokenHash = sha256(token)`; then the path's
   `conversationId` must match the row, `tokenEpoch` must equal `X-Nyx-Token-Epoch`,
   and `expiresAt` must be in the future. The server never resolves `userId`.
2. Errors are distinct so the client can react instead of guessing:
   `TOKEN_AUTH_REQUIRED` (401), `TOKEN_PROOF_INVALID` (400), `TOKEN_EPOCH_STALE`
   (403 — refetch metadata and retry once), `TOKEN_EXPIRED` (403),
   `TOKEN_CONVERSATION_MISMATCH` (403).
3. Routes that move onto the token: `POST /api/messages`,
   `GET /api/messages/:conversationId`, `POST /:conversationId/receipts`,
   `GET /:conversationId/receipts`, `POST /api/messages/:conversationId/view-once-opened`,
   and `GET /api/conversations/:id/metadata`. Group sync and the mailbox are
   already token-based. Normal UI sends use the REST submit (the account socket
   `message:send` and the socket view-once event were deleted from both relays;
   `CHAT_MESSAGE` is now inbound-only). `GET /api/conversations/sync?ids=` is not
   moved but deleted (§44.16.4), together with its `Device` → `SessionKey`
   backfill branch.
4. `senderIdForStorage()` receives no account id: 1:1 stays `null`, groups keep the
   pseudonym the client sends.
5. Rate limits and PoW counters key on `tokenHash + tokenEpoch`. Account-scoped routes
   (settings, keys, KT, profile) keep their account limits.
6. The token is a bearer secret for the whole conversation. No request logger
   prints headers; do not add a header dump. (The old unused `redactHeaders`
   helper was removed instead of leaving a test that proved nothing.)
7. Rotation and kick revoke both halves at once, because the row stops resolving.

### 44.16.3 Opaque reader tag

View-once masking and receipt batches derive a reader label from the account today:
`conversationScopedTag(conversationId, userId)`, computed server-side from the JWT
(`server/src/utils/atRestSecrets.ts:444`, used in `viewOnceState.ts` and
`sessionKeyRelayGuard.ts`). Anonymous fetch removes the account that derivation
needs, so membership carries the same peppered tag the readers already derive:

```prisma
model UserHiddenConversation {
  // ...
  readerTag String @unique // conversationScopedTag(conversationId, userId)
}
```

- Generated server-side when a membership is created (invite accept, group join, 1:1
  bootstrap). The client never sees or sends it: the token is the only handle, the tag
  is what the server stores beside content.
- One row per `(userId, conversationId)`, so the tag is conversation-scoped and
  unlinkable across conversations without a pepper.
- Deliberately reuses the existing derivation, so one value works in the
  `viewonce:{messageId}:recipients` / `:opened` sets, `ReceiptBatch.readerTag`, and
  the participant proof in `utils/sessionKeyRelayGuard.ts`. A second, random
  namespace made socket opens invisible to token reads and broke receipt-based
  participant proof.
- No backfill: pre-launch, `prisma db push` adds a unique column to an empty table.
  If rows ever exist, fill the column from the token row before adding the index.

### 44.16.4 Conversation list becomes client state

There is no `GET /api/conversations` route, and "which conversations does this
account have" is already answered on the client: `loadConversations()`
(`web/src/store/conversation.ts:243`) reads its own SQLite store, asks `POST
/api/groups/sync` (token, no cookie) for discovery, and then hydrates metadata
through `GET /api/conversations/sync?ids=` with a JWT.

H deletes that JWT hydration route (`routes/conversations.ts:88`) and its
`backfillIds` branch, which discovers ids through `Device` → `SessionKey` by
`req.user.id`. Per-conversation metadata is read through `GET
/api/conversations/:id/metadata` with the conversation token. There is no JWT
fallback: a group token lives inside the encrypted metadata, so a device gets it
from the conversation event, link history or `.nyxbak`; if that blob is absent,
the refresh fails closed. No send/read/history/receipt/view-once/metadata path
uses the account. Consequences:

- The client's SQLite store is the source of truth for the list, its order and its
  metadata; `encryptedMetadata` arrives with the conversation payload, not from a
  list route.
- A new device bootstraps from the encrypted link history / `.nyxbak`, which already
  carries the conversation set. Nothing about memberships is fetched by account.
- This makes J2 (drop `lastMessageAt`, §44.18.2) a prerequisite rather than a cleanup:
  with the sync route gone its `orderBy [{ lastMessageAt }, { id }]` has no reader,
  and ordering is purely local.
- Residual, stated plainly: at link time the server still sees device↔account, and the
  relay still routes by the sealed `userId`. Anonymous read hides *which account read
  which conversation when*, not that the device exists.

### 44.16.5 Risks and mitigations

| Risk | Mitigation |
|---|---|
| Stolen token = send and read as a member | per-conversation scope, short TTL, epoch rotation (24 h / 500 messages), kick deletes the row; the same exposure anonymous sync already accepts |
| No account to ban on abuse | ban the token hash and its epoch; invites and PoW still gate new memberships; report flow stays sealed |
| Token is now a read credential by design | it only opens one conversation and at most 14 days of content; never reuse a token across conversations; revocation is the only control, so rotation stays cheap and automatic |
| Replay of a captured request | proof binds method, path, body hash and a 60 s window; C9 idempotency dedupes a repeated POST |
| Listing and bootstrap | link history carries the set; losing every device means rejoining by invite, the same as losing an account today |
| KT and profile flows | unaffected — they run on their own account-scoped endpoints |

### 44.16.6 Gates

- Authorization tests: valid token accepted for send and fetch, rotated/expired/kicked
  token rejected, cross-conversation token rejected, proof mismatch rejected, stale
  epoch returns the documented code.
- Privacy tests: a dump audit that fails if a message, receipt or view-once row
  attributes content to an account; `readerTag` appears in no unauthenticated
  client payload, URL or log line. The authenticated presence GET returns the
  member tag map so the client can map opaque presence events to local users.
- E2E: send and fetch after rotation, fetch after kick fails, another client reads
  with the shared token.
- Load: token-only auth at 1x and 5x with the existing k6 profile. 1x (500 VU)
  passes; 5x needs a host/load-generator pair with headroom — the 4-core local
  box saturates before the latency gate (auth itself: 0 relay errors).
- OHTTP: once I lands, fetch goes through the gateway too — the request is sessionless,
  so it qualifies.
- Document the residual: the relay still sees IP and timing unless the request rides
  OHTTP (I).

### 44.16.7 Shipped (2026-12-10)

| Piece | Where | State |
|---|---|---|
| Proof verifier (headers, 60 s window, five error codes, no account lookup) | `server/src/utils/conversationAuth.ts` | done, 10 tests |
| `UserHiddenConversation.readerTag` (peppered per-membership tag, same value the receipt/view-once readers derive) | `server/prisma/schema.prisma`, `server/src/utils/routingIdentity.ts` | done; existing rows are not backfilled (pre-launch) |
| `readerTag` returned by the token lookup instead of an account | `server/src/utils/conversationAuth.ts` | done |
| JWT conversation list deleted, together with the `Device` → `SessionKey` backfill | `server/src/routes/conversations.ts`, `web/src/store/conversation.ts`, `web/src/main.tsx` | done |
| 1:1 token, derived deterministically from the account master seed and the conversation id, then enrolled (`POST`, groups rejected) with epoch discovery (`GET`) at `/api/conversations/:id/membership-token`; `POST /api/auth/logout-all` bumps every membership epoch so a retired device loses REST access and only a live JWT can recover it | `server/src/routes/conversations.ts`, `server/src/routes/auth.ts`, `server/src/utils/routingIdentity.ts`, `web/src/lib/groupPseudonyms.ts` | done, 5 tests |
| Raw body kept for the proof; token headers in CORS and exempt from cookie CSRF | `server/src/app.ts` | done |
| Token auth on send, history and both receipt routes; `canReadConversation` removed there; rate limit/dedupe keyed on `tokenHash + epoch`; `readerTag` used for receipts and view-once | `server/src/routes/messages.ts`, `server/src/utils/viewOnceState.ts` | done |
| Client proof (`METHOD ‖ path ‖ sha256hex(body) ‖ timestamp`), 1:1 enrollment, sealed SQLite credential, epoch cached from anonymous group sync, stale-epoch retry | `web/src/lib/conversationAuth.ts`, `web/src/store/conversation.ts` | done, 7 tests |
| Client call sites (history, receipt post/fetch, agent tool, E2E helpers) | `web/src/store/message.ts`, `web/src/lib/deliveryReceipts.ts`, `web/src/main.tsx`, `web/e2e/` | done |
| Normal UI send via token REST with relay, push and idempotent retry | `web/src/store/message.ts`, `server/src/routes/messages.ts`, `server/src/utils/sendPushNotification.ts` | done; socket `message:send` deleted from gateway and WebTransport dispatch |
| View-once open via token REST (`message:viewed` / deletion) | `server/src/routes/messages.ts`, `web/src/components/Lightbox.tsx` | done; account socket event deleted, 3 route tests |
| Metadata read via token only, no JWT bootstrap fallback | `server/src/routes/conversations.ts`, `web/src/lib/conversationAuth.ts` | done |
| Token headers never enter a log line (no request logger prints headers; the old unused redactor was deleted) | `server/src/utils/logger.ts` | done |
| E2E rotation/kick/second-client + token-only k6 harness with a token pool | `web/e2e/receipts.spec.ts`, `scripts/load/`, `server/scripts/load-test-user.ts` | done; E2E passed 2026-12-11 (rotation, kick, second client); k6 1x passed, 5x blocked by host capacity |

Load evidence (2026-12-11, local 4-core/7.6 GB): 1x = 500 VU, send p95
54.26 ms, fetch p95 35.03 ms, 0% errors. 5x in one conversation = 2,500 VU,
send p95 21.57 s, fetch p95 7.5 s, `nyx_relay_errors` 32.93% (`dial: i/o
timeout`). 5x sharded over five conversations = 5 × 500 VU, auth stayed clean
(`nyx_relay_errors` 0%) but `http_req_failed` was 8.13–9.42% (send p95 ≈ 25 s,
fetch p95 ≈ 18 s) with load average ≈ 3.8. The 5x failures are host saturation,
not token auth; re-run on a separate load generator and a host with headroom
before calling the 5x latency gate met.

Residual: the relay still sees IP and timing unless the request rides OHTTP (I).
A newly linked device still shows device↔account at link time. Every in-conversation
path, including metadata refresh, is token-only; a missing group metadata blob
fails closed rather than falling back to the account. Presence/typing no longer
use the account socket; their remaining residual is the polling cadence and IP
unless OHTTP is enabled (§44.16.8).

### 44.16.8 Presence and typing without an account socket (implemented)

| Artifact | Purpose |
|---|---|
| `server/src/routes/presence.ts` | `GET /api/presence/:id` (member tag map + online snapshot + roster revision), `POST /:id/poll` (4 s token-authenticated long poll and heartbeat, body `{since}` so the roster is only resent when the revision moved), `POST /:id/typing`, `POST /:id/away`; per-token 30/min limiter keyed `tokenHash:tokenEpoch`, `presenceLimiter` owns the prefix so `/api/presence` no longer spends the general budget; no `requireAuth`, no `req.user` |
| `server/src/realtime/presenceHub.ts` | online lease per **readerTag** in a Redis sorted set (`45 s` TTL), one range removal per expired window, `join`/`leave`/`typing` events with no userId or conversationId in the payload, Redis pub/sub fan-out so any API replica can serve any poller; at most 2 parked polls per tag and 512 per conversation (429 `PRESENCE_BUSY` beyond) |
| `server/src/utils/conversationPresence.ts` | resolves the token-first roster and session-key fallback to `{userId, tag}` locally; the map never enters Redis or a relay envelope |
| `web/src/lib/presenceChannel.ts`, `web/src/hooks/usePresenceChannel.ts` | one channel per **open** conversation only (an inbox-wide subscription would exceed the API budget; no multiplexing tokens), revision-based long poll + heartbeats, typing POST, `pagehide` away, exponential backoff and a 30 s pause on 429; optional OHTTP with `withToken:false` |
| `web/src/store/presence.ts` | maps opaque tags to local userIds for the existing online/typing UI |
| `packages/shared` | `TransportOpCode.PRESENCE`, `presence:*`/`typing:*` socket events and `PresenceSyncPayload` removed; presence never traverses the sidecar or `nyx:downstream` |
| Tests | `conversationPresence`, `presenceHub`, `conversationAuth` CSRF exemption, OHTTP allowlist, web presence store |

Review pass 2026-12-11 closed four gaps in this section: inbox-wide polling spent the
shared API budget, long polls had no waiter cap, view-once opened when the Redis
recipient set was missing (groups now fail closed), and `logout-all` left 1:1
membership tokens valid for their full 7-day TTL.

Threat-model effect: the relay no longer learns which account is typing to which
conversation. The API still sees the conversation/token pair that authorises the
channel, and without OHTTP it sees the client IP; enabling OHTTP moves both
presence/typing paths through the relay with no account bearer. Presence is
intentionally conversation-scoped, so a member of a group can see that another
member is online without the server exposing a global account roster.

### 44.16.9 Membership proof requires the target's own token (implemented 2026-12-12)

A `UserHiddenConversation` row used to be treated as proof that its target belongs
to the conversation. Two writers create rows for someone else: the invite route
(`POST /:id/participants`, `createOnly`) and the send route, which writes a row so
the recipient can read the message. Because `proveParticipant` accepted any row,
any group member could add a stranger's account id and then relay
`conversation:new`/evicted ciphertext to it — a victim who never joined, cannot
decrypt, and cannot leave cleanly.

Rows now carry `verifiedByTarget` (default `false`):

- `true` only when the target itself proves the row with its **account session**:
  it enrolled its token (`POST /:id/membership-token`, the route that flips the
  flag), or the row was created for the conversation creator at creation time.
  A token-authenticated request never flips it: the inviter picks the invitee's
  token (`deliveryTokens`), so presenting a token says nothing about the target.
  A group member enrolls the creator-issued token it already holds; a token that
  does not match the row is refused (409).
- `proveParticipant` and the message roster filter (`filterConversationMembers(...,
  { verifiedOnly: true })`) count verified rows only. An invite-created row is a
  delivery address, not membership.
- The send route no longer adds the rows it just wrote to its proven-roster set, so
  a sender cannot turn its own write into proof in the same request.
- Notification targeting and mailbox delivery keep using unverified rows; they are
  addressed to a token holder and do not widen who can be relayed to.
- Group key routing threat analysis (2026-12-21): an invite row is written only by
  an authenticated group member (create/invite route), so it proves the server
  recorded an invitation, not that the invitee controls the account. It is used
  only to bootstrap keys (`group:request_key` from an invitee, `group:fulfilled_key`
  to an invitee) before the invitee enrolls its token; the fulfiller must be a
  verified participant, and a group admin may not address a requester without a
  membership row or verified participant proof. Tests: `realtimeAuthorization.test.ts`
  (admin cannot bypass requester check), `realtimeHandlers.test.ts` (invite
  requester allowed, invite fulfiller rejected), `conversationParticipants.test.ts`.

Residual, stated plainly: creating a *new* conversation with someone still writes
`SessionKey` rows for their devices (the conversation creator supplies the
initial session), so a stranger can be pulled into a fresh 1:1 or group. That is
inherent to "start a chat by account id" and is not what this gate covers; it
covers adding strangers to an *existing* group after the fact.

## 44.17 I — OHTTP by default for sessionless REST (implemented 2026-12-11; latency measured on the sim stack 2026-12-12)

OHTTP is implemented and fail-closed, but gated behind `VITE_OHTTP_ENABLED === '1'`
(`web/src/lib/ohttpClient.ts`), so a default build is not using it. Covered call
sites today: user search (`web/src/lib/userSearch.ts`), `POST /api/groups/sync`
(`web/src/lib/groupSync.ts`), PIR query and manifest (`web/src/lib/pirClient.ts`,
`pirManifest.ts`), and KT search (`web/src/lib/ktBundleProof.ts`). `privacyPass.ts`,
`ohttpPin.ts`, `privacyEvidence.ts`, and `PrivacyStatusPage.tsx` already exist to
report the state; they must not report "protected" for a build where the flag is off.

The change is to make the covered set the default: pin the gateway config, keep the
fail-closed behaviour (no silent direct fallback), and measure the added latency
before enabling it in the sim profile. Send and history join the covered set once H
lands: those requests carry a conversation token instead of a session cookie, so OHTTP
can hide the network source as well. Account-scoped REST (keys, profile, KT, settings)
stays on the normal path, because OHTTP cannot hide an identifying JWT.

Open decisions:

- Gateway and relay operator separation: on the 5-host tier the relay must not share
  a host with the API (it does not today; `docs/10` §10.1).
- Latency budget: one extra round trip per call; measure before turning it on for
  group sync, which already runs in the background.
- Failure UX: a down gateway must produce a clear error, not a retry that leaks the
  request. The existing fail-closed behaviour is the model.
- Evidence: `PrivacyStatusPage` must reflect the compiled default, not an env var
  that happens to be set on one machine.

Gates: E2E with the gateway down (request fails, no fallback), a counter for OHTTP
success/failure without identifiers, and the sim stack with the separate relay.

**Shipped (2026-12-11).** `ohttpEnabled()` now returns true unless
`VITE_OHTTP_ENABLED=0`, so the covered set is the compiled default: user search,
`POST /api/groups/sync`, KT search, PIR query/manifest, and presence/typing
(`presenceChannel` passes `viaOhttp: true`). Since 2026-12-19 the token-scoped
message/receipt/ack/view-once/metadata routes are also in
`OHTTP_DEFAULT_ALLOWLIST` and every call site passes `viaOhttp: true`; JWT-only
routes (for example `DELETE /api/messages/:id`) stay outside the allowlist
(`docs/45` §45.4 G1).
`groupSync` and `ktBundleProof` no longer retry on the direct path when the
envelope fails: a transport error or a non-2xx answer is reported to the caller,
and KT shows `unavailable`. `collectPrivacyStatus` asks the same function, so the
privacy page reports the compiled default rather than an env value on one machine.
**Measured (2026-12-12).** `scripts/measure-ohttp-latency.mjs` replays the full
client path (HPKE seal, relay POST, HPKE open) against the sim stack and compares
it with a direct request to the same allowlisted URL. 20 iterations per target,
after 3 warmups:

| Target (inner status) | Direct mean / p50 / p95 | OHTTP mean / p50 / p95 | Added |
| --- | --- | --- | --- |
| `GET /api/keys/prekey-bundle/…` (401) | 26 / 23.2 / 45.8 ms | 251.3 / 216.5 / 366.4 ms | +225.3 ms |
| `POST /api/groups/sync` (200) | 27 / 25.4 / 46.2 ms | 155.5 / 154.9 / 192.4 ms | +128.5 ms |

Mean added round trip across the two targets: **176.9 ms**. The relay leg
dominates (177 ms and 108 ms; seal 61/39 ms, open 13/8 ms), so the cost is the
extra hop, not the hybrid KEM. Caveats: the sim relay, gateway and API share one
host over loopback, so this is a local baseline, not a WAN number, and the
gateway leg was inflated while the sim API container was restarting (the harness
retries a transient 5xx and prints how many samples it retried). Group sync runs
in the background and tolerates 128 ms; interactive search and KT pay it per
request. Rerun with `node scripts/measure-ohttp-latency.mjs --iterations 20`.

**Rerun (2026-12-23, local sim stack, 30 iterations).** GET prekey-bundle direct
mean 12.3 ms / OHTTP 118.7 ms (+106.4 ms); POST groups/sync direct mean 11.7 ms /
OHTTP 81.5 ms (+69.8 ms); mean added round trip **88.1 ms**. Same loopback
caveat: this is a local baseline, not a WAN measurement.

**Runtime availability (2026-12-12, hardened).** `ohttpServerAvailable()` probes
`/api/ohttp/config` once and **throws on any failure, including 404**: a blocked or
missing config path needs a failing request, not a quiet direct-path retry that
would reveal the account↔hash link the envelope hides. The only way to use the
direct path is a build with `VITE_OHTTP_ENABLED=0`. A self-host without
`OHTTP_ENABLED` must therefore set that flag; otherwise group sync, KT search,
user search and conversation-token requests fail visibly.

## 44.18 J — Conversation metadata minimization (J1/J2 implemented 2026-12-11; J3/J4 are constraints)

`Conversation` is an opaque technical anchor, not a social graph: membership lives in
`UserHiddenConversation` with a sealed `userId` and a unique `tokenHash`, and there is
no FK from membership to `User`. Two pieces of it still deserve a hard look.

### 44.18.1 J1 — split group state into `GroupState`

Group-only columns on `Conversation` are `isGroup`, `encryptedMetadata`, `authSecret`,
`groupEpoch`, `groupTokenExpiresAt`, `epochRotatedAt`, and `adminSecretHash`. For a
1:1 conversation every one of them is `NULL`, and `isGroup` is `false`. Moving them to
a `GroupState` row keyed by `conversationId` (same cascade) leaves 1:1 rows with `id`
and `messageSeq` only, which is the minimum the timeline needs. It also makes "does
this conversation have group state?" a row existence check instead of seven NULL
columns, and shrinks a dump by not carrying group columns for the majority of rows.

Cost: one join (or one extra query per group operation) on the group paths only;
`@nyx/shared` conversation types, `toConversation`, epoch rotation, the
`409 MEMBERS_REMAIN` gate, and admin capability checks all move with the columns.

**Shipped (2026-12-11).** `GroupState` now holds `encryptedMetadata`, `authSecret`,
`groupEpoch`, `groupTokenExpiresAt`, `epochRotatedAt` and `adminSecretHash`, keyed by
`conversationId` with a cascading relation. The row's existence is the group flag, so
`Conversation.isGroup` is gone and a 1:1 row keeps only `id`, `messageSeq` and coarse
timestamps. Every group read selects `groupState`; rotation updates it inside the same
transaction; the purge gate answers `400 Not a group` when the row is absent. The wire
shape is unchanged (`isGroup` and `encryptedMetadata` are still in the sync payload and
the client contract). `groupTokenExpiresAt` and `epochRotatedAt` are bucketed with the
same 15-minute clock as the other timestamps. Schema change only: `prisma db push`
creates the table and drops the old columns, and pre-launch needs no data backfill.

### 44.18.2 J2 — drop `lastMessageAt`

`lastMessageAt` is a 15-minute bucket of the last activity. Its only server-side
consumer is the chat-list ordering in `server/src/routes/conversations.ts:142`
(`orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }]`); it is written in the send
transaction in `routes/messages.ts` and `realtimeHandlers.ts`, selected into the sync
payload by `server/src/utils/groupSync.ts`, and nothing else reads it. The client
already orders locally: `web/src/lib/localOrderKey.ts` documents local order keys
precisely because these timestamps are bucketed, and `web/src/lib/shadowVaultDb.ts`
states that `lastMessageAt` is not used for local ordering.

Dropping it removes a per-conversation activity signal from the database and one
index. The trade-off: the server can no longer return a pre-sorted chat list. Options,
in order of preference:

1. Client sorts by its local order key (already implemented); the server returns rows
   in a deterministic but meaningless order (for example `id`).
2. Server sorts by the newest message it already has to include in the payload, if the
   query is extended to return one row per conversation — an aggregate, so it costs
   the very thing C4/C8 removed.
3. Keep a coarse `lastMessageSeq` per conversation, which leaks activity count rather
   than time. Not recommended.

Fresh-device bootstrap is the only case that suffers: a new device sees conversations
unordered until it fetches the first page of each. The doc must state that, and the
client must not rely on server order. `createdAt` stays (bucketed, no functional
consumer found in `server/src/jobs/cleanup.ts` today) unless a later change proves it
unused.

**Shipped (2026-12-11).** The column and its index are gone from `schema.prisma`. The
send transaction no longer writes it, `groupSync` no longer selects it, and
`temporalBuckets` no longer declares it. The client already ordered locally, so the
vault stops storing it too and `bucketLocalTimestamp()` is removed with its tests.
Backups, the restore fixtures and `client-restore-drill.sh` drop the field; a dump
restored from an older database still loads because the drill selects named columns.
Consequence, stated in docs/28: a fresh device receives conversations in no
particular order until it loads each first page.

### 44.18.3 J3 and J4

- **J3:** never add derived counters (message count, member count, unread count) to
  `Conversation`. Each one is an activity graph the server does not need, and each one
  has to be kept correct under concurrency.
- **J4:** keep the FK cascade. Deleting one conversation row is the only atomic purge
  NYX has: it removes `Message`, `SessionKey`, `UserHiddenConversation`, and
  `GroupMailboxItem` in one statement. Removing the parent would turn that into four
  manual deletes and orphan rows on a crash.

### 44.18.4 Blast radius and order

Schema and `@nyx/shared` types; `routes/conversations.ts` (list, sync, leave);
`utils/groupSync.ts` select; `mappers.ts`; client store and
`web/src/lib/storage/types.ts`; the `.nyxbak` backup format and
`web/scripts/client-restore-drill.ts`; link-history archive; `temporalBuckets.ts`;
`docs/09`, `docs/15`, `docs/28`; tests `groupSync`, conversations route,
backup/restore, and `temporalBucket`.

Order: J2 first (small, reversible, client already sorts), then J1 (schema move, needs
a migration and an epoch-rotation regression test). Neither belongs in the HA phase.

## 44.19 K — Assurance: external review and dump-replay drill (drill implemented; review open)

Every privacy claim in this repository is currently backed by internal review
and design arguments. That is not the same as an external audit, and
"more private than Signal" cannot be asserted without one.

Two deliverables:

1. **External review** of the parts that are hard to reason about: KT v2 (ML-DSA log,
   auditor, gossip), OHTTP/PIR (two-server XOR-PIR, manifest pinning), the SPQR braid,
   at-rest sealing (`ENC2`, AAD, key ring), H REST sender-anonymity, and the
   token-scoped presence/typing channel. Scope, not dates.
2. **Dump-replay drill**, repeatable per release: seed a database through the real
   API, take `pg_dump`, and run an automated checklist that fails on any raw
   identifier or cross-conversation link. Extend `server/src/utils/dumpAudit.ts` and
   `server/scripts/privacy-dump-audit.ts`; mirror the structure of
   `scripts/client-restore-drill.sh` so the check runs in CI against a seeded DB rather
   than a hand-written fixture. The drill also proves the group-only
   `Message.senderId` scoping check is not vacuous (1:1 token sends store NULL).

Until both exist, the honest statement is "designed for X, not yet independently
verified". The drill is also what catches a regression when someone adds a column
that stores an identifier.

## 44.20 L — Candidates from Signal examined and deferred

A second pass over `Signal-Server` (checkout `e2113204`) for anything else
worth adopting. Verdicts, not a backlog:

| Signal artifact | Verdict | Reason |
|---|---|---|
| `pagedKemKeys` / `KEMPreKeyPage` | adopted (B) | one row per page, claim one |
| `MessagesManager` / `MessageStream` receipts | adopted (A) | receipts as E2EE batches |
| `MessagesCacheRemoveRecipientViewFromMrmDataScript` | adopted (C) | view-once state in Redis |
| `ReportMessageDynamoDb` (hash + TTL) | adopted (D) | no report body server-side |
| `deletedAccounts` + 30-day TTL | adopted (E) | username tombstone |
| `VersionedProfileV1` / `Profiles` | adopted (F) | monotonic `profileVersion` |
| `VerificationController` push challenge | adopted (G) | one-time challenge per endpoint |
| `MessagesAnonymousGrpcService`, sealed sender | adopted (H, REST; presence/typing follow-up) | token-authorized REST send/read and token-scoped presence/typing; only relay IP/timing remains unless OHTTP is enabled |
| `deletedAccountsLock` | adopted (implemented 2026-12-12) | serializes delete-vs-register so a tombstone cannot race a re-registration; `lockUsername()` in `server/src/utils/deletedAccount.ts` takes the lock first in both transactions |
| `changeNumberWaitingPeriods` | candidate | NYX analog is a username-change cooldown; only useful if username changes become self-service |
| `appleDeviceChecks` / DeviceCheck | candidate, needs privacy review | adds a vendor attestation signal; acceptable only as an abuse input, never as identity, and it must not become a stable device id |
| `RateLimitChallenge` | not adopted | NYX already uses proof of work for registration and a Redis Lua limiter |
| `Account` JSON blob with optimistic lock | rejected | conflicts with 18 sealed relational models and Prisma transactions |
| per-device envelope queues (`MessagesDynamoDb`, `FoundationDbMessageStore`) | rejected | N ciphertext copies per group message and no server-side catch-up |
| `MultiRecipientMessageProvider` | rejected | optimizes the queue model NYX does not use; one row per message is cheaper and leaks less |
| phone-number identifiers (`accounts.P`, `phoneNumberIdentifiers`) | rejected | the identifier NYX deliberately removed |
| server-side backups (`backups`, `backupVoucher`) | rejected | NYX exports a client-side `.nyxbak`; a server copy would be a new breach target |
| `RemoteConfig`, `clientReleases` | out of scope | operational config, not user data |

Nothing here is scheduled. H, I, J, and K each need their own design review, and L is
a decision record so the same candidates are not re-litigated.

### 44.20.1 Decisions fixed without schema

Two of the candidates above are cheap enough to settle now, and both avoid a
migration; the third is deliberately left open.

| Decision | Shape | Why no column |
|---|---|---|
| Delete-vs-register lock (`deletedAccountsLock`) | `pg_advisory_xact_lock(hashtext('nyx:username:<usernameHash>'))` taken first in the registration transaction and in the account-deletion transaction | serializes the two writers on the existing `DeletedAccount.usernameHash` key; a lock table would duplicate it. Implemented in `lockUsername()`; registration re-checks the tombstone under the lock |
| Username-change cooldown (`changeNumberWaitingPeriods`) | `username:cooldown:<hash>` in Redis with a TTL, checked before a rename | the cooldown is transient; a column would also become a timestamp that needs bucketing |
| Device attestation (`appleDeviceChecks`) | deferred, no design | it adds a vendor signal; decide only after a privacy review, and never as a stable device id |

## 44.22 M — Deliver-then-delete payloads (implemented 2026-12-11)

Decision: **adopt ack-cursor deletion (M3)**. The conversation row and its `seq`
stay; the ciphertext does not. A payload is erased once every member has
acknowledged a sequence number at or above it, so the server keeps a timeline of
pointers instead of a 14-day history of ciphertext.

### 44.22.1 What the timeline actually costs

The timeline has three parts and only one of them is expensive.

| Part | Sensitivity | Verdict |
|---|---|---|
| `Message.seq` (monotonic number per conversation) | near zero; reveals only that a conversation advanced | keep |
| Per-conversation volume and timing (`createdAt` bucket 15 min, `lastMessageAt`) | low to medium; traffic analysis per conversation | already bucketed, J2 (§44.18.2) removes the last field |
| Ciphertext at rest (up to 14 days, ~10.9 KB per message after 8 KB padding) | high; a dump or a seized host holds a complete history nobody can read but everybody can count | remove |

Removing the whole timeline (Signal's model) would also remove `seq`, catch-up,
group epoch state and the mailbox. Deleting only the payload keeps all four and
still removes the stored history. In bytes, an active conversation then holds
almost no ciphertext; only conversations with a member who never acknowledges
keep payloads until the existing 14-day sweeper removes them.

### 44.22.2 Options

| Option | Mechanism | Verdict |
|---|---|---|
| M1 | status quo: every message readable for 14 days | rejected; largest remaining at-rest surface after H |
| M2 | shorter uniform TTL (24–72 h) | rejected; cheapest to build, but it deletes payloads for members who were simply offline and still keeps everything for 72 h |
| **M3** | ack cursor per membership, delete payload below the floor | **chosen** |
| M4 | per-device envelope queues (Signal) | rejected; trades history for per-device delivery metadata and drops server catch-up (§44.20) |

### 44.22.3 Decided design

One Redis key and no new Postgres column. The member set is NOT copied into
Redis: it is read from `UserHiddenConversation.readerTag` (H §44.16.3), which is
the table that already changes when someone joins, is kicked, or is removed. A
second key would drift on the first membership change.

```
conv:{conversationId}:ack       HASH readerTag -> highest acknowledged seq
```

- **Ack.** `POST /api/messages/:conversationId/ack` with `{ ackedSeq }`, authorized
  by the conversation token like every other H route. The value is monotonic: a
  lower value is ignored, never written.
- **Floor.** `floor = min(ackedSeq)` over the membership rows of the
  conversation, and only when every one of them has an entry in the hash. A
  missing ack (a member who joined, an evicted key, a Redis flush) means no
  deletion. Fail-closed: never erase content someone has not confirmed. The ack
  write is one Lua compare-and-set, so a late, lower value never replaces a
  higher one and the key is armed with a 14-day TTL in the same round trip.
- **Deletion.** `UPDATE "Message" SET content = NULL WHERE "conversationId" = $1
  AND seq <= $2 AND content IS NOT NULL`, batched by 500 rows and guarded by
  `pg_try_advisory_xact_lock(hashtext(conversationId))` so concurrent acks do not
  stampede. The row survives, so receipts, view-once, unsend and `seq` ordering
  keep working; the fetch route skips rows whose `content` is null.
- **Backstop.** The existing `messageSweeper` 14-day TTL is unchanged, so a Redis
  loss or restart degrades to today's behaviour and never resurrects content.
- **Clients that never ack.** The floor simply never advances; payloads behave
  exactly as today. No version gate is required.

### 44.22.4 Limits this accepts

- **An offline replacement device past the floor loses history.** The ack is the
  member's declaration "I have persisted up to N", not a per-device truth; a device
  that stays offline while the active device acknowledges finds a gap. This is the
  same class of loss Signal accepts for a device that is off past its queue
  lifetime, and it is why H moves new-device bootstrap to link history and
  `.nyxbak` (§44.16.4).
- **Read position becomes visible per membership.** The server learns "tag X has
  acknowledged up to seq N". The tag is opaque and unlinkable without the pepper,
  but the number is exact; `ReceiptBatch` stays sealed and unaffected.
- **Deletion is not instantaneous across a burst.** The floor advances on the next
  ack after a message arrives, so a quiet conversation can hold a payload until
  its next ack or the sweeper. The bound is still far below 14 days.
- **No proof of deletion to the client.** The client cannot verify that the server
  really erased the payload; the §44.19 K dump-replay drill is the check, not the
  protocol.

### 44.22.5 Gates

- Unit: floor computation (missing tag means no delete, equal seq deletes, stale
  ack ignored), batch bound, advisory-lock no-op path.
- Route: ack accepted only with a valid conversation token; the `TOKEN_*` errors
  are identical to §44.16.2; an acked seq above the conversation's `messageSeq`
  is clamped.
- E2E: two members ack, `content` becomes null and the fetch omits the row; a
  third client that never acked still receives it; a Redis flush leaves payloads
  to the sweeper and throws nothing.
- Dump audit (§44.19 K): after every member acks, `pg_dump` contains no ciphertext
  for those messages.
- Metrics: `nyx_payload_deleted_total{reason="ack"|"ttl"}` and a gauge for the age
  of the oldest stored ciphertext, so a stuck floor is visible. The gauge is
  paged by `NyxPayloadRetentionBreached` (above 15 days for an hour), because the
  ack floor may legitimately wait for an absent member but nothing should outlive
  the 14-day retention.
- Load: the ack path at the same k6 profile as sends, because ack becomes the
  per-fetch write.

### 44.22.6 Shipped (2026-12-11)

M depends on H (`readerTag`, token auth) and is independent of J; H landed, so M
followed as its own change.

| Piece | Where |
|---|---|
| Ack hash, monotonic Lua write, floor policy, guarded delete | `server/src/utils/payloadAck.ts` |
| `POST /api/messages/:conversationId/ack` (token + `rl:chat-rest:ack` scope), CSRF exemption pattern | `server/src/routes/messages.ts`, `server/src/utils/conversationAuth.ts` |
| History skips erased rows (`content: { not: null }`), SYSTEM rows included | `server/src/routes/messages.ts` |
| Metrics `nyx_payload_deleted_total{reason}` and `nyx_payload_oldest_ciphertext_seconds` | `server/src/utils/metrics.ts`, `server/src/jobs/messageSweeper.ts` |
| Client: history-complete gate, monotonic max, 2 s batch, one POST per burst | `web/src/lib/payloadAck.ts`, `web/src/store/message.ts` |
| Tests | `server/tests/payloadAck.test.ts` (floor + batch + lock + CSRF), `server/tests/payloadAckRoute.test.ts` (token, clamp, blocked floor), `web/src/lib/__tests__/payloadAck.test.ts` |

Deviations from the text above, on purpose:

- The reader set comes from membership rows, not from `conv:{id}:readers`. One
  source cannot drift, and the floor is still fail-closed.
- The client acknowledges only after the history sync reaches the end of the
  server window (`markPayloadHistoryComplete`). A capped backfill declares
  nothing, so a member who has not fetched the older pages cannot erase them.
- Erased rows are filtered in the SQL WHERE clause rather than after the query,
  so pagination and `hasMore` stay correct.
- The client withholds the ack when any message in the sync failed to decrypt
  (`markPayloadHistoryIncomplete`), so the ciphertext stays until the key repair
  of `docs/15` §15.7.1 can read it. The realtime path uses the same guard.
- The reader set includes every membership row, including one whose token
  expired: a row that cannot fetch yet may still hold unread payloads, so the
  floor waits for it. The 14-day sweeper remains the only time bound.
- The ack route is exempt from the shared `/api` budget: it keeps its own
  120/min per-token bucket, and a 2 s flush on a busy group would otherwise
  spend the whole account allowance and 429 sends and fetches with it.

Not covered by this change: the E2E cases in §44.22.5 (they need Postgres and
Redis) and the dump-replay drill of §44.19 K, which is still the only proof that
the rows really lost their ciphertext.

## 44.23 N — Block enforcement, first-contact push, fail-closed chat limit (implemented 2026-12-13)

Anti-spam workstream after §44.16 H. A block used to be a client-side filter only:
`BlockedUser` was read to build the list/menu in `routes/users.ts`, while the send
and creation routes never looked at it. Three gaps are now closed on the server.

**N1 — a block is enforced on send and on creation.**
`server/src/utils/blocking.ts` compares sealed tags (`blockedUserTag`, the same
deterministic value the row was written with), so the server still never learns who
blocks whom beyond the pair it already stores. Both directions count: the blocker
must not receive from the blocked account, and the sender's own block list must not
be bypassed by naming the blocked account directly.

- `POST /api/conversations` answers `403 CONTACT_UNAVAILABLE` before the daily
  quota counter, so a blocked attempt never spends an unverified account's
  allowance. The code is generic on purpose: `BLOCKED_CONTACT` would tell the
  creator that the invited account blocked them.
- `POST /api/messages` in a **1:1** conversation answers `403 SEND_REJECTED`
  before the insert, the same generic code for a block and a held request. A 1:1
  row is one shared timeline, so a message that is stored is delivered on the
  blocker's next history sync; withholding relay and push alone would not stop
  delivery. Refusing the send is the only enforcement the shared-row model allows.
- Every new 1:1 is limited per pair (`NEW_CHAT_PAIR_DAILY_LIMIT`, `429
  NEW_CHAT_LIMIT`), for verified and unverified accounts alike. The old daily
  quota covered unverified accounts only, so a verified account could create
  unlimited chats and flood one target's list with empty conversations even
  though the content was held. The key holds peppered tags on both sides.
- In a **group** the row stays (many readers, one timeline) and the block drops
  relay, push and view-once recipients. Group history still shows the message,
  which is inherent to a shared group timeline and stated here, not hidden.
- One filter (`utils/deliveryRecipients.ts`) seals each target once and runs the
  block and request lookups together; a group skips the request lookup entirely.
  Two filters used to seal every target twice (1000 tag computations for a
  500-member send that always answered the same).
- The account behind the token row is resolved once (`resolveMembershipAccount`,
  opening the sealed routing identity). A token-only row with no usable identity
  cannot be checked, so the block list is left unchanged rather than guessed.

**N2 — first contact does not ring a stranger's phone.**
The server stores no sender identity in a 1:1 row (`Message.senderId` is null by
design), so "the recipient already engaged" is read from the membership row it
proved itself: `verifiedByTarget` is raised only by `POST /:id/membership-token`
with the target's own account session (§44.16.9). `POST /api/messages` filters
push targets through `filterConversationMembers(..., { verifiedOnly: true })` for
1:1 conversations and skips the push call when the list is empty. Relay and storage
are unchanged, so the message arrives when the recipient opens the chat. Groups
keep pushing to every deliverable recipient, because a group row is already a
ledger of proven members.

**N3 — a dead Redis is not unlimited chat for an unverified account.**
`checkRestChatRateLimit` now returns a tri-state verdict (`allowed` / `limited` /
`unavailable`). Receipts, presence and history keep the availability-first wrapper
(`consumeRestChatRateLimit`). The send route reads the verdict itself: `limited`
answers 429, and `unavailable` answers `503 CHAT_RATE_LIMIT_UNAVAILABLE` with
`Retry-After: 5` unless the resolved account is verified, which keeps the old
availability-first behaviour for verified accounts.

**N4 — a 1:1 first contact waits for an accept.**
`MessageRequest` holds one row per (conversation, recipient) for a 1:1 chat: the
recipient column is the sealed routing identity, `status` is `PENDING` at
creation, and `ACCEPTED`/`DECLINED` are final. Groups never get a row and the
creator's own side is never gated, so an ordinary chat is unchanged.

- `POST /api/conversations` writes the `PENDING` rows inside the creation
transaction, so there is no moment where a chat exists without its state.
- While `PENDING` or `DECLINED`, `GET /api/messages/:conversationId` answers
  `{ items: [], hasMore: false, messageRequest: <state> }`: a stored message is not
  readable through the route. Relay, push and the view-once recipient list skip
  that recipient; the sender's own copy is unaffected.
- A recipient that has not accepted cannot write (`403 MESSAGE_REQUEST_REQUIRED`).
  The existing per-token send bucket still counts that request, so holding adds no
  second limit and no new bucket.
- Decisions use the account session, not the conversation token, because the
  token may not be enrolled yet on the first open. Accept and decline are one
  route pair (`POST /:id/message-request/{accept,decline}`). Accept also raises
  `verifiedByTarget`, the same proof N2 uses, so pushes work immediately.
- The client shows the state instead of the messages: a banner with Accept and
  Decline, no composer while held, and a declined notice afterwards.
- The 201 body carries `held: true` when the send reached nobody new, and the
  client says the message waits for acceptance. Without it the sender sees a
  normal "sent" bubble for a message that may be deleted unread after 14 days.

Residual, stated plainly: the request is per conversation. A second 1:1
conversation created by the same account asks again; the client normally reuses
its existing direct chat, so this is a rare path, not a contact allowlist. The
held message stays in Postgres until the 14-day retention window; the sender's
history still shows it because it is their own copy.

Not covered: push preferences (`mutedUntil`, `pushEnabled`) are still client-side;
the Web Push endpoints keep receiving the payload, so a mute remains a client
concern until a delivery-state table exists.

Tests: `server/tests/blocking.test.ts` (both directions, self/empty input, sealed
membership identity) and the source gate in `server/tests/messageWriteAuthz.test.ts`
(1:1 refusal, group drop, push gate, tri-state limiter, block-before-quota).
