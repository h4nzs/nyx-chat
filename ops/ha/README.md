# `ops/ha` — PostgreSQL 18 HA for B2 (`core` + `core-b`)

Decision and topology: `docs/44` §44.3. Operator steps: `docs/10` §10.24.
This directory is configuration + units, not an installer; `deploy.yml` does not
touch `core-b`.

## Layout

```
etcd/etcd.{core,core-b,kt}.yml    3-member quorum, WireGuard addresses only
patroni.core.yml                  primary config (placeholders __...__)
patroni.core-b.yml                synchronous standby config
haproxy.cfg                       loopback :5433 -> Patroni primary (:8008/primary)
pgbouncer.ini                     loopback :6432, transaction pooling
pgbackrest.conf                   off-host S3/R2 repo, AES-256, 14-day WAL
../systemd/nyx-{patroni,pgbouncer,haproxy}.service
../../scripts/ha/                failover, PITR, pgBackRest-repository drills
../../ops/prometheus/file_sd/    committed Patroni/etcd/PgBouncer targets
```

## Redis HA (`core`/`core-b`/`kt`)

Patroni does not manage Redis. The committed Redis HA config lives in
`deploy/sim/redis/` and is used by both the sim and the drill:

```
sentinel.conf       3 Sentinels, quorum 2, monitor name `nyx-redis`
haproxy.cfg         loopback :6379 -> the node that answers `role:master`
```

- `redis-b` is the replica (bootstrap `--replicaof`, then Sentinel owns the
  role). Place one Sentinel on each of `core`, `core-b`, and `kt`; two members
  cannot survive the loss of one, and a third member on a database host is
  worthless if that host is the one that fails.
- The application connects to the HAProxy endpoint, never to one instance.
  `REDIS_URL` stays `redis://127.0.0.1:6379` only while Redis is a single
  instance; with HA the endpoint is the local HAProxy port.
- Monitor the master by a stable address (WireGuard IP in production). Sentinel
  that cannot resolve the master hostname enters TILT and never promotes — this
  is why the drill uses fixed addresses and `extra_hosts`.
- Redis runs without persistence on purpose (view-once state must not outlive
  `expiresAt`, `docs/44` §44.13 #6). A restart may lose sessions, rate-limit
  buckets, and opened-view-once state; it must never lose message content.

Drill: `bash scripts/ha/redis-failover-drill.sh` (also weekly in
`.github/workflows/drills.yml`). It kills the master container, waits for the
Sentinel promotion, reads the old key and writes a new one through HAProxy, then
rejoins the old master as a replica and checks both keys on both nodes.

## Invariants

- Patroni is the only process that starts/stops PostgreSQL on `core`/`core-b`.
  `/etc/patroni/patroni.yml` must be readable by the `postgres` user (mode
  0600, owner `postgres`); `PGBACKREST_REPO1_CIPHER_PASS` goes in
  `/etc/patroni/patroni.env` (0600 root) so `archive_command` inherits it.
- etcd has three members. Two members cannot survive the loss of one.
- Replication is synchronous (`synchronous_mode`, `synchronous_commit=remote_apply`).
  If p95 commit latency becomes unacceptable, change it deliberately and record
  the data-loss window; never fall back to async silently.
- HAProxy routes only to the node whose Patroni `/primary` returns 200. A
  network-partitioned old primary must be fenced before promotion; `watchdog:
  off` in the committed config is a safe default for hosts without a watchdog,
  not a production recommendation.
- PgBouncer uses transaction pooling. Do not add session state (advisory locks
  held across requests, `SET` persisted between queries, prepared statements
  with names) to application queries.
- `DATABASE_URL` points at `127.0.0.1:6432`; `DIRECT_URL` stays at `:5432` for
  `prisma db push`.
- The pgBackRest repository is off-host. A backup on the same disk is not a
  backup.

## Metrics targets (loopback/WG only)

The agent scrape jobs `patroni`, `etcd`, and `pgbouncer` read the committed
file_sd examples in `ops/prometheus/file_sd/`:

```bash
install -m 644 ops/prometheus/file_sd/{patroni,etcd,pgbouncer}.json \
  /etc/prometheus/file_sd/
```

Patroni and etcd expose `/metrics` themselves. PgBouncer does not;
`prometheus-pgbouncer-exporter` must listen on `127.0.0.1:9127` on each API
host and connect to the admin database as an `admin_users` account. The sim
runs exactly that service (`pgbouncer-exporter` in `docker-compose.yml`), so
`NyxPgBouncerSaturated` has real `SHOW POOLS` data there. On the VPS, install
the distro package/unit before trusting the alert in production.

`pgbouncer.json` is host-scoped: each agent scrapes its own loopback exporter,
so copy the file to the host and set `host` to `core` or `core-b`. The committed
file uses `core`; leaving it unchanged on `core-b` would label both loopback
series as `core` and the central Prometheus would drop one of them. Patroni/etcd
targets use WireGuard addresses and are shared by every agent.

## Verify before trusting

```bash
# Cluster + replication
patronictl -c /etc/patroni/patroni.yml list
psql -h 127.0.0.1 -p 5433 -U nyx -d nyx_app -c \
  "select application_name, state, sync_state, replay_lag from pg_stat_replication;"

# etcd quorum
etcdctl --endpoints=https://10.44.0.1:2379,https://10.44.0.6:2379,https://10.44.0.3:2379 \
  endpoint health --cluster

# Failover, PITR, and restore from the S3 repository (drill stacks only)
bash scripts/ha/postgres-failover-drill.sh
bash scripts/ha/postgres-pitr-drill.sh
bash scripts/ha/pgbackrest-restore-drill.sh

# Redis HA: promotion by Sentinel, endpoint follows through HAProxy
bash scripts/ha/redis-failover-drill.sh
```

Expected after failover: a write already committed is present on the promoted
node; a retried write carries an idempotency key (`idempotencyKey` for REST,
`deviceId+tempId` for realtime); the old primary rejoins as a replica and
catches up. In-flight transactions fail and the API returns a retryable `503`.

## Rollback

- Data-only rollback: Patroni `switchover` back to `core`; no client change.
- Configuration rollback: restore the previous `patroni.yml` on both nodes and
  `systemctl reload-or-restart nyx-patroni`; do not delete the DCS lock
  manually.
- Full rollback to tier 5-host: stop `server-b`, point `DATABASE_URL` back to
  `127.0.0.1:5432`, stop Patroni/PgBouncer/HAProxy, and start PostgreSQL under
  its distro unit. This is an outage, not a zero-downtime path.
