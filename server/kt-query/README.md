# `server/kt-query` — NYX Key Transparency log service (v2/ML-DSA-65)

> Status (2026-10-28): **v2 only**. Service v1 (`nyx-kt-query`), auditor v1
> (`nyx-kt-auditor`), and checker `nyx-kt-check` is removed with its retirement
> KT v1 line (`docs/38`). Active here: `nyx-kt-query-v2`
> (log), `nyx-kt-auditor-v2` (Go third party auditor), `nyx-kt-v2-init`
> (disposable bootstrap), `nyx-kt-client-v2` + `clientv2/` (v2 port of upstream
> `cmd/kt-client`), and `kt-v2-fixtures` (test fixture generator). A second,
> independent Java auditor fork lives in `server/kt-auditor-java-v2/`.

## Why does one process have a database

LevelDB cannot be split into two processes: `storage.newFileLock(readOnly=true)`
takes `LOCK_SH` at the OS level while the author holds `LOCK_EX`, so
opening the same database read-only next to the writer fails with
`resource temporarily unavailable` (`store_test.go` keeps this property). Because
that **one process** owns the logs, and that process serves reads, writes, locks
`distinguished`, auditor service, and snapshot at once.

Upstream service `kt-server` is therefore not running; NYX linked packages
upstream libraries (`tree/transparency` version v2, `db`, `cmd/kt-server/pb`) to
own binaries. All sources are in `vendor/` — offline build, no checkout
outside the repo.

## Bangun

```bash
server/kt-query/build.sh          # build vendored (-mod=vendor)
server/kt-query/build.sh test     # go vet + go test
```

Vendored module: `github.com/signalapp/keytransparency` on pin
`docs/32` §32.1 (`836eac7b4b35`). `go.mod` does not contain `replace`; chase mode
pin (`NYX_KT_UPSTREAM=<checkout>`) just to try the new pin **before**
`go mod vendor` + commit.

## Running (`nyx-kt-query-v2`)

```bash
nyx-kt-query-v2 -config /etc/nyx/kt-v2/config.yaml
```

| Flag | Env | Default | Arti |
|---|---|---|---|
| `-config` | `KT_V2_CONFIG_FILE` | `kt-v2-config.yaml` | config YAML log (ML-DSA key + `db.file`) |
| `-read-addr` | `NYX_KT_V2_QUERY_ADDR` | `127.0.0.1:8089` | HTTP read — **loopback**; the proxy is `/api/keys/kt/*` on the NYX | server
| `-write-addr` | `NYX_KT_V2_WRITE_ADDR` | `127.0.0.1:8088` | gRPC test-update; equate with author's `KT_V2_SERVER_URL` |
| `-auditor-addr` | `NYX_KT_V2_AUDITOR_ADDR` | `127.0.0.1:8087` | gRPC third party auditor; empty = disabled |
| `-db` | — | from config | overriding `db.file` |
| `-distinguished` | — | `api.distinguished` | anchor key interval; `0` = disabled |
| `-snapshot-dir` | `NYX_KT_V2_SNAPSHOT_DIR` | — | snapshot archive directory; empty = disabled |
| `-snapshot-interval` | `NYX_KT_V2_SNAPSHOT_INTERVAL` | `24h` | delay between snapshots |
| `-snapshot-keep` | `NYX_KT_V2_SNAPSHOT_KEEP` | `7` | last local archive count |
| `-metrics-addr` | `NYX_KT_V2_METRICS_ADDR` | `127.0.0.1:9468` | exporter `/metrics` — **loopback required**; `0` = off |
| `-check` | — | — | open database + build tree, then exit (health check deploy) |

The NYX server side reads via `KT_QUERY_URL` (e.g. `http://127.0.0.1:8089`);
without it `/api/keys/kt/*` answers 503 `KT_QUERY_DISABLED` — degradation which
visible, not silent TOFU.

## Read API

The successful answer contains the raw protobuf (its parser in the WASM client):

| Endpoint | Request | Response |
|---|---|---|
| `GET /search` | `hash=<b64url 32B>` **or** `key=<b64url>`, `last=<n>`, `distinguished=<n>` | `u32 len ‖ FullTreeHead ‖ u32 len ‖ CondensedTreeSearchResponse` |
| `GET /distinguished` | `last`, `distinguished` | such as `/search` (search key `distinguished`) |
| `POST /monitor` | body = `transparency.MonitorRequest` | `transparency.MonitorResponse` |
| `GET /config` | — | `abiVersion: 2`, `valueFormat: nyx-kt-value-v2`, ML-DSA log key (+ `auditorKeys`) |
| `GET /head` | — | `{treeSize, timestamp, root}` — inter-client gossip anchor |
| `GET /healthz` | — | `{treeSize, timestamp}` |

Error codes: `NOT_FOUND`, `INVALID_ARGUMENT`, `UNAVAILABLE`, `INTERNAL`,
`METHOD_NOT_ALLOWED`. Search key is limited to `0x75||hash(32)` or
`distinguished`; monitors are limited to 64 keys per request.

The client only receives the config with `abiVersion: 2` — this service is the only one
melayani `/api/keys/kt/*` (`docs/34`, `docs/38`).

## Third party auditor (`nyx-kt-auditor-v2`)

Separate process, doesn't touch LevelDB. It reads `/config`, verifying
stream updates via gRPC auditor (`TreeSize`/`Audit`), then send
`SetAuditorHead` with its own ML-DSA key. Auditor's public key
registered in `api.auditors` config log; name sent via metadata
`x-nyx-auditor-name`.

```bash
nyx-kt-auditor-v2 -name <name> -key-file /etc/nyx/kt-v2/auditor.key -print-public-key
nyx-kt-auditor-v2 -name <name> -key-file /etc/nyx/kt-v2/auditor.key -check
nyx-kt-auditor-v2 -name <name> -key-file /etc/nyx/kt-v2/auditor.key -once
```

Flag/env: `-name` (`NYX_KT_V2_AUDITOR_NAME`), `-key-file`
(`NYX_KT_V2_AUDITOR_KEY_FILE`), `-state-file`
(`NYX_KT_V2_AUDITOR_STATE_FILE`), `-read-url` (`NYX_KT_V2_QUERY_URL`),
`-auditor-addr` (`NYX_KT_V2_AUDITOR_ADDR`), `-metrics-addr`
(`NYX_KT_V2_AUDITOR_METRICS_ADDR`, default `127.0.0.1:9469`), `-batch-size`,
`-interval`, `-signature-interval`, `-signature-page-size`, `-once`, `-check`,
`-print-public-key`.

The verification logic is a line-by-line port of the Signal reference auditor
(Java, AGPL-3.0): `CondensedPrefixTree` and `CondensedLogTree`, tested against
official vectors `testdata/katie_test_vectors.pb` (10 `should_succeed`, 5
`should_fail`, tree head byte-by-byte signature).

The Go auditor runs on `pir-b-ops` (separate from the log host `kt`). The second
independent auditor is the Java fork `server/kt-auditor-java-v2/` on its own host
`auditor-java` (`10.44.0.7`), with a separate key volume and its own signed
protobuf state `state.pb`; both are active in the sim stack and
`scripts/sim/smoke.sh` verifies the Go log accepts heads from both. Install the
Java unit (`ops/systemd/nyx-kt-auditor-java-v2.*`) manually on that host; it
exposes the same loopback Prometheus metrics on `:9469`, with the agent scrape
file installed manually (`docs/34` §34.8).

## Client v2 (`nyx-kt-client-v2`, port of upstream `cmd/kt-client`)

The reusable package is `clientv2/`; the command keeps the upstream flow names
adapted to NYX v2: HTTP reads (`/config`, `/search`, `/distinguished`, `/monitor`),
gRPC `update hash|distinguished`, `audit <start> <limit>`, `tree-size`, timing
commands, and `-fixture <prefix>` to write `<prefix>.bin` + `<prefix>.bin.json`
for the WASM verifier. `-username-hash` expects the 32-byte username hash
(base64url, before the `0x75` prefix).

```bash
nyx-kt-client-v2 -query-addr http://127.0.0.1:8089 tree-size
nyx-kt-client-v2 -query-addr http://127.0.0.1:8089 \
  -fixture ../../packages/keytrans-wasm-v2/testdata/search-upstream-client \
  search <base64url-32-byte-username-hash>
```

## Daily snapshot → R2

`-snapshot-dir` turns on **verified** daily archive: write paused, LevelDB
directory copied, copy reopened, then tree head **and root** compared to
living trees. Difference → archive discarded and round reported failed;
failed; Unverified archives never enter `latest.json`. Archives trimmed to
latest `-snapshot-keep`.

The upload to R2 is done by another process, `server/src/jobs/ktSnapshot.ts`
(`KT_SNAPSHOT_DIR` on NYX server, cron 03:30, retention 30 days, metrics
`nyx_kt_snapshot_upload_total`/`nyx_kt_snapshot_deleted_total`): the credentials of
the object is not mounted in the process log.

## Metrics (`metrics.go`, job scrape `nyx-kt-query-v2`)

This process is **fail-open**: if it dies, registration and key rotation are still successful
— just without an audit trail. That's why `metrics.go` exists: posts per result
(`ok`/`duplicate`/`invalid`/`error`), read per operation, local snapshot attempt, tree size,
process life, plus two key gauges:

- `nyx_kt_query_snapshot_last_timestamp_seconds` — last local snapshot
  saved **and verified** (rules use `absent_over_time`, not
  `== 0`).
- `nyx_kt_query_distinguished_timestamp_seconds` — truly anchor
  written, not reading at start (avoids false alarms after restart).

The label value is only from the enum; identity-shaped values are rejected and calculated in
`nyx_kt_query_metrics_rejected_total` (must always be 0).

## Bootstrap (`nyx-kt-v2-init`)

One-time tool: create YAML config, ML-DSA log key, and auditor seed in
`-config-dir` (default `/etc/nyx/kt-v2`). `deploy.yml` calls it only when
`config.yaml` doesn't exist yet; the key is born on the VPS and never passes through CI.
`-force` rewrites (and **delete** old log identities) — do not use
accidentally. `-second-auditor-name` / `-second-auditor-key` create the second
auditor key/name on bootstrap; on an existing config, `-add-second-auditor` adds
or verifies that key/entry without changing the log identity (the sim `kt-init`
uses this to upgrade old volumes).

## Fixture

`cmd/kt-v2-fixtures` generates a deterministic fixture for the Rust verifier
(`packages/keytrans-v2`) and WASM (`packages/keytrans-wasm-v2`):

```bash
cd server/kt-query
go run ./cmd/kt-v2-fixtures -out ../../packages/keytrans-wasm-v2/testdata
```

The tree head timestamp is set so that the fixture does not expire. Fixtures come with
committed; `-check` in `tools/dr-oracle` does not touch it. The
`search-upstream-client` fixture is generated by `nyx-kt-client-v2 -fixture`
against a live v2 log with two auditors (see `packages/keytrans-wasm-v2/README.md`).
