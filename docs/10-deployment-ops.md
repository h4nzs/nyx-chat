# 10 — Deployment & Operations

## 10.1 Topology (prod)

Production topology is **tier 5-host** plus the `core-b`
HA host from `docs/44` §44.3 (B2, §10.24), the separate `auditor-java` host, and
the separate `egress` host for anonymous link previews (§10.25) — eight hosts in
total (`scripts/mesh/hosts.tsv`).
Column `Host` use the name/address of WG mesh `10.44.0.0/24`; single host deployment
(VPS now) remains legal, but it's the equivalent of a tier 4-host with all the
compromises listed in §10.1 — not "correct production topology".

| Component | Host (tier 5) | Where | Notes |
|---|---|---|---|
| Web app | `core` `10.44.0.1` | `https://app.nyx.example` | Static build in `/var/www/nyx-web` (nginx) |
| API | `core` `10.44.0.1` | `https://api.nyx.example` → `localhost:4000` | pm2 `nyx-api` (cluster); The WSS gateway is only here when `WSS_GATEWAY=api` (default). In B2 (`docs/44`) a second API runs on `core-b` behind ingress |
| HA / second API | `core-b` `10.44.0.6` | behind ingress on `core`/LB | pm2 `nyx-api` + `nyx-relay` + nginx, Redis replica + Sentinel, synchronous PostgreSQL standby (Patroni), second etcd member (§10.24) |
| WSS Relays | `core` `10.44.0.1` | `127.0.0.1:4001` (loopback) | pm2 `nyx-relay` (fork), same socket.io gateway; ingress `/socket.io` from nginx/cloudflared; class I, so **not** in `edge`; `WSS_GATEWAY=relay` move gateway here (§10.10.0) |
| Marketing | `core` `10.44.0.1` | `https://nyx.example` | `/var/www/nyx-marketing` |
| DB | `core` `10.44.0.1` | `127.0.0.1:5432/nyx_app` (user `nyx`) | Local PostgreSQL 18 (prod version of dump — `docs/28` §28.7); mandatory one host with API |
| Redis | `core` `10.44.0.1` | `127.0.0.1:6379` (or `10.44.0.1:6379` from `edge`) | pub/sub bridge + caches; Rust client without TLS → WG + `requirepass` (§10.1.1) |
| WebTransport | `edge` `10.44.0.2` | `https://rt.nyx.example:33333` | pm2 `nyx-sidecar` (Rust, one fork) or systemd unit; see §10.1.1 for cross-host Redis |
| OHTTP Relays | `edge` `10.44.0.2` | `127.0.0.1:4100` (separate process) | unit `nyx-ohttp-relay` shipped `deploy.yml` on single-host deployment; in tier 5-host the operator installs it on `edge`, and the API gateway is on `10.44.0.1:4000` via WG (§10.1.1, §10.18) |
| TURN (WebRTC) | `edge` `10.44.0.2` | coturn `:3478/udp+tcp`, `:5349/tls` + relay range | **primary** for credential `/api/keys/turn`; Cloudflare TURN is backup only; the process systemd = owner ops (§10.9) |
| Key Transparency | `kt` `10.44.0.3` | `10.44.0.3:8089` (HTTP read), `:8088` (gRPC write), `:8087` (gRPC auditor) — loopback only if one host | his Go binary `nyx-kt-query-v2` + LevelDB — **the only** owner of KT logs since v1 was retired (`docs/38`); binary + systemd unit sent `deploy.yml` (config + fixed log key owner ops, §10.15) |
| PIR A/B Sidecar | `pir-a` `10.44.0.4`, `pir-b-ops` `10.44.0.5` | `:9470` / `:9471` at their respective WG addresses | binary `server/pir-sidecar`; **not** included `deploy.yml` — owner ops installed unit `nyx-pir@.service` (§10.19); two separate hosts is a XOR-PIR privacy requirement |
| KT Auditor (Java fork) | `auditor-java` `10.44.0.7` | `kt` WG `10.44.0.3:8089` (read/config), `:8087` (gRPC Audit/TreeSize/SetAuditorHead) | fork `server/kt-auditor-java-v2` (AGPL-3.0 fork of upstream Signal Java auditor, NOTICE §4), jar + unit `nyx-kt-auditor-java-v2.service`, state `/var/lib/nyx/kt-auditor-java-v2/state.pb`; **separate host** from log and from Go auditor (`pir-b-ops`); manual install, not shipped by `deploy.yml`; loopback Prometheus `/metrics` on `:9469` (`NYX_KT_V2_AUDITOR_METRICS_ADDR`) |
| Preview Egress | `egress` `10.44.0.8` | WG `10.44.0.8:4200` only (OHTTP gateway + config; outbound HTTPS fetcher) | systemd `nyx-preview-egress`; owns **separate** `PREVIEW_OHTTP_*` keys, no DB/Redis/JWT_SECRET; preview relay `nyx-ohttp-relay-preview` on `edge` `127.0.0.1:4110` forwards opaque envelopes over `edge → egress:4200`; the core API never receives preview target URLs (§10.25) |
| Storage | (external) | Cloudflare R2 | Encrypted blobs + KT v2 snapshot archive (`kt-snapshots/`); credentials only in the server process |
| Observability | `pir-b-ops` `10.44.0.5` + agent on each host | NYX `127.0.0.1:9464`, sidecar `:9465`, WSS relay `:9466`, KT v2 log `:9468`, KT v2 Go auditor `:9469` (Java auditor also uses loopback `:9469` on its own host); Prometheus center `:9090` (remote-write receiver on loopback + WG `10.44.0.5:9090`, WG agents only); Alertmanager `:9093` + ntfy relay `:9095`; exporter node `:9100`, postgres `:9187`, redis `:9121`, etcd `:2379`, Patroni `:8008`, PgBouncer `:9127`; Grafana | fixed exporter loopback **per host**; agent remote-writes to `pir-b-ops` via WG (§10.1.2). Configuration committed on `ops/`; manual installation |

`deploy.yml` manages **web, marketing, `nyx-api`, `nyx-relay`, `nyx-sidecar`, binary + systemd log/Go-auditor KT v2 units, `nyx-ohttp-relay`, and the preview relay/egress units** on one VPS target (the relay is restarted only when the unit is `enabled`); in tier 5-host only `core` is reached by the pipeline, while `core-b`/`edge`/`kt`/`pir-*`/`auditor-java`/`egress` is installed by the operator. What **never** gets sent automatically (owner ops, manual sync): `ops/nginx/nyx.conf` (§10.9), config + KT log key (§10.15), coturn, `ops/prometheus` + `ops/grafana` (§10.12), sysctl/PostgreSQL/Redis (§10.11), WireGuard/nftables (§10.1.1; config generated `scripts/mesh/gen.sh`), and `.env` (only copied locally on VPS).

**Sim mirrors prod.** Every change that adds a host or changes this production
/deployment topology (host list in `scripts/mesh/hosts.tsv`, links in
`scripts/mesh/links.tsv`, service placement, ports, or HA roles) must update
the local simulation in the same change: `docker-compose.yml` (including
`nyx.host` labels), `deploy/sim/`, and `scripts/sim/smoke.sh`. The sim must run
the complete topology with every service active so integration tests can
exercise the whole stack. Verify with `bash scripts/sim/smoke.sh`.

Current dev/staging host: Debian 13, 4 cores / 8GB RAM / 4GB swap. **Host specifications are not design limitations**: the numbers in §10.11 are the default of one combined host (tier 4), not the ceiling. The principle of `docs/26` §26.9 remains: capacity is used for privacy features, not bloat.

### 10.1.1 Private interconnect (WireGuard + per-host firewall)

No internal services should listen on the internet. The only link
inter-host is **WireGuard** `wg0` (mesh `10.44.0.0/24`, one `/32` per host,
`ListenPort=51820/udp` only accepts the peer's public address). Above that link,
persist application authentication: Redis `requirepass`, OHTTP internal token,
and PIR admin token. Public ports per host are only those listed in §10.1; the rest
default-deny.

| Links | Protocol / port | Encryption | Firewall permissions |
|---|---|---|---|
| client → `core` | HTTPS/WSS 443 (tunnel) | TLS | public |
| client → `edge` | QUIC 33333/udp, TURN 3478 tcp+udp, 5349/tcp, range relay | DTLS/TLS | public (only on `edge`) |
| `edge` → `core` | Redis 6379, OHTTP gateway `:4000/api/ohttp/gateway`, rate-limit/presence | WG (Redis plaintext inside) | `wg0` from `10.44.0.2` only |
| `edge` → `egress` | Preview OHTTP relay → gateway/config `:4200/tcp` | WG | `wg0` from `10.44.0.2` only; egress has no inbound link to core/DB/Redis |
| `core` → `kt` | HTTP `:8089` (read), gRPC `:8088` (write) | WG | `wg0` from `10.44.0.1` |
| `pir-b-ops` (auditor) → `kt` | gRPC `:8087` (`SetAuditorHead`), HTTP `:8089` (`Audit`/`TreeSize`) | WG | `wg0` from `10.44.0.5` |
| `auditor-java` (auditor) → `kt` | gRPC `:8087` (`Audit`/`TreeSize`/`SetAuditorHead`), HTTP `:8089` (`/config`) | WG | `wg0` from `10.44.0.7` |
| `core` → `pir-a`/`pir-b` | HTTP `:9470`/`:9471` (`/query`, `/admin/rebuild`) | WG + admin token | `wg0` from `10.44.0.1` |
| `core` ↔ `core-b` | PostgreSQL `5432` (replication), Patroni `:8008`, Redis `:6379` (bootstrap), API/relay `:4000`/`:4001`, etcd `:2379`/`:2380` | WG | `wg0` between `10.44.0.1` and `10.44.0.6` |
| `core-b` → `kt` / `pir-a` / `pir-b-ops` | KT `:8088`/`:8089`, PIR `:9470`/`:9471`, remote-write `:9090` | WG | like `core` |
| etcd quorum | `core`, `core-b`, `kt`: client `:2379` + peer `:2380`, both directions | WG | only those three hosts |
| agent → `pir-b-ops` | remote-write `:9090/api/v1/write` | WG | `wg0` from `10.44.0.1`–`.4` |

Things that can easily go wrong:

- **Redis.** `requirepass` from `/etc/nyx/redis.pass` (0600), `REDIS_URL=redis://:<pass>@10.44.0.1:6379` in `nyx-api` and sidecar. `redis-server` still binds `127.0.0.1` + `10.44.0.1` (not `0.0.0.0`), and nftables only allows `6379` from WG address `edge`. The Rust client does not use TLS; WG is the encryption layer, so never put Redis on a "temporary" public link.
- **OHTTP Gateway.** On `edge`, set `OHTTP_GATEWAY_TARGET=http://10.44.0.1:4000/api/ohttp/gateway` **and** `OHTTP_GATEWAY_TRUSTED_HOSTS=10.44.0.1`. Without that pair the relay refuses start (non-loopback target) or fails to forward the client tag. The `core` API should listen on the WG address (`HOST=10.44.0.1`, **not** `0.0.0.0`) or relay directed to the nginx that proxies to loopback; do not open `:4000` to the internet. The fixed relay must not be in `core`.
- **KT.** `KT_QUERY_URL=http://10.44.0.3:8089`, `KT_V2_SERVER_URL=http://10.44.0.3:8088` in `.env` `core`; `NYX_KT_V2_AUDITOR_ADDR=10.44.0.3:8087` and `NYX_KT_V2_QUERY_URL=http://10.44.0.3:8089` in the auditor unit. LevelDB remains owned by one process; WG does not change flock rules. Add `10.44.0.3` to `ReadWritePaths`? No — the path is local; the only thing that changes is the listener address.
- **PIR.** `PIR_SERVERS='[{"id":"a","url":"http://10.44.0.4:9470"},{"id":"b","url":"http://10.44.0.5:9471"}]'` and `PIR_ALLOW_INSECURE_HTTP=1` **only** when all URLs are WG addresses. The flag is coarse (allows any host to pass parse), so what guards against it is the firewall + "WG address only" rule. Sidecar PIR binds to WG addresses (`PIR_BIND=10.44.0.4:9470`, `PIR_ALLOW_NON_LOOPBACK_BIND=1`) and never to `0.0.0.0`.
- **Cookie/CORS when origin is split.** Relative REST on `app.*`, relay on `api.*`: `CORS_ORIGIN` must load origin app, `COOKIE_DOMAIN` must be parent domain (`.nyx.example`), and socket still sends `handshake.auth.token` as second path (incident 2026-10-25, §10.20).

The per host config is generated **`scripts/mesh/gen.sh`** from two data files:
`scripts/mesh/hosts.tsv` (WG address, public IP or `-` = behind NAT, `ListenPort`,
TCP/UDP public port) and `scripts/mesh/links.tsv` (link table in top: source,
destination, protocol, port). The output `build/mesh/<host>/{wg0.conf,nyx.nft}` —
`AllowedIPs` `/32` for each peer, input rule `drop` with WG handshake restricted
`ip saddr` peer public address, then link rules only on the destination host.
`--keys` creates private key (`wg genkey`, 0600) + `pubkeys.txt` to distribute;
without that key purposely unusable placeholders. The script **does** not install
anything and reject inconsistent inventory (dual addresses/hosts, invalid ports,
links to hosts unknown); hosts without a public IP can only dial, and link to its
destination such hosts are warned. Usage + limitations: `scripts/mesh/README.md`.

Minimum nftables example in `core` (script generated form, rest
default deny):

```nft
table inet nyx {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iif lo accept
    # The script limits saddr to the peer's public address; without it 51820 opens:
    udp dport 51820 accept
    tcp dport { 22, 443 } accept           # SSH admin + nginx/tunnel
    ip saddr 10.44.0.2 tcp dport { 6379, 4000 } accept       # edge only
  }
}
```

In `pir-b-ops`, replace the WG permission line `edge` with `ip saddr { 10.44.0.1, 10.44.0.2, 10.44.0.3, 10.44.0.4 } tcp dport 9090 accept` (remote-write receiver)
and `ip saddr 10.44.0.1 tcp dport 9471 accept` for PIR B (auditor only
outgoing connection to KT, not listening).
Other host firewalls follow the table above; **do not** copy permission `core` to
`edge` (edge doesn't need 6379 open to anyone but out).

### 10.1.2 Observability multi-host (agent + remote-write)

The NYX exporter is intentionally loopback-only (§10.12), so Prometheus central cannot
scrape another host. Used: **one Prometheus agent per host** only
scrape the loopback host and remote-write to the central Prometheus in
`pir-b-ops`.

| Host | Agent men-scrape | Job |
|---|---|---|
| `core` | API (`9464`, all workers pm2), relay `9466`, node `9100`, postgres `9187`, redis `9121`, PgBouncer `9127`, etcd `2379`, Patroni `8008` | `nyx-api` (sd_file), `nyx-relay`, `node`, `postgres`, `redis`, `pgbouncer`, `etcd`, `patroni` |
| `core-b` | API (`9464`), relay `9466`, node `9100`, postgres `9187` (standby), redis `9121` (replica), PgBouncer `9127`, etcd `2379`, Patroni `8008` | idem |
| `edge` | sidecar WT `9465`, node `9100` | `nyx-sidecar`, `node` |
| `kt` | log KT `9468`, node `9100`, etcd `2379` | `nyx-kt-query-v2`, `node`, `etcd` |
| `pir-a` | node `9100` | `node` |
| `pir-b-ops` | auditor `9469`, node `9100` | `nyx-kt-auditor-v2`, `node` |
| `auditor-java` | Java auditor `9469`, node `9100` | `nyx-kt-auditor-java-v2`, `node` |

Static `file_sd` files committed in `ops/prometheus/file_sd/` cover `etcd.json`
(`10.44.0.1:2379`, `10.44.0.6:2379`, `10.44.0.3:2379`), `patroni.json`
(`10.44.0.1:8008`, `10.44.0.6:8008`), `pgbouncer.json` (`127.0.0.1:9127`) and
`nyx-kt-auditor-java-v2.json` (`127.0.0.1:9469`, `host: auditor-java`); the
deploy writes `nyx-api.json` and `nyx-relay.json` on `core`/`core-b`.

- Unit: `ops/systemd/nyx-prometheus-agent.service` (without `EnvironmentFile`;
  agents don't need secrets). Config agent: `ops/prometheus/agent.yml` (one
  `file_sd` per job, e.g.
  `/etc/prometheus/file_sd/nyx-sidecar.json`; files are not created meaningfully
  that host is not running the service — a host without the service is a no-go
  raises false `up == 0`). Each entry **requires** to be labeled
  `"labels":{"host":"edge"}`: agent mode rejects `external_labels`, so label
  that's what differentiates `node`/`postgres`/`redis` between hosts.
- Center: `ops/prometheus/prometheus.yml` is still used for deployment one
  hosts; on multi-host use `ops/prometheus/central.yml` (**without**
  `scrape_configs`, receiver only) with `--web.enable-remote-write-receiver`
  and `--web.listen-address=127.0.0.1:9090 --web.listen-address=10.44.0.5:9090`
  (loopback for Grafana/SSH, WG address for the agents).
  The alert rule +`promtool test rules` remains in the center. Copies the loopback target
  to the center will create a dual host ops series (agent + center).
- **Host ops has his own unit** in `ops/systemd/`:
  `nyx-prometheus-central` (config `central.yml`, storage `/var/lib/prometheus`),
`nyx-alertmanager` (`:9093`), `nyx-ntfy-relay` (`:9095`, ntfy topic in
  `/etc/nyx/alertmanager/ntfy-relay.env` 0600), and `nyx-grafana` (`:3001`,
  provisioning from `ops/grafana/ops-host/`). Install sequence + verification command
  is at `ops/systemd/README.md`; those files are not in the zip deploy.
- **Mute host alarm.** `up{job="nyx-api"} == 0` only lights up when the agent is still
  life and scrape fail. If the entire host dies, there are no samples at all;
  therefore the rule `NyxMetricsSourceSilent` uses `absent_over_time(...)` per
  job (see `alerts.yml`). Without these rules, multi-host agents are even more blind
  rather than scrape directly.
- Do not open `9464`–`9469`, `9090`, `9093`, or `3001` to a public WG; UI
  Grafana/Prometheus is accessed via tunnel/SSH, and remote-write only accepts
  addresses of the WG agents.

> ℹ️ The pre-upgrade sizing notes ("low-memory Postgres", replica caps, `password.ts` Argon2 "sweet spot") were written for the 1 GB box — treat them as historical context, not current constraints.

## 10.2 CI (`.github/workflows/ci.yml`)

On PR and push to `main`:

| Job | Content |
|---|---|
| `build` | fast gate `scripts/check-wasm-artifacts.sh` + `scripts/check-vendor.sh` → Go build/vet/test `server/kt-query` **from vendor** → frozen-lockfile install → `prisma generate` → `pnpm run build` |
| `wasm` | [R1] REBUILD `packages/spqr-wasm` and `packages/keytrans-wasm-v2` (local fork) then compare hash with `packages/wasm-artifacts.json` (`scripts/wasm-repro-build.sh --verify`) — binary sent to browser must be able to prove its origin |
| `unit` | `pnpm run test` + `test:coverage` — all test servers (`node:test` + `tsx`) and web (vitest), S3 smoke via `rclone serve s3`, with per-glob coverage floor (`docs/11` §11.1d); on the PR, `scripts/check-changed-lines.mjs` reports a new untested line (non-blocking). Deliberately without numbers in this document: the calculations change with each additional test, and the stale numbers here are misleading |
| `pir-sidecar` | Rust `server/pir-sidecar`: `cargo fmt --check`, `clippy`, `test` |
| `sidecar` | Rust `server/transport-sidecar`: fmt, clippy (deny warnings), protocol + deterministic fuzz tests, HPKE X-Wing decrypt vector |
| `lint` | **BLOCKING** — `pnpm run lint` = `oxlint` per package; 0 findings for `error` + `correctness`, `no-unused-vars` is `error`; plus PQ-only guard (`scripts/check-pq-only.mjs`) and `STATUS.md` drift guard (`pnpm run check:status`) |
| `format` | `pnpm run format:check` (oxfmt) |
| `alerts` | `SKIP_LIVE=1 scripts/drill-alerts.sh` — 4-layer Prometheus rules drill (§10.12); rules referencing undeclared metrics are rejected here |
| `dr-oracle` | [WS-G(6)] `tools/dr-oracle` (Go, second implementation without libsodium): vet/test + gate drift vector committed + test NYX↔oracle & two-way interop |
| `kt-recovery-v2` | `scripts/kt-v2-restore-drill.sh` — 11-step KT v2 restore drill (§10.13) |
| `audit` | `pnpm audit --prod` + pnpm overrides + action pin check |
| `e2e-shards` | `E2E core shard (1/2, 2/2)`: Postgres 18 + Redis 7 services, one shard DB each, `prisma db push` (consent env), Playwright chromium core suite (`e2e/core-specs.json`) |
| `e2e-extras` | `E2E extras`: OPFS/PQ v2/OHTTP/alert scrape specs on own Postgres+Redis, plus Firefox + WebKit smoke against a **production build** (`playwright.browsers.config.ts`) |
| `e2e` | Merges shard reports, runs the required-tests gate (`--self-test` + `--project chromium --core`), stores the flake summary |
| `e2e-chrome` | Full Chrome via apt + Rust sidecar built & started; cert hash parsed into `VITE_TRANSPORT_CERT_HASH`; **coturn installed & started** (loopback relay, `allow-loopback-peers` only in CI) with `TURN_URLS`/`TURN_STATIC_AUTH_SECRET` in the job env; runs only the WebTransport/TURN subset (`e2e/wt-specs.json`) with gate `--core --core-specs e2e/wt-specs.json` |
| `e2e-stack` | Full Chrome via apt + `bash scripts/sim/e2e.sh`: Docker Compose brings up nginx/Vite, API, WebTransport sidecar, OHTTP relay, two PIR sidecars, KT v2 + auditor, Postgres/Redis, coturn and the `core-b` group (Postgres standby, PgBouncer, `server-b`). **Owner of the full `chrome` suite** (34 tests) and its `--project chrome` gate since 2026-11-29 |

Recovery is not just per-PR: **`drills.yml`** runs scheduled (Monday 04:00 UTC) + `workflow_dispatch` and runs three drills at once — alert promtool (`SKIP_LIVE=1`), KT v2 11-step restore, and restore client (`.nyxbak` on top of a temporary Postgres dump). This is the only automatic path for `client-restore`; procedural details in `docs/39` §39.4b/§39.5. **`nightly.yml`** (02:00 UTC) runs the 1-hour fuzz campaigns, k6 load on an ephemeral stack, Firefox/WebKit smoke, axe a11y, and the HTTP contract test; **`supply-chain.yml`** (Monday 05:00 UTC) runs `cargo audit -D warnings` on the six Cargo.lock files; **`codeql.yml`** runs CodeQL; **`dependabot-lockfile.yml`** regenerates the lockfile for Dependabot PRs.

## 10.3 Deploy pipeline (`deploy.yml`)

`deploy.yml` is **manual** (`workflow_dispatch`) — push to `main` just runs `ci.yml`, doesn't deploy anything. When run, it runs:

- **Guards (fail fast, before install):** `scripts/check-wasm-artifacts.sh` (committed WASM artifact + manifest hash match `packages/wasm-artifacts.json`) and `scripts/check-vendor.sh` (vendor-matched Signal source pin match `NOTICE`) — without these two, a clean clone cannot be rebuilt.
1. Install (frozen lockfile) → secrets assert (`VITE_TURNSTILE_SITE_KEY`, `VITE_PIR_MANIFEST_KEYS`, `VITE_PIR_RELAYS`; the PIR secrets are parsed and checked for two different relays) → build shared → web → marketing → server (incl. `prisma generate`) → Rust sidecar (`cargo build --release`) → KT log service binary (`bash server/kt-query/build.sh`, from vendor; §10.15). The production web build bakes `VITE_OHTTP_ENABLED=1`, `VITE_OHTTP_TOKEN_MODE=on`, `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1` and the two PIR secrets (§10.19).
2. Package to `nyx-deploy.zip`: manifest root + `packages/shared` (+ `dist`) + `web/dist` + `marketing/dist` + `server/{src,dist,package.json,tsconfig.json,prisma}` + binary sidecar + `server/kt-query/{nyx-kt-query-v2,nyx-kt-auditor-v2,nyx-kt-v2-init}` + `ops/systemd/`. **Not** included: `ops/nginx/nyx.conf`, `ops/{prometheus,grafana}`, `scripts/`, `docker-compose.yml`.
3. SCP to VPS (`root@…`) → `pm2 stop nyx-api nyx-sidecar nyx-relay` → old KT binary saved as `nyx-kt-query-v2.prev` (fast rollback) → unzip to `/root/nyx-app` (overwrite; `server/{src,dist}`, `web/`, `marketing/` deleted first).
4. On VPS: `pnpm install --frozen-lockfile` → **copy `/root/nyx-app/.env` → `server/.env`** (product secrets live only on the VPS) → `prisma generate` → `prisma db push` (consent env; if it fails the deploy **stops before pm2 restart**, and a schema-mismatch check runs) → deploy web/marketing to `/var/www/…` → reload nginx → verify `JWT_SECRET` (≥32 chars, not `dev-secret`; warns on empty `CSRF_SECRET`/`COOKIE_DOMAIN`) and the **production privacy profile** (`OHTTP_ENABLED=1`, `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1`, OHTTP keys, `PIR_SERVERS`/`PIR_MANIFEST_KEYS`/`PIR_SIGNING_KEYS`; missing/off stops before `pm2 delete`) → `pm2 delete` + `NODE_ENV=production pm2 start` `nyx-api` (`-i max`, `--max-old-space-size=1024`), `nyx-relay` (fork, `--max-old-space-size=512`) and `nyx-sidecar` → `pm2 save --force` → write Prometheus `file_sd` `nyx-api.json`/`nyx-relay.json` via `scripts/metrics-targets.mjs` (when `/etc/prometheus` exists).
5. KT v2 log service (§10.15): still v1 unit `enabled` shut down + removed (retired, `docs/38`), binary on-`chmod +x`, unit `/etc/systemd/system/nyx-kt-query-v2.service` (+auditor v2) refreshed from `ops/systemd/` + `systemctl daemon-reload`. If the config doesn't exist yet, `nyx-kt-v2-init` runs bootstrap. If unit **`enabled`**: `systemctl restart nyx-kt-query-v2` → wait 2 s → `is-active` + `curl 127.0.0.1:8089/healthz`; failed ⇒ deploy stopped **red** (KT log dead = new identity key not audited). If not `enabled`: just an informative message — first installation is on `ops/systemd/README.md`.
6. OHTTP Relay (§10.18): unit `/etc/systemd/system/nyx-ohttp-relay.service` is refreshed from `ops/systemd/`. If the unit is **`enabled`**: make sure `server/dist/ohttp/relay.js` is there, `systemctl restart nyx-ohttp-relay`, then `is-active` + `curl 127.0.0.1:4100/healthz`; failed ⇒ deploy red. If not `enabled`: informative message (the relay is still served by the API if `OHTTP_RELAY_EXTERNAL` is not set). Sidecar PIR **not** participating in deployment (no system unit/pm2 yet).
7. Optional drift check: if `/root/nyx-selfhost` exists, `scripts/sync-selfhost.sh --check` reports drift as a warning (never fails the deploy).

> ⚠ Any change to `.env` on the VPS will be **overwritten from `/root/nyx-app/.env`** on the next deploy. Edit the root file, not `server/.env`.

## 10.4 VPS runbook (SSH)

```bash
ssh -i <key> root@<VPS>

pm2 list                                # nyx-api (cluster), nyx-sidecar (fork), nyx-relay (fork, §10.10.0)
pm2 logs nyx-api --lines 100 --nostream # API logs
pm2 restart nyx-api                     # restart after .env change
systemctl status postgresql redis-server
systemctl status nginx coturn            # reverse proxy + TURN primary (if already installed)
pg_isready && redis-cli ping
free -m                                 # RAM pressure watch
ls /root/backups/                       # nightly pg_dumps
curl -s 127.0.0.1:9464/metrics | head    # NYX metrics exporter (loopback, §10.12)
curl -s 127.0.0.1:8089/healthz           # KT v2 service: {treeSize,timestamp} (§10.15)
ls /var/lib/nyx/kt-v2-snapshots/         # verified KT snapshot archive (§10.13)
```

## 10.5 Post-deploy checklist

1. `curl https://api.nyx.example/health` → `{"status":"ok"}`.
2. `pm2 logs nyx-api` — no `DatabaseNotReachable` / `TlsConnectionError`; sweeper started. If it's `WSS_GATEWAY=relay`, checks `pm2 status nyx-relay`, handshakes `/socket.io` via ingress, and the API replies **404** for `/socket.io` (the gateway must not remain attached to two processes).
3. Open the app with a **hard reload** (service worker update) — check console for `missingKey` or CSP violations.
4. Register + send a message between two accounts.
5. Confirm no `unsafe-eval` CSP errors (Zod jitless must be intact).
6. [R11] Read boot warning `⚠️  [startup]` in `pm2 logs nyx-api`: guard
   anti-abuse is reported there, and
   gauge `nyx_abuse_guard_enabled` should generate alert `NyxAbuseGuardDisabled`
   lights up if the guard is intentionally turned off. Don't leave the alert on
   without an explicit decision.
7. [R1] Make sure CI job `wasm` is green: the deployed WASM binary is proven to originate
   from `vendor/signal/*` (`scripts/wasm-repro-build.sh --verify`).
8. [§10.15] KT v2 service on: `systemctl is-active nyx-kt-query-v2` → `active`,
   then `curl -s http://127.0.0.1:8089/healthz` → `{treeSize,timestamp}`, and
   `/api/keys/kt/*` answers the proof (not 503 `KT_QUERY_DISABLED`). `GET /config`
   should be `abiVersion: 2`. Full health check `nyx-kt-query-v2 -check` opens
   LevelDB, so **stop service first** (`systemctl stop`, then `start`) — different
   tree head with `latest.json` last means database and archive are out of sync.
9. [§10.12] `curl -s http://127.0.0.1:9464/metrics` is on, and
   `nyx_metrics_rejected_total` remains **0**.

## 10.6 Environment variables (full table)

### Server (`/root/nyx-app/.env`)

**Required in production.** `config.ts` warns of empty mandatory vars (`PORT`, `CORS_ORIGIN`, `JWT_SECRET`) and **refuses boot** if `JWT_SECRET` is empty / has a value of `dev-secret`; `NYX_AT_REST_PEPPER` throws an error once used with no value in production. Privacy Pass does not have an issuer key since `docs/45` §45.2.2.

| Var | Purpose |
|---|---|
| `DATABASE_URL` | `postgres://nyx:<pw>@127.0.0.1:5432/nyx_app` (local PostgreSQL, plaintext — `server/src/lib/prisma.ts` adds `sslmode=require` **only** for non-local hosts) |
| `DIRECT_URL` | (optional) URL for `prisma db push`; `prisma.config.ts` uses `DIRECT_URL \|\| DATABASE_URL` |
| `PORT` | Express Port (default `4000`) — join mandatory env list `config.ts` |
| `CORS_ORIGIN` | Allowed origins, separated by commas (production default `https://app.nyx.example`) |
| `JWT_SECRET` | Token signing (≥32 chars). Production refuses to boot if empty / value `dev-secret` |
| `CSRF_SECRET` | CSRF state secret. Empty in production → falls to `JWT_SECRET` + boot warning (weaker isolation) |
| `NYX_AT_REST_PEPPER` | [docs/28 Tier 0] Pepper hash identifier at-rest + key seal `p1`. **Required**: `utils/atRestSecrets.ts` throws an error in production without this; leak = reversible DB dump |
| `NYX_AT_REST_KEYRING` / `NYX_AT_REST_KEYRING_FILE` | [docs/10 §10.17] Key ring for `ENC2:<keyId>:…` (AAD). Blank = only pepper derived `p1` keys. Fill in JSON `{active,keys}` or file path 0400. No job re-seal: do not rotate as long as there is a sealed line |
| `NODE_ENV` | `production` — **set `deploy.yml`** (`NODE_ENV=production pm2 start …`), no longer relied on from `.env`. Defining cookie `Secure`, production CSP/HSTS, guard `JWT_SECRET`, and morgan access-log shutdown (§10.20) |

**Behavior & features** (blank = dead feature / visible degradation):

| Var | Purpose |
|---|---|
| `HOST` | Interface bind, default `127.0.0.1` (`server/src/index.ts`) — single host tunnel. In tier 5-host, the OHTTP relay at `edge` requires `HOST=10.44.0.1` (WG address), not `0.0.0.0`; do not open without reason |
| `APP_URL` | Origin public API (used in links/redirects) |
| `REDIS_URL` | `redis://127.0.0.1:6379` — bridge pub/sub, rate limit, presence. Cross-host: `redis://:<pass>@10.44.0.1:6379` via WG + `requirepass` (§10.1.1) |
| `BACKUP_KEY_SECRET` | HMAC lock backup object R2 (fallback `JWT_SECRET` + warning; must be **STABLE** — JWT_SECRET rotation will leave old cloud backups undiscovered, `docs/31` §31.6b) |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` / `R2_PUBLIC_DOMAIN` | Cloudflare R2: encrypted blobs + KT snapshot archive |
| `UPLOAD_BYTE_QUOTA_BYTES` / `UPLOAD_BYTE_QUOTA_WINDOW_SECONDS` | Per-account upload byte quota; defaults 5 GiB per 3600 s, enforced atomically in Redis before presign/multipart create |
| `OHTTP_PRIVATE_KEY` / `OHTTP_PUBLIC_KEY` | [docs/45 §45.5 Phase 3] P-256 gateway key pair (key id 1); `OHTTP_NEXT_*` for rotation (key id 2). Generate: `pnpm --filter nyx-server run ohttp-key:generate`. Private key only at `/root/nyx-app/.env` (0600) |
| `OHTTP_XWING_PRIVATE_KEY` / `OHTTP_XWING_PUBLIC_KEY` | [docs/45 §45.2.4] X-Wing hybrid slot (key id 3; public 1216 bytes). Optional and must be filled in both. New clients request via `Accept: application/ohttp-keys+xwing`; The old client remains P-256. `OHTTP_XWING_NEXT_*` for rotation (key id 4). Generate: `pnpm --filter nyx-server run ohttp-key:generate -- --suite=xwing` |
| `OHTTP_RELAY_EXTERNAL` | [docs/37 P7] `1` = OHTTP relay is executed by a separate process; The API does not install `/api/ohttp/relay`. Need `nyx-ohttp-relay`; client uses default same-origin `/api/ohttp/relay` (nginx → `:4100`), `VITE_OHTTP_RELAY_URL` only if the relay is on another origin (§10.18) |
| `OHTTP_TOKEN_MODE` | `on` (default) \| `off`. `off` = relay prints own token (requires session/CSRF, loopback only) — required same `OHTTP_INTERNAL_TOKEN` or `JWT_SECRET` on all workers (§10.18) |
| `OHTTP_INTERNAL_TOKEN` | [audit F-06/N9-01] Relay secret → gateway **and** relay client tag HMAC key (≥32 characters). When `OHTTP_TOKEN_MODE=off` is empty = HMAC(`JWT_SECRET`) deterministic (without both boot fails); in mode `on` empty = no client tag. Explicit content **also in `on` mode** if the relay is its own process/systemd, with the same values ​​in API and relay (§10.18) |
| `OHTTP_GATEWAY_TARGET` / `OHTTP_GATEWAY_TRUSTED_HOSTS` | [docs/37 P7] Gateway destination for separate process relay (required loopback unless host is named in CSV `TRUSTED_HOSTS`) — §10.18 |
| `PP_SYNC_REQUIRED` | [docs/45 §45.2.2] Default ON (`1`): anonymous sync without a valid Privacy Pass proof answers `403 PP_PROOF_REQUIRED` (fail-closed); explicit `0` is test-only and production rejects off. Client generates 256-bit token; server stores only HMAC commits (`NYX_AT_REST_PEPPER` must be stable). Metrics `nyx_privacy_pass_total{route,result}` + alert `NyxPrivacyPassDenied`. Procedure: §10.22 |
| `MAILBOX_PUSH_WAKEUP` | [docs/45 8D] `on` (default): mailbox post sends a content-free push wake-up (`MAILBOX_WAKEUP_PAYLOAD`) to bound capability subscriptions. `off`: no wake-up |
| `PRIVACY_STRICT_MODE` | [docs/45 8D] `1`: disables mailbox push wake-up even with VAPID keys configured |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile verify (register/PoW) |
| `VAPID_SUBJECT` / `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Web Push |
| `TURN_URLS` / `TURN_STATIC_AUTH_SECRET` / `TURN_TTL` | coturn self-host **primary** (WebRTC): time-limited HMAC credentials, username uses `identityTag` (not userId). Empty → dropped to Cloudflare (`docs/10` §10.6) |
| `ICE_STUN_URLS` | Operator's STUN (optional, separated by commas). Blank = **none** third party STUN; TURN failure becomes visible 503/502 (`docs/45` §45.3.1) |
| `CF_ACCOUNT_ID` / `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Cloudflare TURN (WebRTC) — **backup** as of WS-E(1) |
| `KT_V2_SERVER_URL` / `KT_TIMEOUT_MS` | gRPC test-update log KT v2; equate to `-write-addr` `nyx-kt-query-v2` (`http://127.0.0.1:8088`). Blank = log writing disabled (`docs/32` §32.8). `KT_SERVER_URL` (v1) no longer read — only triggers boot warning |
| `KT_QUERY_URL` / `KT_QUERY_TIMEOUT_MS` | KT v2 read service (`http://127.0.0.1:8089`). Blank = `/api/keys/kt/*` answers 503 `KT_QUERY_DISABLED` and the client falls to TOFU (metric `result="disabled"`). Designate service v1 = all verdicts `unavailable` (client receives only `abiVersion: 2`) |
| `KT_SNAPSHOT_DIR` | Archive directory belongs to `nyx-kt-query-v2` (default `/var/lib/nyx/kt-v2-snapshots`); filled = 03:30 daily upload to R2 + 30 day retention (§10.13) |
| `MIN_CLIENT_VERSION` | [R2] Minimum client version (e.g. `3.0.0`). Clients with smaller versions are rejected `426 CLIENT_TOO_OLD` + “update application” message — not a silent loss of group keys. Empty = app version from `package.json`; clients **without** version headers always pass except `CLIENT_VERSION_REQUIRE_MUTATIONS=1` (§10.14) |
| `CLIENT_VERSION_REQUIRE_MUTATIONS` | [D1] Default ON (`1`): **mutation** (non-GET/HEAD/OPTIONS) without a readable version header is rejected `426 CLIENT_VERSION_REQUIRED`; reads stay fail-open. Explicit `0` is test-only and production rejects off — see §10.14 |
| `METRICS_HOST` / `METRICS_PORT` | Loopback metrics exporter (default `127.0.0.1:9464`; `0` = off) — §10.12 |
| `WSS_GATEWAY` | `api` (default) = socket.io gateway attached to API process; `relay` = only process `nyx-relay` serves it. Change AFTER nginx passes `/socket.io` to `RELAY_PORT` — §10.10.0 |
| `RELAY_PORT` / `RELAY_HOST` | WSS relay address (default `4001` / `127.0.0.1`). Invalid port refuses boot; empty host falls into loopback |
| `RELAY_METRICS_PORT` | Exporter metric relay (default `9466`; `0` = off). When `WSS_GATEWAY=relay`, `nyx_wss_ingress_seconds` leave here — §10.10.0 |
| `ABUSE_REGISTRATION_GUARD` | `on` \| `shadow` \| `off`. Default ON: `on` guards burst registration (per HMACized IP, per installation, per ASN) **hold**; `shadow` evaluates but does not arrest (measuring NAT false positives via `nyx_registration_guard_observed_total`); explicit `off` is test-only and production rejects it. `docs/10` |
| `ABUSE_REQUIRE_ATTESTATION` | `on` = ALL new accounts require hardware attestation. The per-ASN sybil burst heuristic still requests attestation even though this `off` |
| `ABUSE_ATTESTATION_FORMATS` / `ABUSE_ATTESTATION_BLOCKED_AAGUIDS` / `ABUSE_ATTESTATION_ROOTS` | Attestation policy: accepted formats, blocked AAGUID, trusted root fingerprint |
| `ABUSE_ATTESTATION_ALLOW_SELF` / `ABUSE_ATTESTATION_ALLOW_NONE` / `ABUSE_ATTESTATION_ALLOW_SYNCED` / `ABUSE_ATTESTATION_ALLOW_UNATTESTED` / `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN` / `ABUSE_ATTESTATION_ALLOW_NO_AIK_EKU` | Relaxation of verification. `ALLOW_NONE=on` + `ALLOW_SYNCED=on` + `none` in `ABUSE_ATTESTATION_FORMATS` = **passkey mode**: accepts Google/Apple synchronized passkeys (`fmt: none`, `multiDevice`) used by default on Android/iOS; gate only proves the authenticator has UV. `ALLOW_UNATTESTED=on` = devices without an authenticator at all may register without proof (only if the request comes from a global policy, not from a per-ASN burst). Both paths create a `isVerified=false` account (sandbox: upload & broad search closed) and raise a boot warning. `ALLOW_SELF`/`ALLOW_UNVERIFIED_CHAIN` remain **test only** — both allow the "hardware" tier to be faked |
| `ASN_DB_FILE` | LOCAL `prefix,asn` table (GeoLite2-ASN export). Blank = ASN layer is disabled; the raw IP is never saved, only the peppered value enters Redis |
| `COOKIE_DOMAIN` | Session/CSRF cookie domain (e.g. `.nyx.example`); blank = host-only cookie (§10.20) |
| `WEBAUTHN_ORIGIN` / `WEBAUTHN_RP_ID` | WebAuthn origin list (https, comma-separated) and RP ID; RP ID is derived from the shared parent domain when omitted |
| `NYX_OPRF_SEED` | Optional base64url 32-byte OPRF seed; default `HMAC(NYX_AT_REST_PEPPER, "NYX_OPRF_SEED_V1")` |
| `NYX_TRUSTED_PROXIES` | CSV of proxy IPs/CIDRs trusted for `CF-Connecting-IP` (empty = loopback only, §10.18) |
| `OHTTP_ENABLED` | Default ON: mounts `/api/ohttp`; boot fails without OHTTP keys. Explicit `0` is a test-only kill switch (router not mounted); the production guard rejects it (deploy guard, §10.19) |
| `OHTTP_TRUSTED_PROXIES` | CSV of proxy IPs/CIDRs for the OHTTP relay/gateway limiters (empty = loopback) |
| `OHTTP_RELAY_TARGET` | API-side relay target (default `http://127.0.0.1:<PORT>/api/ohttp/gateway`); separate relay process uses `OHTTP_GATEWAY_TARGET` |
| `OHTTP_RELAY_HOST` / `OHTTP_RELAY_PORT` / `OHTTP_RELAY_ALLOW_PUBLIC_BIND` | Separate relay bind (default `127.0.0.1:4100`); non-loopback bind refused unless `ALLOW_PUBLIC_BIND=1` |
| `OHTTP_RELAY_MAX_BODY` / `OHTTP_RELAY_RATE_LIMIT` | Separate relay body limit and per-minute limiter |
| `OHTTP_API_RATE_LIMIT` | API-side OHTTP relay/gateway limiter per client tag (per minute, default `120`); override only for a single-IP E2E stack |
| `PREVIEW_TOKEN_SECRET` | ≥32-char shared secret for account-free 120 s preview capability tokens (API signs, egress verifies); missing returns 503 from `/api/previews/token` and there is no direct API preview fallback |
| `PREVIEW_OHTTP_*` / `PREVIEW_OHTTP_INTERNAL_TOKEN` | Preview gateway key pair (separate from core `OHTTP_*`), relay→egress token; only on `egress`/preview relay, never in the core API |
| `EGRESS_HOST` / `EGRESS_PORT` / `EGRESS_ALLOW_PUBLIC_BIND` | Preview egress bind (`10.44.0.8:4200` on prod; `0.0.0.0:4200` in Docker with the flag; loopback default) |
| `KT_V2_BACKFILL_ON_LOGIN` | `1` = backfill KT v2 log at login (opt-in, off by default) |
| `LINK_HISTORY_ENABLED` | `on` (default) / `off` for linked-device history archive |
| `DELETED_ACCOUNT_RETENTION_DAYS` | Retention of deleted-account rows (default `30`) |
| `DATABASE_POOL_MAX` | Prisma connection pool size (default `10`) |
| `GENERAL_RATE_LIMIT_MAX` / `PRESENCE_RATE_LIMIT_MAX` | Rate-limit ceilings (defaults `300` / `2400` per minute) |
| `SKIP_RATE_LIMIT` | Test-only bypass for rate limits; never set in production |
| `ABUSE_ATTESTATION_ROOTS_FILE` / `ABUSE_ATTESTATION_ROOTS_META` | PEM bundle of vendor attestation roots and its `.meta.json` (drives boot warning + `NyxAttestationRootBundleStale`, §10.16) |
| `PIR_*` | Two-server PIR (`PIR_ENABLED`, `PIR_SERVERS`, `PIR_MANIFEST_KEYS`, `PIR_SIGNING_KEYS`, `PIR_SHARD_DIR`, `PIR_ADMIN_TOKEN`, `PIR_RECORD_BYTES`, `PIR_OPRF_ENABLED`, `PIR_DIRTY_REFRESH_CRON`) — default ON; boot fails without `PIR_SERVERS`/keys. Explicit `0` is test-only and production rejects off; see §10.19 |

> Note: `RESEND_API_KEY` and `SUPABASE_URL/SUPABASE_SERVICE_KEY` which were previously in this table **are no longer in the code** (there is no use of `process.env.*` or `.env.example`) — do not set them again.

### `nyx-sidecar` (Rust process env, `docs/08` §8.2)

`JWT_SECRET` (must be the same as API — AUTH token verified in sidecar), `REDIS_URL`, `TRANSPORT_PORT` (default `33333`, **UDP**), optional `PROD_CERT_PATH` / `PROD_KEY_PATH` (CA certificate in production; without both sidecar creates self-signed and prints its hash), `TRANSPORT_METRICS_ADDR` (default `127.0.0.1:9465`; **required loopback** — non-loopback address rejected on start;

### `nyx-kt-query-v2` (KT log process env, §10.15) — the only log since 2026-10-28

`KT_V2_CONFIG_FILE` (config YAML contains ML-DSA key + `db.file`),
`NYX_KT_V2_QUERY_ADDR` (default `127.0.0.1:8089`), `NYX_KT_V2_WRITE_ADDR`
(`:8088`), `NYX_KT_V2_AUDITOR_ADDR` (`:8087`), `NYX_KT_V2_SNAPSHOT_DIR`,
`NYX_KT_V2_SNAPSHOT_INTERVAL` (`24h`), `NYX_KT_V2_SNAPSHOT_KEEP` (`7`),
`NYX_KT_V2_METRICS_ADDR` (default `127.0.0.1:9468`; mandatory loopback, `0` = off).
Unit + example env: `ops/systemd/nyx-kt-query-v2.*`; ML-DSA auditors:
Go `nyx-kt-auditor-v2.*` (`NYX_KT_V2_AUDITOR_*`, metrics `:9469`) on
`pir-b-ops`, and the Java fork `nyx-kt-auditor-java-v2.*` on `auditor-java`
(`10.44.0.7`; jar from `server/kt-auditor-java-v2/build.sh`, own `state.pb`,
loopback metrics `:9469` matching the Go auditor metric names). Moment `/etc/nyx/kt-v2/config.yaml` doesn't exist yet,
`deploy.yml` is running `nyx-kt-v2-init` then `enable` both log/Go-auditor units
(automatic bootstrap); after `enabled`, every deploy restart + health-check.
`nyx-kt-v2-init` accepts `-second-auditor-name` / `-second-auditor-key` to
register a second ML-DSA auditor (`-add-second-auditor` on an existing config
adds the key/entry without changing the log identity; run it on a host separate
from log and `pir-b-ops`; verifier requires fresh heads from all configured
auditors — see `docs/34` §34.8). The Java auditor unit is installed manually on
`auditor-java` (not shipped by `deploy.yml`). All addresses = loopback or WG;
no KT ports should be public.

### Web (`web/.env` → build-time `VITE_*`, injected `deploy.yml` from secrets)

| Var | Purpose |
|---|---|
| `VITE_API_URL` | Origin REST API |
| `VITE_TRANSPORT_URL` | Origin WebTransport (ex. `https://rt.nyx.example:33333`); empty = derived from `VITE_API_URL` **only if absolute**. With the relative `VITE_API_URL`, WebTransport is bypassed and the client directly uses WSS (§10.20) |
| `VITE_TRANSPORT_CERT_HASH` | Sidecar certificate pin. Used when this variable is set — dev/localhost and simulation stack production build; real production leaves it blank so uses trust CA `rt.nyx.example` |
| `VITE_TURNSTILE_SITE_KEY` | Turnstile site — asserted by `deploy.yml` |
| `VITE_VAPID_PUBLIC_KEY` | Web Push public key |
| `VITE_APP_SECRET` | Client application secret (taken from CI secrets during build) |
| `VITE_WSS_TRANSPORTS` | Transports socket.io for WSS fallback (e.g. `websocket` behind LB without sticky) — §10.10 |
| `VITE_WSS_URL` | Origin relay WSS if the client does not pass nginx `/socket.io`; empty = origin API — §10.10.0 |
| `VITE_FORCE_WSS` | `1` = skip WebTransport and use WSS directly (self-host without sidecar) |
| `VITE_OHTTP_ENABLED` / `VITE_OHTTP_RELAY_URL` / `VITE_OHTTP_TOKEN_MODE` | OHTTP client switch, optional relay override, token mode synced with the server. The production build bakes `VITE_OHTTP_ENABLED=1` and `VITE_OHTTP_TOKEN_MODE=on` |
| `VITE_PIR_ENABLED` / `VITE_PIR_OPRF_ENABLED` | Two-server PIR + OPRF search flags (§10.19); both default ON and the production build bakes both to `1` |
| `VITE_PIR_MANIFEST_KEYS` / `VITE_PIR_RELAYS` | Pinned manifest ML-DSA keys per server and the two relay URLs; injected from GitHub secrets by `deploy.yml` and asserted (exactly two keys, two different relays) |
| `VITE_PQ_BENCH` | `1` exposes the PQ device benchmark page in production builds (`PqDeviceBenchPage`) |
| `INDEXNOW_API_KEY` | Ping IndexNow after build |

> The old `VITE_SPQR_FORCE_V1` / `VITE_SPQR_FORCE_V2` switches are no longer read by the client: the SPQR braid v2 path is the only wire (`docs/04` §4.5).

## 10.7 Secrets policy

- `.env` files are gitignored; `.env.example` (root) and `server/.env.example` are the templates — each var in §10.6 has its comment there.
- GitHub Actions secrets: `VPS_HOST/PORT/USER/SSH_KEY`, `VITE_API_URL`, `VITE_TRANSPORT_URL`, `VITE_TURNSTILE_SITE_KEY` (assert on deploy), `VITE_APP_SECRET`, `VITE_VAPID_PUBLIC_KEY`, `INDEXNOW_API_KEY`, `CI_DATABASE_URL` (optional). **`VPS_SSH_KEY`** = intact OpenSSH private key (header/footer included) whose public key is in `/root/.ssh/authorized_keys`; `VPS_PASSWORD` has been **not** read since 2026-11-29 (docs/45 §45.3.2 #9), so install that secret before the next deploy or the scp/ssh step fails. `VITE_TRANSPORT_CERT_HASH` is **not** a secret deploy — it is parsed from the sidecar banner only on job `e2e-chrome` and for local dev.
- Do not commit: DB passwords (VPS: `/root/.nyx_db_pass`), VAPID private keys, R2 secret keys, sidecar private keys (`*.der`).
- **required** keys only in production `.env` (not in DB, not in backup): `NYX_AT_REST_PEPPER` and config YAML `nyx-kt-v2` (ML-DSA keys `signing-key`/`prefix-key`/`opening-key` log KT). Leaking pepper = at-rest identifier can be reversed; leak of KT log key = log can be written by other parties.

## 10.8 Rollback

1. `git revert <bad commit>` → push → deploy reruns.
2. DB has no automatic migration rollback — restore the latest nightly dump if a destructive `db push` shipped (downtime + `pg_restore`).

## 10.9 Security hardening sync (2026-08-23)

Remediation of `SECURITY-ASSESSMENT-2026-08-23.md` (plan: `.omo/plans/security-remediation.md`) landed in commits `d0ba35b0` (H1/H2/M1/M3), `9d520856` (M2 OTPK quota), `32814663` (L2 CSP), `9a6584d5` (nginx real_ip/XFF), `dd00d425` (I1 metadata). Everything below is **manual ops** — `deploy.yml` does **not** ship `ops/nginx/nyx.conf`, so the VPS nginx config must be synced by hand, and it must be re-synced every time that file changes in the repo.

> ⚠ **Ordering matters:** commit `d0ba35b0` sets Express `trust proxy = 2`. On the *current* (pre-sync) prod chain, `req.ip` resolves to the leftmost, attacker-forgeable XFF entry — the H1 rate-limit bypass is only fully closed **after** this nginx sync. Do the sync promptly; verify with the curls in step 4.

### Step 1 — Refresh Cloudflare IP ranges

The `set_real_ip_from` block in `ops/nginx/nyx.conf` was fetched from <https://www.cloudflare.com/ips/> on 2026-08-23 and is marked VERIFY-AT-SYNC-TIME. Re-fetch and update any changed ranges before syncing:

```bash
curl -s https://www.cloudflare.com/ips-v4; echo ---; curl -s https://www.cloudflare.com/ips-v6
```

### Step 2 — Syntax check locally

`ops/nginx/nyx.conf` is an http-context **snippet** (starts with `include mime.types`), not a full main config — mounting it directly as `/etc/nginx/nginx.conf` fails with `"types" directive is not allowed here`. Wrap it:

```bash
cat > /tmp/opencode/nginx-wrap.conf <<'EOF'
events { worker_connections 16; }
http { include /check/nginx.conf; }
EOF
docker run --rm --add-host=server:127.0.0.1 \
  -v "$PWD/ops/nginx/nyx.conf":/check/nginx.conf:ro \
  -v /tmp/opencode/nginx-wrap.conf:/etc/nginx/nginx.conf:ro \
  nginx:alpine nginx -t
# expect: syntax is ok / test is successful
```

(`--add-host=server:127.0.0.1` is needed because `proxy_pass http://server:4000` resolves the upstream hostname at parse time.)

### Step 3 — Sync to VPS

```bash
ssh -i <key> root@<VPS> 'nginx -T 2>/dev/null | grep -m1 "configuration file"'   # locate active conf path
ssh -i <key> root@<VPS> 'cp <conf-path> <conf-path>.bak.$(date +%F)'
scp -i <key> ops/nginx/nyx.conf root@<VPS>:<conf-path>
ssh -i <key> root@<VPS> 'nginx -t && systemctl reload nginx'
```

If the VPS splits server blocks into `sites-*` includes instead of consuming this file whole, merge per-block and keep the top-of-http real_ip block in the main conf.

### Step 4 — Post-sync verification

```bash
# a) Forged XFF must no longer split rate-limit buckets:
#    both requests must report IDENTICAL RateLimit-* reset/remaining values.
curl -sS -D - -o /dev/null -H 'X-Forwarded-For: 1.2.3.4'       https://api.nyx.example/api/csrf-token | grep -i ratelimit
curl -sS -D - -o /dev/null -H 'X-Forwarded-For: 5.6.7.8'       https://api.nyx.example/api/csrf-token | grep -i ratelimit

# b) Disallowed origin: HTTP 200, NO access-control-allow-origin header, NOT 500.
curl -sS -D - -o /dev/null -H 'Origin: https://evil.example'   https://api.nyx.example/health

# c) /api/keys mutations are CSRF-protected now: expect 403 EBADCSRFTOKEN.
curl -sS -D - -o /dev/null -X POST https://api.nyx.example/api/keys/prekey-bundle \
  -H 'Content-Type: application/json' -d '{"userIds":["x"]}'
```

Also re-check §10.5 items 3–5 (console free of CSP violations after hard reload).

### Step 5 — L1 hardening (updated 2026-08-24, "Option A" decision)

`rt.nyx.example` must stay **direct-to-origin**: Cloudflare does not proxy
WebTransport sessions (edge terminates HTTP/3; tunnel is HTTP(S) off-ramp only),
and Spectrum is out of budget. So `dig rt.nyx.example` keeps revealing the VPS
IP (`103.169.207.156`). The mitigation is to make that knowledge worthless:

1. **Loopback-bind every TCP listener** so nothing answers on the public IP:
   - Express: default `HOST=127.0.0.1` since commit `b36541ac` (verify:
     `ss -tlnp | grep 4000` → `127.0.0.1:4000`).
   - nginx: both server blocks now `listen 127.0.0.1:3000;` (cloudflared connects
     over loopback, unaffected). Verify after sync: `ss -tlnp | grep 3000`.
- Result: the only public socket remaining is the QUIC sidecar on
     `:33333` — designed for direct P2P (JWT auth + cert-hash pinning on client)
     — plus a coturn listener once the TURN primary is installed, which it **has to be**
     accessible to the public so calls can be relayed.
2. **Firewall default-deny inbound** (owner ops on the VPS):
   ```bash
   ufw default deny incoming
   ufw allow 22/tcp          # or restrict to your admin IP(s)
   ufw allow 33333/udp       # WebTransport sidecar (QUIC)
   # If a coturn is running (primary TURN, §10.6 / docs/10 §10.6): TURN must be
   # can be reached from the internet — equate the relay range with min-port/max-port
   # in turnserver.conf (CI uses 49160-49200; general installation 49152-65535).
   ufw allow 3478/udp
   ufw allow 3478/tcp
   ufw allow 5349/tcp
   ufw allow 49152:65535/udp
   ufw enable && ufw status verbose
   ```
cloudflared egress (:7844 outbound) is unaffected. Prometheus port/exporter and
   `nyx-kt-query-v2` **never** opens to internet: exporter keeps loopback
   (§10.12); in tier 5-host listener KT moves to WG address `10.44.0.3` and
   permitted only from relevant WG peers (§10.1.1, §10.15).
3. ~~Front `rt.` with Tunnel/Spectrum~~ — not feasible today (no CF WebTransport
   proxying); revisit if Cloudflare ships it or budget allows Spectrum.

Residual risk (accepted, documented honestly):

- **Direct-to-origin DDoS on :33333** bypasses Cloudflare absorption while `rt`
  is direct. Impact is limited to realtime transport; REST API traffic rides the
  tunnel and stays up.
- If this IP ever appeared in historical DNS records (SecurityTrails etc.), removing
  the A-record would not un-leak it — which is exactly why steps 1–2 (shrinking the
  attack surface behind the IP) matter more than hiding the record itself.

### Step 6 — Tunnel topology & origin binding (added 2026-08-23)

Actual prod topology (confirmed with owner): **all** web/API traffic rides a Cloudflare
Tunnel (`cloudflared` makes outbound-only connections; nothing listens on :80/:443 by design):

```
CF edge ──tunnel──► nginx :3000      (app.nyx.example static, nyx.example marketing)
CF edge ──tunnel──► Express :4000    (api.nyx.example REST — DIRECT, bypasses nginx)
CF edge ──tunnel──► nyx-relay :4001  (api.nyx.example/socket.io — after the WSS_GATEWAY=relay cutover)
P2P QUIC ─────────► sidecar :33333   (rt.nyx.example WebTransport)
```

Implications:

1. **nginx XFF normalization (Steps 1–3) only protects hosts that traverse nginx.**
   `api.*` reaches Express directly, so `req.ip` there can still resolve to a forged
   XFF entry regardless of nginx config. The authoritative control for the API path is
   now **code-side**: `cfAwareClientIp()` (`server/src/utils/clientIp.ts`, commit
   `fc90a530`) keys rate limits, PoW and CSRF on `CF-Connecting-IP`, which the CF edge
   always overwrites with the real client IP on both proxy and tunnel paths.
2. After deploying `fc90a530`, re-run the Step 4a curls: forged `X-Forwarded-For`
   must **no longer open fresh buckets** — identical `RateLimit-*` values expected
   for any forged header value.
3. Recommended hardening inside this topology (owner ops):
   - Express now binds to loopback **by default in code** (`server/src/index.ts`:
     `HOST` env override, default `127.0.0.1`) so the PM2 socket is not reachable
     even if the VPS firewall slips — cloudflared connects over loopback and keeps
     working unchanged. After deploy, verify with `ss -tlnp | grep 4000`: it must
     show `127.0.0.1:4000`, not `0.0.0.0:4000` / `*:4000`.
   - Keep the VPS firewall deny-all inbound except SSH and the `rt.` QUIC port.
   - Optional: route `api.*` through nginx too (tunnel → nginx :3001 → Express) for
     uniform logging/limits; not required for security once (1) is deployed.
- **WSS relay cutover:** `api.*` currently goes directly to Express `:4000`.
     Before `WSS_GATEWAY=relay`, add cloudflared ingress for the path
     `/socket.io*` to `http://127.0.0.1:4001` (or move `api.*` to nginx and
     proxy `/socket.io` to `:4001`). Without this step the API would have released the gateway
     but the path `/socket.io` still goes to `:4000` → 404 (§10.10.0).

## 10.10 Realtime horizontal scaling (added 2026-08-24)

The WSS fallback gateway (`server/src/realtime/gateway.ts`) was designed so a single
Node process today can become N replicas later without protocol changes.

### 10.10.0 Separate WSS relay process (2026-11-29)

The socket.io gateway does not have to attach to the API process. `server/src/realtime/relay.ts`
running **only** `/socket.io` on own port (`RELAY_PORT`, default `4001`, bind `127.0.0.1`), so
that the relay host in the `docs/10` §10.1 topology does not need brings REST surfaces (upload,
preview, admin, KT/PIR).

**Placement:** `nyx-relay` is in **`core`**, not `edge`. Relay holds
session token, device id, and connection metadata (class I) and requires Redis
(rate limit, pub/sub, device gateway) and Postgres (token gateway); `edge`
deliberately only for blind content services. In tier 5-host relay remains one host with
API/Redis. Separate physical relay hosts only make sense after Redis-over-WG links
tested — not yet today.

The contract — which keeps this separation from changing client behavior:

- **One gateway, not a copy.** The relay calls the same `attachWssGateway()`.
  Inbound table (`wssInboundTable()`) and downstream mapping (`wssDownstreamRoute()`)
  remains one source, so WSS events cannot be "missing, lacking, or different" from
  WT line that uses the same `realtimeHandlers`. `server/tests/relayGateway.test.ts`
  reject local event listings in relay; `gatewayParity.test.ts` rejects case
  `handleKeySync` which does not have a WSS route (gap list is now empty).
- **No dual upstream subscription.** Relay does not call
  `initializeRedisBridge()`; it just needs `redisClient` + publish client
  (`connectRelayPublishClient()`). Two processes subscribed to `nyx:upstream:*`
  would process one WT client message twice.
- **Outbound stays broadcast-and-filter.** The relay holds the `nyx:downstream`
  subscription itself and only sends to the socket it holds — no socket.io
  Redis adapter, no multiple sends to one socket.

Cutover (the default stays one process, so a deploy without this step changes
nothing). Production traffic now goes through **cloudflared → Express `:4000`
directly** for `api.*` (§10.6 Step 6), not nginx; moving the flag without moving
the `/socket.io` route will make that endpoint 404.

```bash
# 1. run relay (deploy.yml already does it as pm2 `nyx-relay`)
pm2 start server/dist/realtime/relay.js --name nyx-relay --cwd server
# 2. move ingress /socket.io to relay. Select one:
#    a) cloudflared (current topology): path api.nyx.example/socket.io*
#       → http://127.0.0.1:4001
#    b) nginx: move api.* to nginx, then
#       location /socket.io/ { proxy_pass http://127.0.0.1:4001; ... }
# 3. Just remove the gateway from the API
#    server/.env: WSS_GATEWAY=relay
pm2 restart nyx-api --update-env
```

Rollback: delete `WSS_GATEWAY=relay` (API installed gateway again) then rollback
nginx to API port — no redeployment. Clients using `VITE_WSS_URL`
directly to relay no need for nginx; other clients still use the origin API.

Relay metrics use their own exporter (`RELAY_METRICS_PORT`, default `9466`,
loopback) because `METRICS_PORT` 9464 belongs to the worker API; deploy write
`/etc/prometheus/file_sd/nyx-relay.json`. If `WSS_GATEWAY=api`, histogram
`nyx_wss_ingress_seconds` remains out of `nyx-api` and relay targets only
presents a zero series.

The alarm is `NyxRelayDown` (`up{job="nyx-relay"} == 0`, 10 minutes, group
`nyx-relay` in `ops/prometheus/alerts.yml`). He deliberately did not differentiate
`WSS_GATEWAY`: with `api` the relay is indeed idle, but the process is dead
keeps losing visibility — and when `relay`, the shutdown means the client that
fallback from WebTransport has no WSS path at all. The drill has three
case (`ops/prometheus/tests.yml`): on when `up == 0`, silent when on, and
silent on hosts that do not write `nyx-relay.json`.

**Why the design is already replica-safe** (separate process relay or in-API gateway)

| Concern | Mechanism | Multi-instance status |
|---|---|---|
| Inbound events | Delegated to `realtimeHandlers.ts` which publishes via the shared Redis relay (`nyx:upstream`/`nyx:downstream`) | ✅ any replica can process any socket's traffic |
| Rate limits | Redis Lua (`checkRateLimit`), shared counters | ✅ cluster-wide by construction |
| Single-active-device check | Redis-backed with 60s local cache | ✅ safe across replicas |
| Outbound delivery | Broadcast-and-filter: every replica subscribes `nyx:downstream`, delivers only to sockets it holds locally | ✅ no `@socket.io/redis-adapter` needed **as long as delivery keeps flowing through this subscriber — never introduce `io.to(room).emit` without adding the adapter** |
| Rolling deploys | `closeWssGateway()` drains all sockets on SIGTERM/SIGINT before `httpServer.close()` (5s hard-exit fallback) | ✅ clients reconnect to another replica instead of timing out |

**Checklist when scaling past one replica**

1. **Sticky sessions OR websocket-only transports.** The polling transport
   long-polls and must land on the same replica during handshake/upgrade. Either:
   - put a sticky LB in front of the Express replicas (nginx `ip_hash`/cookie, HAProxy),
     or
   - build the web bundle with `VITE_WSS_TRANSPORTS=websocket` — a pure WebSocket
     connection is one upgraded TCP stream that any stateless LB can route freely.
2. **Run N × `pm2 scale nyx-api <N>`** behind that LB (each binds its own port via
   `PORT`; keep `HOST=127.0.0.1`). Point cloudflared ingress at the LB instead of a
   single :4000.
3. **Redis & Postgres stay shared singletons** — they are already the coordination
   layer; nothing else to change.
4. **Memory budget**: each extra Node replica adds roughly the current RSS of
`nyx-api`. The number of replicas follows that role's host RAM — on the host 8 GB with
   Postgres/Redis together, ~4–6 replicas load; in production topology (`docs/45`
   `docs/10` §10.1) Postgres and relay are on the host itself, so the limit is not a limit
   system.
5. The Rust WebTransport sidecar keeps its own session map per replica — if you ever
   run multiple sidecars, device targeting already tolerates unknown device IDs
   (continue-on-nonmatch), but presence fan-out assumes one sidecar; treat multi-sidecar
   as unsupported until it needs to exist.

## 10.11 Default tuning one host (not a limitation)

The values below are default for **one combined host** (dev/staging, equivalent
tier 4-host). In tier 5-host (`docs/10` §10.1.1) each role has its own host,
so the RAM percentage here is recalculated per host — not an inherited number
entire system. Owner ops on VPS; `deploy.yml` does not manage
sysctl/Postgres/Redis.

**Sysctl / kernel**

- `vm.swappiness=10` — swap as emergency buffer, not work area.
- Optional: `vm.vfs_cache_pressure=50` — retains more inode/dentry cache now that RAM is not scarce.

**PostgreSQL (replaces the old low-memory tuning)**

```ini
shared_buffers = 2GB            # 25% of RAM
effective_cache_size = 6GB      # OS cache estimate (75%)
work_mem = 16MB                 # per sort/hash node — 16MB is plenty at this scale
maintenance_work_mem = 512MB    # autovacuum / index builds
max_connections = 100
max_wal_size = 2GB
checkpoint_completion_target = 0.9
random_page_cost = 1.1          # SSD-backed volume
```

Restart Postgres after the change and confirm with `SHOW shared_buffers;`.

**Redis**

- `maxmemory 768mb` + `maxmemory-policy allkeys-lru` for the cache keyspace; rate-limit keys rely on `noeviction` semantics — keep them in a separate logical DB or ensure the LRU pool never contains them (docs/45 §45.7).
- Enable AOF persistence (`appendonly yes`, `appendfsync everysec`) — the bridge state is rebuildable but restarts are faster and pub/sub counter state survives.

**PM2 / Node**

- `deploy.yml` starts `nyx-api` with `-i max` (cluster = 1 worker per core) and `--max-old-space-size=1024`. Worst case ≈ cores × 1 GB; compare with host RAM that role — in production topologies (`docs/10` §10.1) Postgres and Redis do not share a host with the API. Raise to `1536` only if RSS is really up; don't be preemptive.
- The Rust sidecar's tokio runtime now gets real parallelism — leave `nyx-sidecar` as a single fork instance; it no longer competes with the API cluster for the one core.



## 10.12 Observability without telemetry (added 2026-10-11, docs/45 §45.7 WS-G)

The principle from `docs/10 §10.12 and `NOTICE: **count events, do not
ever identity.** What enforces it is not the code writer's discipline, but rather
`server/src/utils/metrics.ts`:

1. Metrics must be declared first (`defineCounter/Gauge/Histogram`) →
   no time series is born from runtime values (cardinality is not
   limited is the easiest exfil path).
2. The label must be on the declaration; label value must be short (≤24 char) and not
   shape UUID / hex ≥32 / base64url ≥22 / IPv4 / IPv6 / email.
3. Violation **rejected then counted** at `nyx_metrics_rejected_total` →
   Attempts to assign identities to metrics actually trigger alerts
   (`NyxMetricsIdentityLeakAttempt`), not quietly disappeared.

**Endpoint.** `GET /metrics` is served by a separate HTTP listener that binds
loopback only (`METRICS_HOST=127.0.0.1`, `METRICS_PORT=9464`; `0` = off) —
**not** an Express route: the public paths into Express (`/api`, `/uploads`,
`/.well-known` through nginx, and `api.*` which even bypasses nginx) deliberately
never carry metrics endpoints. pm2 cluster opens one port per worker
(`METRICS_PORT + NODE_APP_INSTANCE * 10`, so 9464, 9474, 9484, … — a stride of
10 avoids sidecar :9465, relay :9466 and KT :9468–:9469); the `nyx-api` job in
`ops/prometheus/` uses `file_sd` `/etc/prometheus/file_sd/nyx-api.json`, which
the deploy writes with `scripts/metrics-targets.mjs` after pm2 start. Do not
open this port to the internet, and do not add Prometheus relabels that
inject headers or queries into labels.

**Metrics available today** (this list should be the same as
`server/src/utils/metrics.ts` — alert rule that references undeclared metrics
will be rejected metric contract layer in `scripts/drill-alerts.sh`):

| Metric | Meaning |
|---|---|
| `nyx_relay_ops_total{op,result}` | Operasi relay upstream (`accepted`/`blocked`/`unhandled`/`error`) per opcode |
| `nyx_viewonce_finalize_total{result}` | View-once open handling, per outcome |
| `nyx_payload_deleted_total{reason}` | Message ciphertext removed, per reason |
| `nyx_payload_oldest_ciphertext_seconds` | Age of the oldest message ciphertext still stored |
| `nyx_link_history_ops_total{op,result}` | Linked-device history archive operations |
| `nyx_group_sync_total{result}` | Anonymous group sync results |
| `nyx_ohttp_ops_total{route,result}` | OHTTP operations (config/relay/gateway/token), per route and result |
| `nyx_ohttp_client_tag_total{status}` | OHTTP gateway requests by relay client tag (`tagged`/`untagged`/`untrusted`/`no-token`) |
| `nyx_privacy_pass_total{route,result}` | Privacy Pass issue/sync/send outcomes (§10.22) |
| `nyx_security_blocks_total{op,reason}` | Block session/device security (`device_inactive`, `session_revoked`, `identity_missing`, `hardware_mismatch`) |
| `nyx_sweeper_duration_seconds{result}` | Durasi putaran sweeper |
| `nyx_sweeper_last_run_timestamp_seconds{result}` | When was the last sweeper completed (including failed ones) |
| `nyx_sweeper_deleted_rows_total{kind}` | Rows cleared (`refresh_token`, `session_key`, `account`, `subscription`, `story`) |
| `nyx_backup_ops_total{op,result}` | R2 backup endpoint operations (presign/download/delete) per result — `docs/31` |
| `nyx_kt_writes_total{result}` | KT **v2** log entry write, per result (old name retained; `nyx_kt_v2_writes_total` removed 2026-10-28) |
| `nyx_kt_last_success_timestamp_seconds` | Unix timestamp of last **successful** KT v2 log write (lag = difference) |
| `nyx_kt_queries_total{result}` | Request evidence via `/api/keys/kt/*`; `result="disabled"` = `KT_QUERY_URL` empty (client dropped to TOFU) |
| `nyx_kt_snapshot_upload_total{result}` | Upload KT snapshot archive to R2 (§10.13) |
| `nyx_kt_snapshot_deleted_total{result}` | KT snapshot archive deleted due to retention |
| `nyx_kt_snapshot_remote_latest_timestamp_seconds` | Newest snapshot archive timestamp observed in R2 (0/absent = none) |
| `nyx_registration_guard_observed_total{action,reason}` | Registration guard evaluation results (mode `shadow` = hypothetical decision) |
| `nyx_attestation_registration_total{result,reason}` | Attestation gate results at registration (`accepted`/`rejected`/`missing`/`challenge_invalid`/`malformed`; `reason` = short enum code, `unmapped` = new unmapped code) |
| `nyx_attestation_roots_expired_certs` | Number of certificates in the root attestation bundle that have passed `validTo` (alert `NyxAttestationRootExpired`) |
| `nyx_attestation_roots_next_update_timestamp_seconds` | `nextUpdate` FIDO MDS from bundle root metadata (alert `NyxAttestationRootBundleStale`); series does not exist if metadata is missing |
| `nyx_abuse_guard_enabled{guard}` | 1 = guard on at boot, 0 = off (alert `NyxAbuseGuardDisabled`) |
| `nyx_client_version_rejected_total{result}` | Request rejected version gate (§10.14): `too-old` = readable version but < minimum; `strict-no-header` = mutation without current header `CLIENT_VERSION_REQUIRE_MUTATIONS=1` |
| `nyx_metrics_rejected_total{reason}` | Must **always be 0** in production; >0 = there is code trying to send identity to metric |
| `nyx_wss_capability_total{capability}` | WSS path negotiated capabilities (socket.io), per capability — `none` = client advertises something unknown to gateway (`docs/45` §45.7). Flat series = no clients advertise anything, not "everything is v2" |
| `nyx_wss_ingress_seconds` (histogram) | **WSS** path ingress latency: from socket.io event received until handler completes (validation + rate limit + device + publish). Comparator `nyx_transport_ingress_seconds` — see "Path latency" below. Low no label → remains rendered (value 0) since boot, so `rate(..._count[15m])` = **0**, not "No data" |

**KT log auditor metrics** (`server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go` and
`server/kt-auditor-java-v2/.../NyxV2AuditorMetrics.java`, separate loopback exporter in
`NYX_KT_V2_AUDITOR_METRICS_ADDR`, default `127.0.0.1:9469`) — scrape config job
`nyx-kt-auditor-v2` for Go and `nyx-kt-auditor-java-v2` for Java. Both expose the
same metric names; the privacy rules are the same (declaration first, enum label,
rejection counted):

| Metric | Meaning |
|---|---|
| `nyx_kt_auditor_rounds_total{result}` | Audit loop completed: `ok` / `error` (log service not responding) / `inconsistent` (**security event**) |
| `nyx_kt_auditor_updates_verified_total` | Verified successful log update (log beat) |
| `nyx_kt_auditor_head_sends_total{result}` | Delivery of signed tree heads, per result; `error` = `SetAuditorHead` rejected/dead |
| `nyx_kt_auditor_tree_size` | Tree size according to auditor (verified) |
| `nyx_kt_auditor_head_tree_size` | The size of the tree at the last **ACCEPTED** log tree head (difference = not yet signed) |
| `nyx_kt_auditor_last_round_timestamp_seconds` | Last audit round completed (any results) |
| `nyx_kt_auditor_last_consistent_timestamp_seconds` | The final round where all the evidence is consistent |
| `nyx_kt_auditor_last_head_timestamp_seconds` | Last tree head received log — **none** before first successful send |
| `nyx_kt_auditor_uptime_seconds` | Process lifetime: differentiating "new process (first head still waiting for beat)" from "old process that never signed" |
| `nyx_kt_auditor_metrics_rejected_total{reason}` | Auditor side privacy guard; should **always be 0** |

**LOG KT process metrics** (`server/kt-query/cmd/nyx-kt-query-v2/metrics.go`,
separate loopback exporter in `NYX_KT_V2_METRICS_ADDR`, default `127.0.0.1:9468`)
— job `nyx-kt-query-v2`. This
the process that **writes** history, not the one that audits it: the failure is fail-open
(registration was still successful without an audit trail), so there wasn't a single error in
app pointing here:

| Metric | Meaning |
|---|---|
| `nyx_kt_query_writes_total{result}` | Writing of entries by the log process itself; `ok`, `duplicate` (idempotent, **not** failure), `invalid` (incorrect client request), `error` (tree/database failure) |
| `nyx_kt_query_reads_total{op,result}` | Read operations (`search`, `distinguished`, `monitor`, `config`, `head`, `health`); `not_found` is split from `invalid`/`error` because "it's not in the logs yet" is a valid answer |
| `nyx_kt_query_snapshot_total{result}` | Local snapshot experiment; `ok` = saved archive **and** verified |
| `nyx_kt_query_snapshot_last_timestamp_seconds` | Last verified local archive — **none** before first snapshot (hence rule uses `absent_over_time`) |
| `nyx_kt_query_distinguished_timestamp_seconds` | Stored timestamp anchor `distinguished`; rewritten every successful loop, so idle series = stopped loop (§10.15) |
| `nyx_kt_query_tree_size` | Tree size by log process |
| `nyx_kt_query_uptime_seconds` | Process life (fast restart differentiator) |
| `nyx_kt_query_metrics_rejected_total{reason}` | Log side privacy guard; should **always be 0** |

The metric name `nyx_kt_query_*`/`nyx_kt_auditor_*` is intentionally not given the v2 suffix:
since the v1 log was retired there is only one log, and the old name keeps the dashboard/alerts
and series history remains valid.

**WebTransport sidecar metrics** (`server/transport-sidecar/src/metrics.rs`,
`TRANSPORT_METRICS_ADDR`, default `127.0.0.1:9465`) — job `nyx-sidecar`. "Application
alive" does not mean this path is alive: clients who failed the handshake **drop to WSS
silently** (`web/src/lib/transportMode.ts`), so without metrics this is a sidecar
can be dead for days without a single error anywhere:

| Metric | Meaning |
|---|---|
| `nyx_transport_connections_total{result}` | Incoming handshake: `accepted` / `rejected` / `failed` |
| `nyx_transport_auth_total{method}` | Authenticated session (`ticket` / `bwh`) |
| `nyx_transport_auth_failures_total{reason}` | Failed auth (`ticket_invalid`, `token_too_large`, `bwh_invalid`, `no_identifier`, `revoked`) |
| `nyx_transport_session_kicks_total` | Old session disconnected one-device-active rule |
| `nyx_transport_rejected_frames_total{reason}` | Frames are discarded before forwarding (`chaff` = normal traffic-cover, not anomaly) |
| `nyx_transport_relay_published_total{path}` | **Successful** frames are forwarded to `nyx:upstream` (`bidi` / `uni` / `datagram`) |
| `nyx_transport_downstream_total{result}` | Order `nyx:downstream` (`delivered` / `no_session` / `dropped`) |
| `nyx_transport_bytes_total{direction}` | Payload bytes per direction (`in` / `out`) |
| `nyx_transport_active_sessions` | The WebTransport session is active when scrape |
| `nyx_transport_uptime_seconds` | Process life (restart seen from decreasing value) |
| `nyx_transport_ingress_seconds` (histogram) | **WebTransport** path ingress latency: from full client frame received until forwarded to Redis (`nyx:upstream`). This hop is the only part of the ingress that the sidecar has — see "Path latency" below |

There is no `…metrics_rejected_total` on the sidecar side: all the label values are there
**is of type enum** (not a free string), so values cannot be in the form of an identity
enter by construction — different from the other two exporters that accept strings from
caller. What remains the same: the metric name must be declared first,
so that the wrong name was discovered from the contract layer `scripts/drill-alerts.sh`.

**Important note about `increase()` and restart** (the root of a real false alarm,
2026-10-16): `prom-client` (nyx-api) **just created child label when `.inc()`
first**, so after restarting the `{result="ok"}` series may disappear from the exposition —
and `increase()` over the missing series = 0, so the pattern
`increase(counter) == 0` lights up false. The two Go/Rust exporters above do not
have that property: they both render **all** enum values as 0 from the start
process (`ALL` in `metrics.rs`, value table in `metrics.go`). Because it's a rule
for both you can use `increase(...) > 0` ("there was a **new** failure") without
afraid of restarting, and that is precisely the form used. For that metric indeed
only born from events (nyx-api), the pattern is replaced **gauge lowered
from external reality** (e.g. object list R2, `…_remote_latest_timestamp_seconds`)
— not a counter, see §10.13.

**Installation (ops on VPS).** Prometheus + Grafana + exporter node/postgres/redis
on the same host (`nyx-api` :9464, sidecar :9465, KT v2 log :9468, KT auditor
v2 :9469 — all **loopback**). This text is a **single host** installation; in
tier 5-host targets are split per host and the central Prometheus accepts remote-writes
from the agent (see §10.1.2 + `ops/systemd/nyx-prometheus-agent.service`, then
unit host ops `nyx-prometheus-central` / `nyx-alertmanager` / `nyx-ntfy-relay` /
`nyx-grafana` — step in `ops/systemd/README.md`).

Alertmanager is also committed, but **without
secret**: `ops/alertmanager/alertmanager.yml` only designates the loopback relay,
and the ntfy topic lives in EnvironmentFile 0600 on the VPS (§10.12 subsection
notification).
All listeners **loopback**: nginx does not proxy `/metrics`, `:9090`, or
`:3001` — don't add a route to it.

```bash
# 1. Prometheus — config + rules from repo (not edited on server)
install -d -m 755 /etc/prometheus /var/lib/prometheus /etc/prometheus/file_sd
install -m 644 ops/prometheus/prometheus.yml /etc/prometheus/
install -m 644 ops/prometheus/alerts.yml    /etc/prometheus/
promtool check config /etc/prometheus/prometheus.yml   # MANDATORY: reject damaged config/rules
promtool test rules ops/prometheus/tests.yml           # lighted + non-lit case
prometheus --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/var/lib/prometheus --web.listen-address=127.0.0.1:9090 \
  --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=2GB

# 2. Grafana — port 3001, because 127.0.0.1:3000 is already used by nyx-nginx.
#    Datasource + dashboard PROVISIONED from file (no manual import):
#      conf/custom.ini                     → http_addr=127.0.0.1, http_port=3001, path
#      provisioning/datasources/prometheus.yml → uid `prometheus` (MUST be the same as
#                                                datasource.uid di JSON dashboard)
#      provisioning/dashboards/nyx.yml     → NYX provider folder, reload every 60 s
#      dashboards/nyx-overview.json        → SALINAN ops/grafana/dashboards/
#    Admin password + secret key cookie via GF_SECURITY_ADMIN_PASSWORD /
#    GF_SECURITY_SECRET_KEY (EnvironmentFile 0600), not in the config file.

# 3. Exporter host: node_exporter :9100, postgres_exporter :9187, redis_exporter :9121
#    (job `node`/`postgres`/`redis` already exists in prometheus.yml; without this exporter
#     the target is `up == 0` and the host/Redis alert fires for no apparent reason)
```

Installation verification (which is proven here: scrape is **real**, not just
live process):

```bash
curl -s 127.0.0.1:9090/-/ready                       # "Prometheus Server is Ready."
curl -s 127.0.0.1:9090/api/v1/targets | grep -o '"health":"[a-z]*"' | sort | uniq -c
curl -s 127.0.0.1:9090/api/v1/rules   | grep -o '"name":"nyx[^"]*"' | wc -l   # 56 rules
# Number of nyx-api targets = number of pm2 workers (-i max); 0 if METRICS_PORT=0.
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=count(up{job="nyx-api"})'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-kt-auditor-v2"}'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-kt-query-v2"}'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-sidecar"}'
# All targets must be `up` — dead targets DO NOT set off another alarm (rule
# those that depend on it are "silent" because there is no data), so `up` is checked explicitly.
curl -s 127.0.0.1:9090/api/v1/targets | python3 -c 'import json,sys; [print(t["labels"]["job"], t["health"]) for t in json.load(sys.stdin)["data"]["activeTargets"]]'
curl -s 127.0.0.1:9090/api/v1/alertmanagers   # activeAlertmanagers must NOT be empty
curl -s 127.0.0.1:9093/-/ready                # "Alertmanager is Ready."
# Grafana (basic auth: admin + GF_SECURITY_ADMIN_PASSWORD)
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" 127.0.0.1:3001/api/health
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" \
  127.0.0.1:3001/api/datasources/uid/prometheus/health    # "Successfully queried…"
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" '127.0.0.1:3001/api/search?type=dash-db'
```

**Rootless installation** (dev/self-host, verified 2026-10-16): files and
**same** rules, only the path is under `$HOME` — binary in
`~/nyx-selfhost/{prometheus,grafana}/bin`, config in `…/prometheus/conf`, data in
`…/prometheus/data`, `systemd --user` units. Complete steps + scope notes
is at `~/nyx-selfhost/README.md`; essentially identical to the block above.

**Committed dashboard** uses the same metric as alerts — threshold at panels are kept
identical to `alerts.yml` so that there are no two truths. Panels
`nyx_metrics_rejected_total` (must be 0) and `Redis key ter-evict` are given intentionally
red color at value > 0: both mean privacy guarantees/rate-limits are in place leaking, not
just performance. Since 2026-10-16 the dashboard has a **Key row Transparency (auditor mode
3 + log nyx-kt-query-v2)**: auditor alive, tree head alive finally **and** process life
(second bar — differentiating “new process” from “no ever signed"), auditor identity label
guard, tree position (verified vs received heads), write/read KT logs, audit loop + heads
per results, KT snapshot, and last successful KT write lifetime. Since 2026-10-17 there are
two another line, parallel to the alert rule: **Transport WebTransport (`nyx-sidecar`)** —
live sidecar, active session + handshake per result, auth failed per reason, frames are
discarded in addition to chaff — and **Log KT: own process (`nyx-kt-query-v2`)** — process
alive, writes per result, reads per operation, lifetime local snapshot, anchor lifetime
`distinguished`, plus panel **tree size: views log vs auditor** (a widening gap = auditors
are lagging behind, even though it is the only one the only thing that makes KT logs have
an auditability guarantee).

Two old panels had their titles corrected because they were misleading: "Live metrics exporter"
now displays `up{job=~"nyx-.*"}` (all five processes — api, relay, sidecar, KT log, auditor — not just nyx-api), and
"Write/read KT log" panel using `nyx_kt_writes_total`/`nyx_kt_queries_total`
now titled **"… from the API side (nyx-api)"** — those metrics belong to the server, whereas
the PROCESS write log is on its new line. Two different things: one measures what is
sent by the server, one measures what the logs actually receive.

**Fuzz parser (gate `docs/11` item 4) — not deploy section, run nightly:**
`pnpm --filter nyx-web run fuzz:parsers:hour` and
`cd server/transport-sidecar && NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing`
(see docs/11 §11.1c). Per-PR simply `cargo test` + vitest short campaign.

**Load test relay:** `scripts/load/relay.k6.js` (500 VU, ambang p95 < 200 ms,
error < 1%). Put on the wrapper, `scripts/load/run-relay-load.sh`: it checks
the live API, sets up the account + test conversation + a pool of conversation
tokens (`server/scripts/load-test-user.ts`, idempotent; default 20 so 500 VUs do
not exhaust the 120/min per-token budget), then runs **SMOKE 5 VU first**
(without this step an auth/proof failure looks like a light load — quickly
rejected without touching the DB), then the full load. Since docs/44 H the
harness authenticates only with tokens + HMAC proof: no login, cookie or CSRF. This script **writes** messages — run only to the test server,
not production. Measured 2026-10-14 (500 VU): send p95 74.4 ms, fetch p95 68.8 ms,
`http_req_failed` 0%. WebTransport/WSS binary paths are measured separately via the harness
browser (`docs/11`), because k6 doesn't have WebTransport. Fresh 2026-12-20 local PIR and
OHTTP added-latency numbers, plus the missing separate load-generator blocker for the
1×/5× rerun, are in `docs/41` §41.9.

**Drill alert (gate M1) — run before trusting any rules:**

```bash
scripts/drill-alerts.sh                              # 4 layers, promtool cached
METRICS_URL=http://127.0.0.1:9464/metrics scripts/drill-alerts.sh
SKIP_LIVE=1 scripts/drill-alerts.sh                   # without a live exporter
```

Four layers: config + compile rules → **`promtool test rules`** (case
on **and** not-on per rule) → metric contract (name `nyx_*` which
referenced rules **or dashboard panels** must be **in one of the four
declaration source**: `server/src/utils/metrics.ts`,
`server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go`,
`server/kt-query/cmd/nyx-kt-query-v2/metrics.go`,
`server/transport-sidecar/src/metrics.rs`) → drill coverage (mandatory new rule
have a case). The optional final layer scrapes the real `/metrics` of the four
exporter. The contract for the dashboard is added along with the transport/log line panel
(2026-10-17): panels with misspelled metric names **do not** produce errors
whatever, just “No data” — and “No data” in production is most often read
simply as "it's quiet". **A rule that references a metric
typos will never fire and will not produce any errors** —
that's what the third layer prevents. This is also a per-PR path (CI job `alerts`, and version
scrape-real in job `e2e`).

Groups `nyx-transport` (6 rules) and `nyx-kt-query-v2` (5 rules) are added
10-17-2026, when both processes finally have exporters — both of them, in fact
is a class of **silent** failure: a dead sidecar just brings the client down to
WSS, and dead log processes only remove the audit trail (fail-open).
Both share the same two form rules: `…Down` (missing process/exporter) and
`…Restarting` (`changes(up[1h]) > 2` **or** `resets(uptime[1h]) > 1`, because
a faster restart of a scrape rhythm has never been seen as
`up == 0`).

**Path latency: WebTransport vs WSS (`…IngressSlow` + `…SlowerThanWss` + `…Unused`).**
The **slow** fast path doesn't produce a single error: the client doesn't know
he was using the supposedly faster lane, the sidecar remained `up`, and
`…Down` is silent — until its handshake fails and all clients fall back to WSS. Two
the rule closes that window with two histograms of two different processes:

| Track | Metric | Starting point → ending point |
|---|---|---|
| WebTransport | `nyx_transport_ingress_seconds` (sidecar :9465) | intact client frame received → forwarded to Redis (`nyx:upstream`) |
| WSS | `nyx_wss_ingress_seconds` (nyx-api :9464, or relay :9466 if `WSS_GATEWAY=relay` — §10.10.0) | socket.io event received → handler completed (validation + rate limit + device + publish) |

The scope of the two is **not identical, and that is intentional**: work that is in the WSS line
what is in the span (rate limit, device check) actually occurs in the process
The node AFTER the hop is measured in the sidecar. So the WSS span contains more
jobs, and their comparison rules (`NyxTransportSlowerThanWss`, p95 WT > p95 WSS
for 30 minutes) only turns on when the fast lane has completely lost
the advantage — wrong direction for false alarms. Rule `NyxTransportIngressSlow`
(250 ms) is the final comparison-independent net.

What makes this comparison valid: **the buckets of both histograms must be the same**
(`INGRESS_BUCKETS` in `server/transport-sidecar/src/metrics.rs` ↔
`WSS_INGRESS_SECONDS` in `server/src/utils/metrics.ts`). p95 of two histograms
with different bucket divisions is not comparable, and it does not raise an error
anything — just a false comparison. Both are also **rendered as 0
since the process is alive** (zero observations), so the rate panel displays 0 and guard
`rate(..._count[15m]) > 0` works as intended; its own quantile
value NaN until there is a first sample (`histogram_quantile` above the empty histogram
does not have an answer) — and `NaN > ambang` evaluates to false, so it doesn't exist
alarm from data that does not yet exist.

The **third** drop form is captured `NyxTransportUnused`: WT **session ever existed
then it expires** while WSS continues to serve and the process is still `up`. Not here
there's slowing down and there's no deadening — what's lost is the usage, and
the other four transport rules (handshake, auth, frame, latency) remain silent;
fallback is designed to run silently, so there is not a single complaint
appeared until someone happened to open the dashboard. The guard
`max_over_time(nyx_transport_active_sessions[1h]) > 0`: not yet installed
ever used the fast lane (this host is one of them as long as WT is not yet reachable from
public) don't join in the shouting, because "always zero from the start" is not a decline.

The group `nyx-kt-auditor-v2` (8 rules) separates the classes of failures whose actions
different: process dead (`…Down`), alive but not progressing (`…RoundStalled`), service log
not connected (`…RoundFailing`), inconsistent history (`…ProofInconsistent` —
security incident), head rejected (`…HeadRejected`), and two mutual pairs
close: `…HeadStale` + `…Restarting`. The couple was born from drill 2026-10-16:
branch "never had a tree head" on `…HeadStale` **fires 30 minutes after
every restart** (the first head does wait for the signature beat), so
now that branch is guarded `nyx_kt_auditor_uptime_seconds > 2 hours`; temporary
process that keeps restarting (it's always young, so `…HeadStale` is blind)
captured `…Restarting` via `changes(up[1h])` **or**
`resets(nyx_kt_auditor_uptime_seconds[1h])` — second signal for restart
faster than a scrape beat. Rules that fire every deploy will
ends up being ignored, and that's the same as there are no rules.

If you want to reproduce the symptoms by hand: turn off exporter →
`NyxMetricsExporterDown`; fill disk to <12% → `NyxHostDiskLow`; stop it
sweeper → `NyxSweeperStale`.

**Notification: Alertmanager → relay loopback → ntfy (added 2026-10-17).** Until the block
`alerting:` is in `prometheus.yml`, all the above rules are just visible in UI `/alerts`:
nothing notified, and never alarmed until it's as good as nothing. The block points to
Alertmanager in loopback (`127.0.0.1:9093`); from there the notification goes through
`ops/alertmanager/ntfy-relay.mjs` (127.0.0.1:9095) to the ntfy topic.

Why relay, not direct ntfy receiver: Alertmanager 0.34.1 doesn't have it
receiver `ntfy` (`amtool check-config` → `field ntfy_configs not found`), and
payload `webhook_configs` (JSON v4) is not a form of message that can be read in the application
ntfy. Relay translates that payload → title + message + priority (ntfy scale
1–5 of label `severity`: `critical`→5, `high`→4, `warning`→3, `resolved`→2,
so the "recovered" news is still visible but doesn't flash like an alarm).
That **isn't** sent anywhere: topics and tokens are never logged
(`ntfy-relay.mjs` only records the topic length), and the alert content is only the NYX enum
(job, severity, port, snapshot age) — not user identity.

```bash
# 1. Binary + config (config WITHOUT secrets — safe to commit, copied as is)
install -m 644 ops/alertmanager/alertmanager.yml <conf-dir>/alertmanager.yml
amtool check-config <conf-dir>/alertmanager.yml          # MANDATORY before starting

# 2. NTfy topic in EnvironmentFile 0600 (NOT in config, not in repo)
install -m 600 ops/alertmanager/ntfy-relay.env.example \
                ~/nyx-selfhost/alertmanager/ntfy-relay.env   # then fill in NTFY_TOPIC

# 3. Two systemd units: nyx-alertmanager (:9093) + nyx-ntfy-relay (:9095).
#    The relay port is intentionally 9095, NOT 9094: 9094/tcp is used by Alertmanager as
#    gossip listener HA — using 9094 makes the process fail to start
#    (`listen tcp 0.0.0.0:9094: bind: address already in use`, seen 2026-10-17).
#    The gossip cluster is also turned off (`--cluster.listen-address=`) because this is one
#    instances without HA — gossip just adds ports and warnings.

# 4. Verification (not just “live processes”)
node ops/alertmanager/ntfy-relay.mjs --self-test          # message format, without network
curl -s 127.0.0.1:9093/-/ready                            # "Alertmanager is Ready."
curl -s 127.0.0.1:9090/api/v1/alertmanagers               # activeAlertmanagers terisi
amtool alert add alertname=NyxChannelTest severity=critical \
  --alertmanager.url=http://127.0.0.1:9093 # end-to-end test
```

The final step 4 is the only correct proof: the test alert must actually
right up to the device. The relay journal records `sent: "1 firing: …"`
for every shipment that ntfy receives, so network failure is not possible
disguised as "already sent".

Routing & damping rules used (`ops/alertmanager/alertmanager.yml`):
`critical` sent immediately (`group_wait: 0s`, reset every 1 hour), `high` after
1 minute (repeat every 2 hours), remaining 30 seconds (repeat every 4 hours) — `repeat_interval`
deliberately not longer than that so that the alarm lasts for days (eg.
guard OFF) is not forgotten. Four inhibit rules prevent derivative notifications
misleading: (a) dead process/exporter (`NyxMetricsExporterDown`,
`NyxKtAuditorDown`, `NyxKtQueryDown`, `NyxTransportSidecarDown`) suppress all
the `high`/`warning` alarm is based on its metrics — “silent” values are no longer meaningful
"healthy"; (b) `…Restarting` dampens `…HeadStale` (auditor) and spikes
auth/frame (sidecar), because both are symptoms of the same cause.

**Aware residuals:** default ntfy topic uses public server `ntfy.sh`,
so the title+summary of the alert goes through a third party (no user identity in
in it, and topics can be set to their own instances via `NTFY_URL`). One server
a dead ntfy also means notifications stopped without alarm — that's why
`up{job="prometheus"}` is not used as an alarm (dead Prometheus is not
can alarm himself).

## 10.13 Daily operations: KT log cleanup & snapshot (added 2026-10-14)

These two background jobs run without intervention, but **both fail miserably
silent if not monitored** — that's why the metrics must be on the dashboard.

**Database cleanup.** Cron `jobs/systemSweeper.ts` (00:00) executes the cleanup
(`jobs/cleanup.ts`): refresh expired/revoked token, session key
expired/stale (> 30 days), dead-man's switch (dormant account, sealed line,
attachment R2 via ledger, and backup `.nyxbak`), subscription due → FREE,
story expired (media R2 deleted before its row). Each step is isolated: one
failed step does not hold other steps, and its failure is reported per
step.

**Mailbox cleanup.** The old minute `messageSweeper` and `Message` / `ReceiptBatch` tables are removed (Phase 8G). `MailboxItem` rows expire by `expiresAt` (server `MAILBOX_TTL_MS`, 14 days) and expired `MailboxCredential` and `MailboxGrant` rows (both 24 h TTL) are removed by the daily `jobs/cleanup.ts` mailbox step; schema changes for `MailboxGrant` (tag/epoch removed) and `UserHiddenConversation.mailboxGrantHash` need `prisma db push` on deploy; local encrypted SQLite keeps older history.

- Metric: `nyx_sweeper_last_run_timestamp_seconds{result}` (alert
  `NyxSweeperStale`), `nyx_sweeper_deleted_rows_total{kind}`,
  `nyx_sweeper_duration_seconds`.

**Key Transparency log snapshot.** KT logs only exist in proprietary LevelDB
`nyx-kt-query-v2` (§10.15). Set `NYX_KT_V2_SNAPSHOT_DIR` in that service (eg.
`/var/lib/nyx/kt-v2-snapshots`) to turn on daily archive:

1. Write paused (same mutex as log writer), LevelDB directory
   copied, the copy is **reopened** and the tree head + root is compared with
   living tree. Difference → archive discarded, step reported failed, `latest.json`
   not written. Unverified snapshots are never uploaded.
   The manifest also records **auditor head** which is also saved
   (`auditorName`/`auditorTreeSize`/`auditorTimestamp`). Blank = auditor not yet
   signing head when the archive is created, so that the resulting instance recovers need
   the auditor goes first (`docs/39` §39.5d). The log process writes a warning
   when it happens; the snapshot is still created (stopping it deletes it instead
   recovery path just as the risk rises).
2. Archive `kt-snapshot-<time>Z.tar.gz` + `latest.json`; local archive pruned to
   `NYX_KT_V2_SNAPSHOT_KEEP` (default 7).
3. The NYX server process (`KT_SNAPSHOT_DIR` in `.env`) uploads the latest archive to R2
every 03:30 (`kt-snapshots/<archive name>`, object credentials only there),
   idempotent, and deletes objects older than **30 days**.

- Metric: `nyx_kt_snapshot_upload_total{result}` (alert when `error` increases)
  and `nyx_kt_snapshot_deleted_total`.
- Without `KT_SNAPSHOT_DIR`, job logs one warning and uploads nothing —
  This is a condition that should be seen, not considered normal.
- **Recovery training: automatic again since 2026-10-29.** `bash scripts/kt-v2-restore-drill.sh` (11 steps, CI job `kt-recovery-v2`) wrote
  via production writer, wait for verified snapshot, delete DB,
  restore **only** from archive, verify evidence with
  `transparency.VerifySearch`, then proves the log can grow without breaking
  pre-disaster anchor — plus four negative controls and a rollback scenario.
  The manual procedure (if the drill cannot be run) is in `docs/39` §39.5b:
  stop service (LevelDB single-process), move live DB, extract archive,
  `-check` **then compare treeSize/root** (`-check` exit 0 alone is not proof
  integrity), run service, **run auditor**, then verify client.
  `--bundle <file.tar.gz.age>` (real backup bundle) mode is set up for operators.

## 10.14 Minimum client version (`MIN_CLIENT_VERSION`) — added 2026-10-15, R2

Since 2026-10-10 sender-key distribution envelope **v0/v1 is no longer read** and
non-v2 group metadata becomes `null`. Clients who still hold the old bundle
(cache service worker/PWA) therefore loses group messages — previously **without
any symptoms**. Two sides fix it:

- **Client side:** the drop is now visible (system message + toast, i18n key
  `common:security_legacy_group_key`) and new service worker **force one time
  reload** per tab per session, so old bundles don't persist silently.
- **Server side:** client version gateway. Client sends
  `x-nyx-client-version: <build version>` in every REST request; when
  `MIN_CLIENT_VERSION` is set and the client version is smaller, the request was rejected
  **`426 CLIENT_TOO_OLD`** with the message "update app" (metric
  `nyx_client_version_rejected_total{result="too-old"}`).

Two intentional concessions — don't "fix" without good reason:

1. **Empty = app version.** Without `MIN_CLIENT_VERSION`, the gate uses the app
   version from `package.json`.
2. **No version header = fail-open for reads.** Clients released before 3.0.0
   do not send the header; strict mutation mode rejects those writes unless the
   header is present.

**Strict mode for mutations ([D1] 2026-10-27).** `CLIENT_VERSION_REQUIRE_MUTATIONS`
now defaults ON (`1`); explicit `0` is a test-only kill switch and the production
guard rejects off. Mutations are checked:

- **Mutation** (`POST`/`PUT`/`PATCH`/`DELETE`, plus unknown method) no header
  parsable version → `426 CLIENT_VERSION_REQUIRED`
  (`nyx_client_version_rejected_total{result="strict-no-header"}`).
- **Read** (`GET`/`HEAD`/`OPTIONS`) still passes: old client can still load
  data and see an "update app" message when trying to write, instead
  lose read access altogether. A version that is **self-declared** and too old
  fixed `CLIENT_TOO_OLD` in any method.

Safe order for raising `MIN_CLIENT_VERSION`: announce the release → set
`MIN_CLIENT_VERSION` and monitor `too-old` until flat. Mutation strict mode is
already on by default; set it to `0` only in tests.

`/api/health` is never gated (liveness probe).

**What the user sees.** The web client does not display 426 as the second toast:
code (`CLIENT_TOO_OLD`, `CLIENT_VERSION_REQUIRED`) enter the store
`web/src/store/clientVersionGate.ts` and rendered as full screen
(`web/src/pages/ClientVersionRequiredPage.tsx`) which states the build used
+ minimum from server, with reload button. `too-old` **not** possible
closed (all requests failed); `version-required` can be closed to continue
reading, and the screen does not flash open again on each send attempt.
Operational consequences: `strict-no-header` spike in metrics will be visible
as a screen on the client, not just a passing toast.

**The order of increasing this number when the next breaking release:** announce first →
give a break of at least one release cycle (let the user's PWA update itself) → new
upgrade `MIN_CLIENT_VERSION` to previous release version → monitor
`nyx_client_version_rejected_total` (spike = old clients still present); lower it
returns to blank if the spike is large and the messages have not arrived.

## 10.15 Key Transparency Service v2 (`nyx-kt-query-v2`) — added 2026-10-15, v1 retired 2026-10-28

The KT log is not in Postgres and not in R2: it lives in the **owned LevelDB
one process** — `server/kt-query/` (Go), running as `nyx-kt-query-v2`.
Two reasons for this form (upstream query service cannot serve log values
NYX; LevelDB refused to open two processes) is at `server/kt-query/README.md` —
read it before touching this service.

Since 2026-10-28 there is only **one** log (`docs/38`): writer v1, service v1,
auditor v1, `nyx-kt-check`, and drill v1 removed. `deploy.yml` turns off + delete
v1 units (`nyx-kt-query`, `nyx-kt-auditor`) which are still `enabled` on VPS before
deploying v2; LevelDB v1 was left on disk for carrier archives (`docs/39`).
`KT_SERVER_URL` remaining in `.env` only triggers one boot warning and ignored.

**Build** (from vendor, no network and no upstream checkout):

```bash
server/kt-query/build.sh          # → nyx-kt-query-v2 + nyx-kt-auditor-v2 + nyx-kt-v2-init + nyx-kt-v2-check
server/kt-query/build.sh test     # go vet + go test
```

`nyx-kt-v2-check` is an external verifier (replacement for `nyx-kt-check` v1):
`config`/`head`/`verify-search`/`tree-size`/`audit`, with file **anchor**
client. He used a recovery drill (`scripts/kt-v2-restore-drill.sh`, 11 steps,
CI job `kt-recovery-v2`) and can be used by operators to examine instances
who are recovering — complete procedure in `docs/39` §39.5.

**Run** (all loopback listeners; config YAML contains ML-DSA key + `db.file`):

```bash
nyx-kt-query-v2 \
  -config /etc/nyx/kt-v2/config.yaml \
  -read-addr 127.0.0.1:8089 \
  -write-addr 127.0.0.1:8088 \
  -auditor-addr 127.0.0.1:8087 \
  -snapshot-dir /var/lib/nyx/kt-v2-snapshots
```

Full flag/env list (`-config`/`KT_V2_CONFIG_FILE`, `-read-addr`/`NYX_KT_V2_QUERY_ADDR`,
`-write-addr`/`NYX_KT_V2_WRITE_ADDR`, `-auditor-addr`/`NYX_KT_V2_AUDITOR_ADDR`,
`-snapshot-dir`/`NYX_KT_V2_SNAPSHOT_DIR`, `NYX_KT_V2_SNAPSHOT_INTERVAL`,
`NYX_KT_V2_SNAPSHOT_KEEP`, `-metrics-addr`/`NYX_KT_V2_METRICS_ADDR`, `-check`,
`-expect-size`/`-expect-root` — the last pair is valid only with `-check`:
The extracted head is compared with the archive manifest, because `-check` exit 0
alone does not prove integrity (`docs/39` §39.5d))
is at `server/kt-query/README.md`; NYX server side uses `KT_V2_SERVER_URL`
(write, `:8088`) and `KT_QUERY_URL` (read, `:8089`).

His role today:

- **Sole log writer** — protocol fixed
  `KeyTransparencyTestService.Update`, value is always v2 format (ML-DSA-65).
- **Proof renderer** for `/api/keys/kt/*` (loopback proxy from Express) →
  verify in WASM client (`docs/34`). Config only `abiVersion: 2`.
- **Verified snapshot archiver** that NYX servers upload to R2 (§10.13).
- **Third party auditor service** in separate listener (`:8087`), and auditor in
  fact `nyx-kt-auditor-v2` (unit `ops/systemd/nyx-kt-auditor-v2.service`). Log
  runs **mode 3** once `api.auditors` is filled in: client requires auditor a
  fresh head, and an auditor who stops > 7 days makes the client reject the head
  (so the process is part of key verification of availability, not decoration).
  Installation is at `ops/systemd/README.md`.

**Deploy: automatic, including first bootstrap.** The units are in the repo
(`ops/systemd/nyx-kt-query-v2.service` + template
`nyx-kt-query-v2.env.example` + `ops/systemd/README.md`):

| Section | Who does |
|---|---|
| Build binary from vendor (`nyx-kt-query-v2`, `nyx-kt-auditor-v2`, `nyx-kt-v2-init`) | `deploy.yml` (CI) |
| Copy binary + `ops/systemd/` to VPS, refresh unit, `daemon-reload` | `deploy.yml` |
| Power off + delete v1 unit that is still `enabled` (retired, `docs/38`) | `deploy.yml` |
| Bootstrap v2: `nyx-kt-v2-init` (config + ML-DSA key on VPS), copy example env, `enable` both units, fill `KT_V2_SERVER_URL`, `pm2 restart --update-env` | `deploy.yml` (if `/etc/nyx/kt-v2/config.yaml` doesn't exist yet) |
| Restart + verify (`is-active`, `/healthz`) if unit is `enabled`; failed ⇒ deploy red | `deploy.yml` |
| Restart `nyx-kt-auditor-v2` after live log (if auditor unit is `enabled`) | `deploy.yml` |
| Save the previous binary as `nyx-kt-query-v2.prev` | `deploy.yml` |
| Fill in `KT_V2_SERVER_URL` / `KT_QUERY_URL` / `KT_SNAPSHOT_DIR` in `/root/nyx-app/.env`, then `pm2 restart nyx-api` | **owner ops, once** (deploy fills in `KT_V2_SERVER_URL` itself) |

Rules that must not be broken:

1. **systemd, not pm2, and only one process.** This service holds the flock
   LevelDB; two processes (e.g. one in pm2 + one in systemd) die with
   `resource temporarily unavailable`.
2. Never open `:8088`/`:8089`/`:8087` to the public: only `nyx-api`
   via loopback that can write/read (§10.9 step 2).
3. Config YAML + live log key on `/etc/nyx/kt-v2/` (mode `0600`, §10.7) —
   **not** in repo and **not** in DB. Do not regenerate after production:
   The key is the log's identity, and replacing it renders all old
   client-verified evidence invalid (`nyx-kt-v2-init -force` deletes it — don't).
4. `-check` opens the database ⇒ stop the service first (§10.5 point 8).
5. If `db.file`/`-snapshot-dir` is not in the unit's `ReadWritePaths`
   (`/var/lib/nyx/kt-v2`, `/var/lib/nyx/kt-v2-snapshots`), the service shuts down with
   "read-only file system" — add the path to the unit, don't remove the
   hardening.
6. This service exposes `/metrics` on loopback (`NYX_KT_V2_METRICS_ADDR`,
   default `127.0.0.1:9468`, scrape job `nyx-kt-query-v2`). Non-loopback
   addresses are rejected at start. Add the scrape job **simultaneously** with the
   exporter going live, never before (a fake `up == 0`).
7. Upstream pin bump = `scripts/vendor-signal.sh` + `go mod vendor`
   (`server/kt-query/README.md`); the vendored code is committed too and proven to
   build by CI job `build`.
8. Rollback to log v1 **not** env flip: client rejects ABI 1 and writer v1
   has been removed — it requires a previous redeploy commit (`docs/38` §38.3).

## 10.16 Guard anti-abuse registration (WS-H) — enable & monitor (added 2026-10-16)

Bulk registration (sybil) is held in layers **no PII**: no raw IP
saved, no new CAPTCHAs, no ML on personal data. All
The default layer is **on** (`ABUSE_REGISTRATION_GUARD=on`); production rejects
an explicit off. Use shadow mode to calibrate heuristics before go-live.

**Turning on / calibrating (recommended order).**

1. **Measure first, don't block:** `ABUSE_REGISTRATION_GUARD=shadow`. Guard
   computes **all** layers exactly like `on` mode, but does not hold
   anyone; His hypothetical decision is seen in
   `nyx_registration_guard_observed_total{action="would_block"|"would_attest"|"allowed"}`
+ log `[RegistrationGuard][shadow]` (counter numbers only, no identity).
   What is measured: how many **legitimate** users will be stuck (e.g. NATed office
   big crowd within 10 minutes).
2. **Fill in the ASN table:** `ASN_DB_FILE=/etc/nyx/asn-blocks.csv` (export
   `GeoLite2-ASN-Blocks-IPv4/6.csv`, first two columns `network,asn_number`).
   Without this file the per-ASN layer is skipped (fail-open) and `would_attest`
   can never turn on — so shadow mode without ASN is not a full measurement.
3. **Turn on:** `ABUSE_REGISTRATION_GUARD=on`. Limit: source (HMACized IP)
20/hour, installation 10/hour, ASN **100/hour** (100th account on hold) → `429 REGISTRATION_BURST_LIMIT`; ASN burst ≥25/10 minutes → **attestation required
   device** (`428 ATTESTATION_REQUIRED`), not block.
4. **Attestation (optional, loudest):** `ABUSE_REQUIRE_ATTESTATION=on`
   require device attestation for **all** new accounts. Policy
   format/root/AAGUID via `ABUSE_ATTESTATION_*` (§10.6).

Please note before turning it on: the default passkey on Android/iOS is
   **synchronized credentials** (`fmt: none`, `multiDevice`) — Chrome/Safari sengaja
doesn't attach a device attestation, and the Linux desktop doesn't have one
   authenticator platform at all. A strict policy can therefore only be
   filled with FIDO2 security keys or biometric devices that create it
   device-bound credentials. If the majority of users use a passkey, select it
   **passkey mode** consciously: `ABUSE_ATTESTATION_ALLOW_NONE=on`,
   `ABUSE_ATTESTATION_ALLOW_SYNCED=on`, and `none` are added to
   `ABUSE_ATTESTATION_FORMATS`. Gate then = "has a UV WebAuthn authenticator"
   (not silicone proof), sybil resistance rests on Turnstile+
   `ABUSE_REGISTRATION_GUARD`, and an account via that route is created
   `isVerified=false` so the verified feature remains closed. `ALLOW_SELF`
   and `ALLOW_UNVERIFIED_CHAIN` remains for test only.
5. **Real device root (required for `packed`/`tpm`/`android-key`/`apple`):**
   `x5c` from TPM/Windows Hello, Android Key Attestation, YubiKey, and Apple
   usually stops at **intermediate** — the root doesn't come along. With
   `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=off` (default), chain like that
   rejected unless root is pinned:

   ```bash
   # download + VERIFY JWS FIDO MDS, then take root Android & Apple;
   # filter: CA only, valid only, compromise MDS entries discarded.
   # NextUpdate metadata is also written to <bundle>.meta.json (used warning
   # boot + alert). No restart: bundles are reread based on mtime.
   node scripts/attestation-roots.mjs refresh --out /etc/nyx/attestation-roots.pem
   node scripts/attestation-roots.mjs check --bundle /etc/nyx/attestation-roots.pem
   # then set ABUSE_ATTESTATION_ROOTS_FILE=/etc/nyx/attestation-roots.pem
   # (Fingerprint ABUSE_ATTESTATION_ROOTS is only enough for root on x5c)
   ```

The JWS MDS chain is verified against leaf key `x5c` (RS256/ES256), and
   the chain's fingerprint is pinned in the metadata (TOFU) — chain changes are
   error except `--accept-new-mds-chain`; `--mds-root <pem>` closes that gap
   with operator-pinned GlobalSign anchors. Certificates that are not CA and
   expired ones are **discarded** (unable to verify new signature),
   and all roots belonging to MDS entries have status `REVOKED`/
   `ATTESTATION_KEY_COMPROMISE`/`USER_KEY_*`/`USER_VERIFICATION_BYPASS`
thrown away. Flow details, certificate sources and rotation:
   `ops/attestation/README.md`.

Run `check` (or `refresh`) periodically — e.g. weekly cron — because
   MDS gives `nextUpdate` which must be refreshed before that date. Boot will
   warns if strict attestation is on without root pinned, if
   `ALLOW_UNVERIFIED_CHAIN=on` (accepts anyone's self-signed as
   "hardware"), if bundle metadata is missing, if `nextUpdate` MDS is/
   almost expired (≤30 days), if the bundle contains expired root, or if
   sha256 bundle is different from the one recorded metadata (changed manually).
6. `TURNSTILE_SECRET_KEY` remains mandatory (registration refused without valid token).

**Monitoring.** Gauge
`nyx_abuse_guard_enabled{guard="registration"|"attestation"}` (1 = hold; mode
`shadow` counts **0** because it does not hold) + alert `NyxAbuseGuardDisabled`.
Boot warning (`utils/startupSignals.ts`) calls production environment without
guard/attestation. Guard decision history:
`nyx_registration_guard_observed_total`; block: `nyx_security_blocks_total`
+ `nyx_relay_errors_total{result}`.

**ASN/NAT false-positive field data (pre-launch blocked).** No public traffic
exists yet, so there is no field baseline. Before setting
`ABUSE_REGISTRATION_GUARD=on`, run `shadow` on the production host with
`ASN_DB_FILE` loaded for at least 14 days and record, from the scraper/central
Prometheus:

```promql
# Hypothetical decisions per 24h, by action and reason.
sum by (action, reason) (increase(nyx_registration_guard_observed_total[24h]))

# Daily false-positive proxy: would_block / allowed (ignore days with no traffic).
sum(increase(nyx_registration_guard_observed_total{action="would_block"}[24h]))
/
clamp_min(sum(increase(nyx_registration_guard_observed_total{action="allowed"}[24h])), 1)
```

Interpretation: `reason="ASN"` (`would_block`) and `reason="BURST"` (`would_attest`) with
a high `would_block`/`allowed` ratio means the ASN threshold or NATed-network
carve-out needs adjustment before enforcement; compare against
`action="would_attest"` for the burst-attestation path. Keep HMACized-IP counts
aggregate only (no raw IP). Record the baseline and any threshold change in
`docs/45` Phase 7 before turning the guard on.

**The attestation gate itself** has four alerts, for failure there are none
never seen as a server error — just `403 ATTESTATION_REJECTED: <KODE>`
per try, or a secretly stale root bundle:

| Alerts | Lights up when | Action |
|---|---|---|
| `NyxAttestationRootNotTrusted` | there is rejection `reason="root_not_trusted"` (1 hour) | refresh bundle (`refresh`) or vendor fingerprint pin; do not loosen `ALLOW_UNVERIFIED_CHAIN` |
| `NyxAttestationRejectionRateHigh` | >50% of (accepted+rejected) rejected within 30 minutes **and** ≥3 rejections/hour | reason code in body 403: `format_not_allowed`/`synced_authenticator`/`user_verification` = policy vs device; `root_not_trusted`/`certificate_expired` = bundle |
| `NyxAttestationRootExpired` | `nyx_attestation_roots_expired_certs > 0` for 1 hour | `refresh` then restart `nyx-api` (gauge filled at boot) |
| `NyxAttestationRootBundleStale` | `nextUpdate` MDS in metadata is past | `refresh` before new devices started being rejected `root_not_trusted` |

`nyx_attestation_registration_total{result,reason}` is the ultimate source for
diagnosis: `reason` short enum code only (`root_not_trusted`,
`certificate_expired`, `synced_authenticator`, …), so these numbers are safe to monitor
without containing anyone's identity. Uncharted reason entered `unmapped`.

**Keeps the bucket fresh.** `refresh` writes metadata containing `nextUpdate`
MDS; `check` warns if the date is past or the bundle contains root
expired. Schedule weekly (example):

```bash
0 4 * * 1 cd /opt/nyx && node scripts/attestation-roots.mjs refresh \
  --out /etc/nyx/attestation-roots.pem >> /var/log/nyx-roots-refresh.log 2>&1
```

Bundle is used without restart (cache `path + mtime`), but **gauge** and
boot warnings are only updated during process start — restart `nyx-api` after
refresh if you want the alert to be fresh.

**Rollback.** Restore env to `off` then restart `nyx-api` — no state
that needs to be cleaned. Counter guard has TTL (1 hour / 10 minutes) and key
is the **HMAC pepper** of the IP/ASN/installation, not the raw value.

**Which should not be regressed.** All Redis keys that mention the client must be
still peppered: `regburst:src|inst|asn|asnfast`, `pow:user|inst|fp|ip`
(`powRateKey`), and key limiter `express-rate-limit` (`clientIpTag`). Snapshots
Redis therefore cannot be used to enumerate user addresses —
changing one of them back to raw IP = invalidates WS-H audit criteria
(`docs/10`).

**Remaining aware:** field false-positive measurements (step 1) need
real production traffic. Browser attestation has been tested E2E (2026-10-17) with
Chromium virtual platform authenticator on strict policy + test certificate
pinned: `428` → WebAuthn ceremony → `201` with `isVerified` + row
`Authenticator`. What **hasn't** been proven: private keys in silicon
real (TPM/SE/Titan) and real vendor chains — both need physical devices
+ root bundle from `ops/attestation/README.md`, not a new code.

## 10.17 At-rest key rotation (`ENC2` + key ring) — added 2026-10-25, docs/37 P6

Sealed columns (`UserHiddenConversation.userId`, `Story.authorTag`,
`BlockedUser.*Tag`, `Message.senderId|sessionId|repliedToId`, `Device.nameSealed`,
`PushSubscription.endpointSealed`, device id in `content` SYSTEM) is sealed with
`ENC2:<keyId>:<base64url(nonce‖ct)>` and AAD `NYX_AT_REST_ENV_V2:<keyId>`.
There is only one format: the bare base64url line (id key `0`) is NOT read anymore
(`docs/10` §10.17).

**Format.** AAD binds the ciphertext to the key id, so moves the id on
envelope makes decryption fail. Key id that is not in the ring → `openAtRest`
returns `null` (visible read failure), not plaintext/guess. No key
ring, key `p1` is derived from `NYX_AT_REST_PEPPER`.

**Configuration.**

```bash
# /root/nyx-app/.env (do not commit; DO NOT save in DB)
NYX_AT_REST_KEYRING='{"active":"k2026-11","keys":{"k2026-11":"<32+ char>","k2026-10":"<old>"}}'
# or custody file (systemd-creds, permissions 0400/0600):
# NYX_AT_REST_KEYRING_FILE=/run/credentials/nyx-api.service/at-rest-keyring.json
```

Id `p1` is reserved. Key ring that **exists but is invalid** (corrupt JSON, id
active is missing, material <16 char) makes the request fail — not silently
back to the pepper key. The safe status is logged at boot (`[startup] at-rest seal: activeKeyId=… keyCount=… custody=…`).

**Rotation (pre-launch limit).** No more job re-seal. Added new slots
just change the new writing key; Old rows can still be opened during the slot
The old row is still there, but the lookup uses an active key so the old row is NOT
found. Therefore do not rotate the key ring as long as the database contains rows
sealed; For new installations, set the key ring before data is available.

**Rollback.** Return `active` to the old slot before there was writing with the slot
new. Do not clear the key ring after the line `ENC2`: value has been written
with a new slot that can only be opened if the slot is still in `keys`; without slots
the `openAtRest` returns `null` (visible read failure).

**What doesn't change.** Blind index (`HMAC(pepper, value)`), installation tag,
receipt tags, and OPRF seeds still use pepper: one-way HMAC + no plaintext
stored on the server, so it cannot be reindexed from the server side (docs/28 §R4).
Scheduling a “pepper rotation” in the hope that the column will change is a mistake.

**Borderline honest.** This is not KMS/HSM: the key is in the memory of `nyx-api` and the host root
can read it. Custody `file` simply moves materials from the environment to files
limited permissions (`utils/keyCustody.ts`); there is no Vault/TPM on this machine yet.

## 10.18 Split process OHTTP relay (`nyx-ohttp-relay`) — added 2026-10-25, docs/37 P7

Previously `/api/ohttp/relay` and `/api/ohttp/gateway` were in the `nyx-api` process
the same. It makes the claim "relay sees IP, gateway sees content" only
architecture on paper: one process (and one log) can correlate
both. Now the relay can be run as its own process.

**Components.**

| Section | File | Notes |
|---|---|---|
| App relay | `server/src/ohttp/relayApp.ts` | `POST /relay` + `GET /healthz`; forward **byte** envelope, discarding entire client header |
| User units (selfhost) | `ops/systemd/user/nyx-ohttp-relay.service` | `systemctl --user`, no root |
| Entrypoint | `server/src/ohttp/relay.ts` | read env, validate loopback, listen; without DB/Redis/JWT |
| Script | `pnpm --filter nyx-server run relay` | local dev |
| Unit | `ops/systemd/nyx-ohttp-relay.service` + `.env.example` | VPS/pm2 (`/etc/systemd/system`) |

**Turning it on.**

```bash
# 1. relay (loopback). Only loopback hosts are accepted for the target gateway.
install -d -m 0750 /etc/nyx/ohttp
install -m 0600 ops/systemd/nyx-ohttp-relay.env.example /etc/nyx/ohttp/nyx-ohttp-relay.env
#    fill in OHTTP_GATEWAY_TARGET=http://127.0.0.1:4000/api/ohttp/gateway
install -m 0644 ops/systemd/nyx-ohttp-relay.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nyx-ohttp-relay
curl -fsS http://127.0.0.1:4100/healthz

# 2. The API stops mounting /relay itself
#    /root/nyx-app/.env: OHTTP_RELAY_EXTERNAL=1  → restart nyx-api

# 3. nginx forwards the public path to the relay (not to the API)
#    location = /api/ohttp/relay { proxy_pass http://127.0.0.1:4100/relay; … }

# 4. client: default uses `/api/ohttp/relay` in origin itself (nginx → :4100),
#    so no need for any env. Set VITE_OHTTP_RELAY_URL only if relay
#    is on another origin/host.
```

**Dual-suite X-Wing (`docs/45` §45.2.4).** Collection P-256 remains in
`GET /api/ohttp/config` for old clients. New client sends
`Accept: application/ohttp-keys+xwing` and accepts hybrid collection (key id
3/4) on the same URL; response using `Vary: Accept` and `Cache-Control: no-store`. Fill the slots with:

```bash
pnpm --filter nyx-server run ohttp-key:generate -- --suite=xwing
# copy OHTTP_XWING_PRIVATE_KEY / OHTTP_XWING_PUBLIC_KEY to /root/nyx-app/.env
pm2 restart nyx-api --update-env
```

Do not fill half the slots (boot fails). Removed hybrid slot after client
his min makes new clients fail `OHTTP_HYBRID_REMOVED` (anti-downgrade);
rollback requires resetting client pins, so rotation is safer than revocation.

**Restrictions enforced at boot.** Non-loopback gateway targets are rejected
(the relay will be an open proxy) unless the host is called explicitly in
`OHTTP_GATEWAY_TRUSTED_HOSTS` (Docker: `server`); `OHTTP_TOKEN_MODE=off` is rejected
(the relay has no session/DB to mint the token); a non-loopback bind is rejected
except with `OHTTP_RELAY_ALLOW_PUBLIC_BIND=1` (the compose profile uses it — the
bind widens to the container network, exposing nginx). An empty body = 400; upstream
dead/timeout = 502 without internal details.

**Internal relay token → gateway (`OHTTP_INTERNAL_TOKEN`, audit F-06).** When
`OHTTP_TOKEN_MODE=off`, the relay marks its call with a header
`x-nyx-ohttp-internal` and the gateway compares it timing-safe. The value used to be
`randomBytes(32)` **per process**, while `nyx-api` runs `-i max` — a relay
on worker A and the gateway on worker B were rejected (random 403). Now: (1)
`OHTTP_INTERNAL_TOKEN` if set (required ≥32 characters; use this if relay
is its own process/systemd with a different `JWT_SECRET`), or (2) HMAC-SHA256
from `JWT_SECRET` with a fixed label — deterministic and the same across all workers.
Without both **boot fails** (not a random token). This header is not a secret
client: it only differentiates "relay called" from "direct called", and
the client never holds `JWT_SECRET`.

**[audit N9-01] Relay client tag.** The client address is only visible to the relay, so
the relay calculates `HMAC(OHTTP_INTERNAL_TOKEN, address)` and sends it as
`x-nyx-ohttp-client-tag` with `x-nyx-ohttp-internal`. Gateway **discard**
claim the two headers from inside the envelope then install the values from the relay, and the API
(`utils/clientIp.ts`) uses that tag after peppering it again — which goes into Redis
remains opaque (not IP, not account ID). No tag, OHTTP line **no account**
(exhibit KT, N7-01) shares one bucket `127.0.0.1` at 240/minute; two clients
It's natural to have enough to spend. Operational consequences:
`OHTTP_INTERNAL_TOKEN` must be set (≥32 characters, exact match) in **both**
process though `OHTTP_TOKEN_MODE=on`. If empty, the relay writes a current warning
start and limiter return to old behavior — not looser lines,
because tags without valid tokens are never trusted.

The tag status is exposed as `nyx_ohttp_client_tag_total{status}` (calculated per
request gateway): `tagged`, `untagged`, `untrusted`, and `no-token`. The label
enum only — no addresses, tag values, or account ids.

**[audit N10-02/N10-03] Two other limiters and a trust proxy.** `ohttpLimiter`
gateway and limiter relay used to use `req.ip` (loopback/nginx address) so
140 different clients hit 429 on request #121; both of them now use identities
clients like the tag above. `CF-Connecting-IP` is only trusted if the hop is direct
is in `OHTTP_TRUSTED_PROXIES` (CSV of IPv4/IPv6 addresses or CIDR; empty = only
loopback). **Deployment with nginx in a container network requires setting it**
(e.g. `172.16.0.0/12`), otherwise all return clients share an address tag
nginx. Selfhost deployment (nginx + relay both on host, `127.0.0.1:4100`)
**cannot** fill it in — the loopback default is true; `verify-boot.sh`
section 9 checks that value and the line `CF-Connecting-IP $remote_addr` in site
config (`deploy/selfhost/README.md`). nginx overwrites that header with `$remote_addr` (result of `real_ip` from
Cloudflare range) in the relay block and `/api`, so the passed value is not
client submission header. Since audit N11-04 the relay prints suggestions only when the target is
gateway is not loopback; for selfhost the log line actually confirms that
An empty value is true, so it doesn't lead the operator to a valid value
rejected `verify-boot.sh`. Unparsable entry `OHTTP_TRUSTED_PROXIES`
(Incorrect IPv6 CIDR prefix, hostname) reported per entry at start and entry
it is not trusted (audit N11-05). Form `10.0.0.0/` (slash without
number) and `10.0.0.0/8/8` is now also rejected: previously `Number('')` created the one
The first goes as `/0`, i.e. "trust all hops", so it is mis-set
instead it opens `CF-Connecting-IP` (audit N12-01). The prefix `/0` is only valid if
written explicitly (`0.0.0.0/0`), and the malformed entry never matches anything.

```promql
# Operation without OHTTP_INTERNAL_TOKEN (condition to act on)
sum(rate(nyx_ohttp_client_tag_total{status="no-token"}[15m])) by (job)
# Relay is on but not signing/token differs between processes
sum(rate(nyx_ohttp_client_tag_total{status=~"untagged|untrusted"}[15m])) by (status)
```

`no-token` appears when the API process does not have a token (set also in relay);
`untagged` when the API has a token but the relay does not send a tag; `untrusted`
when the header tag is present but the token doesn't match (misconfigured or tag
composed via direct gateway).

Alert `NyxOhttpClientTagMissing` (warning, `for: 10m`) lights up if more than
half of the gateway requests have status `no-token|untagged|untrusted` for 10
minutes — ratio, not one request, so that probes/calls go directly to the gateway
does not sound the alarm. The rules have one **firing** case and two cases
**not lit** (tag worn; only small portion untagged) on
`ops/prometheus/tests.yml`, guarded by `scripts/drill-alerts.sh`. Dashboard
`nyx-overview` contains line **OHTTP (relay & gateway)**: tagless ratio panel
(same threshold as alert: yellow 10%, red 50%) and rate per status, so
the cause (`no-token` vs `untagged` vs `untrusted`) is visible before the alarm
fires after 10 minutes.

**Selfhost (`~/nyx-selfhost`, systemd user).** `scripts/sync-selfhost.sh`
installed `ops/nginx/nyx.conf` (after path transformation) and
`ops/systemd/user/nyx-ohttp-relay.service`; symlink unit to
`~/.config/systemd/user/`, `systemctl --user daemon-reload`, then
`systemctl --user enable --now nyx-ohttp-relay`. Separate env file:
`~/nyx-selfhost/ohttp/relay.env` (do not inherit `server/.env`). Reload nginx:
`systemctl --user reload nyx-nginx`. Don't enable it until `OHTTP_ENABLED`
is set.

**Docker (`docker-compose.yml`).** Service `ohttp-relay` already exists: build from `./server`,
`command: pnpm run relay`, `OHTTP_GATEWAY_TARGET=http://server:4000/api/ohttp/gateway`,
`OHTTP_GATEWAY_TRUSTED_HOSTS=server`, `OHTTP_RELAY_HOST=0.0.0.0`+
`OHTTP_RELAY_ALLOW_PUBLIC_BIND=1`. nginx forwards `location = /api/ohttp/relay` to
`http://ohttp-relay:4100/relay`. Don't forget `OHTTP_RELAY_EXTERNAL=1` on service `server`.

**Rollback.** Remove `OHTTP_RELAY_EXTERNAL` (API installs `/relay` again), stop
units, return `VITE_OHTTP_RELAY_URL`. There are no states.

**Honest limits.** When the relay and API run on one host, the host operator still
can correlate via network/time; the only thing missing is the correlation in
application log/state. In tier 5-host the relay moves to `edge` and the API remains on
`core`: set `OHTTP_GATEWAY_TARGET` + `OHTTP_GATEWAY_TRUSTED_HOSTS=10.44.0.1`
(§10.1.1) — validation is in place, no code changes required. Physical separation
also adds a connection time pattern as a signal for the operator `edge`, so
do not put relays on hosts that store API access logs.

**Local round-trip proof (2026-11-29).** `pnpm --filter nyx-web run test:e2e:ohttp`
powering API + real OHTTP gateway/relay with P-256 and X-Wing keys
fresh, then spec proves: `/api/ohttp/config` available, search request
actually sent as an envelope (`content-type: message/ohttp-req`) via
relay, there is no direct request to the API for search, the client uses a pin
hybrid X-Wing after first use, and did not fall to the P-256. Run results:
`1 passed (1.8m)`. This is local proof in the test DB, not production — fixed VPS activation
need real relay/gateway key and `OHTTP_RELAY_EXTERNAL=1`.

## 10.19 PIR two servers (`nyx-pir@a`/`nyx-pir@b`) — rewritten 2026-11-09

> **Contract: `xor-pir-v1`, two servers + sharding (docs/42).** The `/params` endpoint
> and the single-server PIR snapshot payload **no longer exist**. One instance is not
> enough: the client refuses to run without two servers, and XORs over two shares only
> hides the index if the share is sent via two different relays.

Search uses **PIR XOR two servers**: client constructs random `q1` and
`q2 = q1 ⊕ e_i`, sending each to a different server via OHTTP relay
different, then XOR both answers. None of the servers are looking
searched index. Shard limits cost per query: `shard = sha256(index) mod shardCount`.

**Components.**

| Section | File | Notes |
|---|---|---|
| Sidecar | `server/pir-sidecar` (`pir-service`) | Rust; in-memory shards, one process per role |
| Unit user (selfhost) | `ops/systemd/user/nyx-pir@.service` | template `%i` = role; `nyx-pir@a` (:9470), `nyx-pir@b` (:9471) |
| Proxy API | `server/src/routes/pir.ts` | auth + rate limit, manifest verification, opaque bytes |
| Builders | `server/src/pir/rebuild.ts` + `shards.ts` | signed artifact per shard, `dbRoot` must be A/B |
| Manual snapshots | `pnpm --filter nyx-server run pir:snapshot` | write `shard-<n>.bin` + `shard-<n>.json`, then send |
| Daily refresh | `server/src/jobs/pirSnapshot.ts` | cron `15 4 * * *`, safety net |
| Refresh changes | `server/src/jobs/pirSnapshot.ts` + `server/src/pir/dirty.ts` | cron `*/3 * * * *`, only when generation up |
| Client | `web/src/lib/pirManifest.ts`, `pirClient.ts` | Mandatory OHTTP; no fallback |

**Endpoint sidecar** (loopback, never via nginx directly):

| Endpoints | Contents |
|---|---|
| `GET /manifest` | `{suite, shardCount, epoch}` summary of loaded shards |
| `GET /manifest?shard=N` | signed manifest (ML-DSA-65, domain `nyx-pir-manifest-v1`) |
| `POST /query?shard=N` | body = one binary share; answer = share binary |
| `POST /admin/rebuild` | `{manifest, signature, slots}` + header `x-nyx-pir-internal` |
| `GET /health` | role + number of loaded shards |

The proxy forwards to `/api/pir/<id>/manifest` and `/api/pir/<id>/query?shard=N`;
router `/api/pir` **not installed** only with explicit `PIR_ENABLED=0` in tests (404). Manifest
verified proxy with pinned key before forwarding (defense
layered); the client still verifies it himself.

**Envs must match.**

- `server/.env`: `PIR_ENABLED=1`, `PIR_SERVERS` (JSON `[{id,url,relay}, …]`, ≥2
when on — less than 2 = boot failure), `PIR_MANIFEST_KEYS`
  (`{a,b}` = public ML-DSA-65 base64url), `PIR_SIGNING_KEYS`
  (`{a,b}` = key file path, 0600), `PIR_SHARD_DIR` (local artifact per
  server), `PIR_ADMIN_TOKEN` (**same** as both sidecars),
  `PIR_RECORD_BYTES` (default 2048), `PIR_DIRTY_REFRESH_CRON` (default
`*/3 * * * *`), `PIR_OPRF_ENABLED=1` (without this register/
  login does not populate `oprfIndex` and snapshot is empty).
- Env sidecar `pir-a.env` / `pir-b.env`: `PIR_BIND` (loopback `:9470`/`:9471`),
`PIR_ADMIN_TOKEN`, `PIR_SHARD_DIR` (directory containing that server shard).
  `PIR_ROLE` is filled with units from the instance name (`PIR_ROLE=%i`), not from the env.
- `web/.env`: `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`,
  `VITE_OHTTP_ENABLED=1`, `VITE_PIR_MANIFEST_KEYS`, `VITE_PIR_RELAYS`
(two relays; one relay is rejected during strict build-mode).

**Production profile (Phase 6 / G7, 2026-12-20; default-on 2026-12-25).** The
production profile requires the privacy defaults on; repo/self-host defaults are
ON too and boot fails when OHTTP/PIR/KT/VAPID config is missing.

- Server `/root/nyx-app/.env` (copied to `server/.env` by deploy): keep
  `OHTTP_ENABLED=1`, `OHTTP_TOKEN_MODE=on`, `OHTTP_PRIVATE_KEY`/`OHTTP_PUBLIC_KEY`
  (plus X-Wing if used), `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1`, `PIR_SERVERS`
  (≥2), `PIR_MANIFEST_KEYS`, `PIR_SIGNING_KEYS`, `PIR_SHARD_DIR`,
  `PIR_ADMIN_TOKEN`; set `OHTTP_RELAY_EXTERNAL=1` when the relay is the separate
  `nyx-ohttp-relay` unit. `deploy.yml` calls `validateProductionPrivacyProfile()`
  (the same `loadOhttpConfig()`/`loadPirConfig()` loaders used at API boot) **before**
  `pm2 delete`. It rejects flags off, malformed JSON, bad OHTTP keys, fewer than
  two PIR servers, and invalid PIR manifest/signing keys; the deploy stops and
  the old process keeps running.
- Web build: `deploy.yml` injects `VITE_OHTTP_ENABLED=1`,
  `VITE_OHTTP_TOKEN_MODE=on`, `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`
  and injects `VITE_PIR_MANIFEST_KEYS` / `VITE_PIR_RELAYS` from GitHub secrets.
  The secrets step rejects missing/empty values, a key object that does not have
  exactly two servers with distinct 1952-byte ML-DSA-65 base64url keys, or relays
  that are not two different URLs.
- Gate before flipping (operator, against production):
  1. `pnpm --filter nyx-server run oprf:readiness -- --require-ready` must exit 0
     with `missing=0` (every account has a usable `oprfIndex`; a missing account
     can only be filled by logging in again). On the local sim DB on 2026-12-20
     the same command exits 1 with `total=2 usable=1 missing=1`, so the gate does
     reject an unready database.
  2. `pnpm --filter nyx-web run test:e2e:pir` and
     `pnpm --filter nyx-web run test:e2e:ohttp` must pass. Local round-trip
     evidence from 2026-11-29 is recorded below (PIR `1 passed (2.2m)`, OHTTP
     `1 passed (1.8m)`); these E2E suites reset their test database, so they were
     not re-run against the live sim stack in this change.
  3. Round-trip evidence per flag: after a real login and search, open
     **Settings → Privacy self-check** (`/settings/privacy`). `ohttp` and
     `search` (PIR + OPRF) must show `active` with a fresh round-trip age
     (< 7 days), not only `configured`; `e2ee` and `ratchet` show `active`, and
     `kt` shows `active` once monitored keys exist. Verify metrics:
     `nyx_ohttp_client_tag_total{status="tagged"}` and
     `nyx_pir_query_total{result="ok"}` increase while no direct
     `/api/users/search` request appears in the network log.
  4. Fresh scale measurement on the mesh (PIR shard size, query latency, OHTTP
     added latency) before enabling on production traffic.
- What is checked in this repo: the production profile flags in `deploy.yml`,
  the web build injection and secret guard, the VPS env guard, and the local
  sim stack configuration (server + web containers report the profile flags on).
  Production VPS readiness, production E2E, production round-trip evidence and
  the fresh mesh scale measurement remain operator pre-deploy steps; they are
  not run by tests and must be recorded after the production deploy.

**Shard freshness.** Shards are build artifacts, not DB views: user ones
registering after the last build is not visible until the next rebuild — and
The client has no fallback on miss (`[]`). Every form of writing
enter snapshot raise generation in Redis (`pir:snapshot:gen` via
`markPirSnapshotDirty`): registration, login that changes `oprfIndex`/key
device, `PUT /api/users/me`, verify (PoW & WebAuthn device-bound),
`complete-onboarding`, `POST /api/keys/prekey-bundle`, QR device link, and
`DELETE /api/users/me`. The interval job reads that generation and rebuilds it
only if `pir:snapshot:built` is still behind — one rebuild per window 3
minutes. The marker **never** fails requests if Redis is down; cron 04:15
keep closing the gap.

**Turning it on (selfhost).**

```bash
cd server/pir-sidecar && cargo build --release --locked
pnpm --filter nyx-server run pir:snapshot          # needs >=1 user with an oprfIndex
install -d -m 0750 ~/nyx-selfhost/pir
install -m 0600 <env-a> ~/nyx-selfhost/pir/pir-a.env
install -m 0600 <env-b> ~/nyx-selfhost/pir/pir-b.env
systemctl --user daemon-reload
systemctl --user enable --now nyx-pir@a nyx-pir@b
curl -fsS http://127.0.0.1:9470/health
curl -fsS http://127.0.0.1:9471/health
```

Shards are loaded **on boot**; replacement only via `/admin/rebuild` (hot-swap
per shard, the old shard continues to serve until the new shard arrives). Because it's a user
new no need to restart sidecar: cron `*/3` sends changed shard.

**Metrics and alerts.** All PIR metrics come from exporter **`nyx-api`**
(`127.0.0.1:9464`, `server/src/utils/metrics.ts`) — proxy and job rebuild are in
that process, so there are no new exporters and the server id (`a`/`b`) is never
so labels.

| Metric | Meaning |
|---|---|
| `nyx_pir_query_total{result}` | `ok|invalid|shard_unknown|unavailable` |
| `nyx_pir_query_seconds` | proxy latency histogram one query share |
| `nyx_pir_rebuild_total{result}` | `ok|error|mismatch` (`mismatch` = dbRoot A≠B) |
| `nyx_pir_rebuild_seconds` | histogram of rebuild + delivery duration |
| `nyx_pir_last_rebuild_timestamp_seconds` | shard age (0 = never) |
| `nyx_pir_entries`, `nyx_pir_shards` | contents of last rebuild |
| `nyx_pir_manifest_mismatch_total` | manifest rejected proxy (signature/form/shard) |

Alert (`ops/prometheus/alerts.yml`, group `nyx-pir`, each has a case
on/off on `tests.yml`): `NyxPirTampered` (every increment),
`NyxPirDesync` (`result="mismatch"`), `NyxPirSidecarDown` (query unavailable
10 minutes), `NyxPirRebuildStale` (age > 30 minutes, guard `> 0`).

**CSRF on PIR query.** `POST /api/pir/:server/query` via OHTTP does not carry
cookies (relay dumps client headers); The identity of the OHTTP token is scoped at
in an envelope. Therefore the global CSRF layer passes this path **only** if
request does not carry session cookies at all (`app.ts`); cookie-based requests
CSRF is still mandatory. Don't relax that rule to another path without good reason
same.

**Failures are visible, not silent.** Client fail-closed with verdict
explicit: `PIR_DESYNC` (summary/manifest A-B disagree), `PIR_TAMPERED`
(answer length ≠ manifest), `PIR_MANIFEST_INVALID` (signature), `PIR_ROLLBACK`
(backward epoch), `PIR_UNAVAILABLE` (one server down). There's not a single one
falls to `/api/users/search`.

**Local round-trip evidence (2026-11-29), gate sequence executed as is.** (1)
`oprf:readiness --require-ready` on empty DB **failed** (exit 1: "snapshot PIR rejects
empty index") — gate cannot be bypassed with an empty DB. (2) `pnpm --filter nyx-web run test:e2e:pir` powers two Rust sidecars (`pir-service` role a/b), register two accounts via
UI with `PIR_OPRF_ENABLED=1`, build shard from DB via `pir-snapshot.ts`, then search for an
account via XOR-PIR; The spec also ensures there are no requests to `/api/users/search`.
Result: `1 passed (2.2m)`. (3) After that `oprf:readiness --require-ready` pass: `total=2 usable=2 missing=0`. Harness note: if the stack uses `NYX_E2E_DATABASE_URL`, the spec
continues that value as `DATABASE_URL` to subprocess snapshot — previously subprocess reads
`server/.env` (DB dev) and fails "snapshot is empty" even though the test account has
oprfIndex.

**Test UI in local dev (2026-11-29).** After permanent sidecar (`nyx-pir@a/b` +
`nyx-ohttp-relay`) and persistent key in `~/nyx-selfhost/pir/keys`, search
from the real UI (register new account → search field → results show) it works:
`nyx_pir_query_total{result="ok"} 12` no error, `nyx_ohttp_client_tag_total {status="tagged"} 36`, **without** a single direct request to
`/api/users/search` and `/api/pir/*` (manifest and query all inside
envelope `message/ohttp-req`). Two pitfalls encountered while setting this up:
(1) **each role must use its own manifest key** — client verifies
each manifest with a key pinned per server and does not compare
`keyId`; one key for two roles makes one key sign both
(see `server/scripts/pir-e2e-keys.ts`); (2) scheduled rebuild while the query is running is possible
create different A/B epochs momentarily — run `pir:snapshot` before testing, or
repeat search (client fail-closed, not false results).

**Rollback.** For an incident, set `PIR_ENABLED=0` and `PIR_OPRF_ENABLED=0`
in `server/.env` (explicit 0 is a test-only kill switch; the production guard
rejects it) and restart the API. Sidecar is allowed left to die. The normal
`deploy.yml` guard intentionally rejects a deploy with the production profile
off; a permanent rollback must also update the profile in `docs/45`/`deploy.yml`,
not just the VPS env.

## 10.20 Cross-subdomain session cookies — realtime incident 10-2026-25

**Symptom.** After logging in, the `/chat` dashboard displays a yellow banner
`ESTABLISHING_UPLINK` continuously; console logs `WebTransport connection rejected` twice, then `wss://api.nyx.example/socket.io` **101 Switching
Protocols** without a single follow-up error. There is no `GET /api/users/me/devices`
nor `GET /api/conversations` after that — realtime never went up.

**Cause (two layers).**

1. **Host-only session cookie.** `web/src/lib/api.ts` uses relative base (`/api`),
   so `at`/`rt` is published by `app.nyx.example`. `setAuthCookies` no
   once set `Domain`, so the browser **doesn't** send it to
   `api.nyx.example` — host used by socket.io (`resolveApiOrigin()`).
   The gateway then replies `44{"message":"unauthorized"}` and closes the transport.
   socket.io **doesn't** retry for middleware errors, so that's the symptom
   silently hangs, not fail-restart (verified: `connect_error`
   `unauthorized` without one `reconnect_attempt`).
2. **`NODE_ENV` never `production` on VPS.** `deploy.yml` running
   `pm2 start server/dist/index.js --name nyx-api -i max` **without** NODE_ENV,
   while `pm2` didn't guess it. As a result `env.nodeEnv = 'development'`:
   cookie `at` loses `Secure`/`SameSite=None`, and `cookieOptions.domain`
   (was `isProd ? '.nyx.example' : undefined`) is never active — proven
   from `Set-Cookie` CSRF production that does not carry `Domain`.
   **Fixed 2026-10-26** (audit F-02): `deploy.yml` now runs
   `NODE_ENV=production pm2 start …`, so `Secure`/`SameSite`, CSP/HSTS
   production, deprecation of `JWT_SECRET` dev, and the death of morgan's access-log (which
   print URL+query) is actually active. Before `pm2 delete`, deploy
verify `JWT_SECRET` (≥32 characters, not `dev-secret`) and
   **stop deploy** if it fails — so that `nyx-api` crash-loop never occurs
   be a way to find the problem.

**Fixes that are already in the repo.**

- `COOKIE_DOMAIN` (`server/src/config.ts`) — one value for the session cookie
  (`authCookieOptions()` in `utils/sessionUtils.ts`, use set **and** clear)
  and CSRF cookies. Fill in `.nyx.example` in the deployment that separates REST and
  realtime; blank on self-hosted one domain.
- WSS lines now also send `handshake.auth.token` (access token in memory),
  so the handshake no longer relies on cross-subdomain cookies. Gateways
  already received it as a backup.
- `connect_error` socket.io is now logged + connection status is made honest
  (it used to be completely silent, the client was left at `connecting`).

**Operator step (once).**

```bash
# 1. /root/nyx-app/.env (overwritten deploy from here, so it's safe)
#    COOKIE_DOMAIN=.nyx.example
#    NODE_ENV=production # see warning below
# 2. redeploy, then verify from browser:
#    - Set-Cookie `at` membawa Domain=.nyx.example; Secure
#    - wss://api.nyx.example/socket.io accepts CONNECT (no 44 unauthorized)
#    - banner disappears after <=2 sec and `GET /api/users/me/devices` appears
```

> ⚠ **`NODE_ENV=production` enable guard `config.ts`**: API **deny
> boot** if `JWT_SECRET` is empty/`dev-secret`. Since 2026-10-26 `deploy.yml`
> checks it **before** `pm2 delete`, so this guard stops the deploy
> (the old process keeps running) instead of resulting in a crash-loop. `CSRF_SECRET`
> and `COOKIE_DOMAIN` is only **warned** (CSRF falls to `JWT_SECRET`,
> cookie to host-only) — setting both is still recommended.
>
> Post-deploy verification: `Set-Cookie` `at` carries `Secure` (+`Domain` if
> `COOKIE_DOMAIN` is set), and there are no morgan access-log lines containing `?…`.

> WebTransport Note: with relative `VITE_API_URL`, `VITE_TRANSPORT_URL`
> **must** be absolute (`https://rt.nyx.example:33333`). The client is now through
> WT try when no absolute URL (used to try
> `https://api.nyx.example/transport` does not provide sidecars, so
> every session is rejected) and immediately use WSS.

## 10.21 Server down detection & fallback page — added 2026-10-25

When the VPS/tunnel/nginx dies, the web dies too (the frontend is served by nginx on the VPS
same). Three layers takes care of this; each one closes an unclosed gap
another layer.

| Layer | File | Serving | Notes |
|---|---|---|---|
| Cloudflare Workers | `ops/cloudflare/worker/server-down-worker.js` (build result) | New visitors / browsers without SW | Runs at the edge, **outside the VPS** |
| Service workers | `web/src/sw.ts` (`NavigationRoute` → `/index.html`) | Users who have already loaded the app (PWA) | Static shell only; `/api`, `/uploads`, `/.well-known` never replied shell |
| In-app overlays | `web/src/pages/ServerDownPage.tsx`, `systemStore.checkStatus` | The user who is currently opening the app | Distinguished from `MaintenancePage` (planned, Redis flag) |

**Worker.** Routes `app.nyx.example/*` and `nyx.example/*` (two special routes,
not wildcards — wildcards catch other subdomains and use up quota).
Forward all requests; only when `fetch` fails / 502·503·504 / 520–530 does it
replacing response: HTML navigation → fallback page (503, `no-store`,
`Retry-After`), else → JSON 503 `{"error":"server_unreachable"}`. 502/503/504
for non-navigation it continues as is; 500/429 of the app has never been replaced.
Single-file fallback page, no external sources, hash-based CSP.

Change the text/appearance or add a status link:

```bash
# edit ops/cloudflare/worker/src/fallback.html, then:
STATUS_URL="https://status.example" node ops/cloudflare/worker/build.mjs
node --test ops/cloudflare/worker/server-down-worker.test.mjs
# paste the contents of server-down-worker.js into the Worker editor `nyx-server-down` → Deploy
```

**Do not edit `server-down-worker.js` directly.** CSP Hash `style-src`/`script-src`
calculated by `build.mjs`; HTML that changes without a build makes the browser block
the script and page don't work. Test checks for a match of these hashes.

**Testing without shutting down production.** Create DNS record A `down-test` →
`192.0.2.1` (Proxied) and temporary route `down-test.nyx.example/*` to Worker;
Cloudflare returns 522 and the fallback page should appear. Delete both
after completion. Opening the Worker's `*.workers.dev` address displays "There is
nothing here yet" — that's normal (no origin behind it).

**Detection on client.** `systemStore.checkStatus` calls `/api/system/status` (timeout 8 sec)
every 60 sec; "server unreachable" failure (`isServerUnreachable`: timeout, 502/503/504,
520–530, `TypeError`) confirmed once again after 2.5 sec before `serverUnreachable=true`.
401/403/404/429/500 **not** server-down. Overlays retried with backoff 15→120 sec + jitter and
cleared itself on recovery. Due to cross-origin `VITE_API_URL` (`api.nyx.example`),
Cloudflare error response without the CORS header it appears in the browser as `TypeError` —
that's why it's `TypeError` also classified.

**External monitoring.** Prometheus/Alertmanager lives on the same VPS and tags along
dies with it, so install the monitor outside the VPS:

- `GET https://api.nyx.example/health/ready` — keyword `ready`. Checking Redis
  (`ping`) and Postgres (`SELECT 1`), 2 sec timeout per check; 503 `{"status":"unready"}`
  if it fails (dependency names only in server logs). `/health` remains pure liveness
  and **does** detect Redis/Postgres down.
- `GET https://app.nyx.example/` — HTTP 200 (catching nginx/tunnel/frontend down).
- Alarm after 2 consecutive failures.

Intentional limit: `/api/system/status` still answers 200 when Redis is down
("don't block users"), so the server-down overlay **doesn't** appear if only
Redis is down — only `/health/ready` detects it. WebTransport sidecar
(UDP :33333) and `nyx-kt-query-v2` are not covered by this HTTP monitor.

## 10.22 Privacy Pass: turn on anonymous gate sync — added 2026-10-27

`PP_SYNC_REQUIRED` defaults ON (`1`) and makes `POST /api/groups/sync` reject (403
`PP_PROOF_REQUIRED`) any anonymous sync without a valid Privacy Pass proof. Gates
this is **fail-closed**: if the client cannot publish evidence, discovery group
is off while the API appears healthy. Explicit `0` is test-only; production rejects off.

**Prerequisites**

1. `NYX_AT_REST_PEPPER` is stable at `/root/nyx-app/.env`. The value is used by HMAC
   token commitment; replacing pepper makes all old issued tokens invalid
   (and, as before, makes legacy sealed columns unreadable — see
   §10.17). There is no issuer key that needs to be generated.
2. Outstanding clients already use random token protocol (`docs/45` §45.2.2)
   and retry path `PP_PROOF_REQUIRED` (`ensurePrivacyPassProof`). Old client
   those still sending Blind RSA will be rejected; do not turn on the gate before
   Client rollout is complete.
3. All workers use the same env (pm2 cluster reads `server/.env` which
   the same; no per-process locks).

**Turning it on**

```bash
# di VPS
sed -i 's/^PP_SYNC_REQUIRED=.*/PP_SYNC_REQUIRED=1/' /root/nyx-app/.env   # or add the line
pm2 restart nyx-api --update-env
```

**Verify (10–15 minutes after restart)**

- `curl -s localhost:${METRICS_PORT:-9464}/metrics | grep nyx_privacy_pass_total`
— `route="issue",result="ok"` should increment (client sends commit) and
  `route="sync",result="ok"` incremented; `result="denied"` can only spike
  short when an old client tries it for the first time.
- `POST /api/groups/pp/issue` with `{groupToken, memberToken, commitments}`
  answer `{accepted, suite:"nyx-pp-token-v1"}`; old route
  `GET /api/groups/pp/issuer` no longer exists (404).
- Alert `NyxPrivacyPassDenied` (ratio `denied` > 20% for 15 minutes) **no**
  on. If it lights up: check the current client version, `NYX_AT_REST_PEPPER`
  (changes between workers), and `nyx_privacy_pass_total{route="issue",result=…}`.

**Rotasi**

There are no issuer keys to rotate. Replaced `NYX_AT_REST_PEPPER`
burn unused tokens; The client issues a new token on sync
next, so the symptoms are just a short 403. Follow reseal procedures §10.17 if
pepper changes are necessary.

**Rollback**

Setting `PP_SYNC_REQUIRED=0` is a test-only kill switch; the production guard
rejects it. A production rollback must also update the profile in `docs/45` and
`deploy.yml`. Published proofs remain valid until the 24 h TTL; no data needs
clearing (`pp:spent:*` has a TTL).

**Frank boundaries** (docs/37 §37.9.4): Privacy Pass tokens are a commitment
SHA-256 over client random bytes, **not** post-quantum unforgeability;
unlinkability issuance↔redemption relies on OHTTP and the absence of a time log
(metric is just an enum of results, no token/commitment).

## 10.23 Skipped KT posts (`nyx_kt_writes_total{result="invalid"}`) — added 2026-10-29

`invalid` is not a system failure: it is the server **refusing to write** the entry
which no one can verify. Since 2026-10-28 the only reason that expected is **device
without `signingKeyV2`** (ML-DSA-65, nullable column `Device.signingKeyV2`):
`buildKtLogEntry` throws `KT_V2_SIGNING_KEY_INVALID`, the entry is skipped, and the
account has **no updated log entries** until the device rotates to the PQ key
(`docs/38` §38.3). The second reason is input flawed (base64/hash broken, wrong key
length) — client or test bug inject disabled entries.

What **isn't** mixed up here: the ter-pepper identifier (64 hex) counts
`unsupported_identifier`, not `invalid` (`server/src/utils/keyTransparency.ts`).

### 10.23.1 Baseline (measured 2026-10-29, self-host)

| Size | Value | Source |
|---|---|---|
| writing `ok` | 37 in 90 days (≈0.4/day) | Prometheus, `sum by (result) (increase(nyx_kt_writes_total[90d]))` |
| writing `invalid` | **0 all v2 log history** (series never born) | idem |
| total devices / without `signingKeyV2` | 4 / **1** (active ≤30 days) | Postgres, `BEGIN READ ONLY` |
| line `[KT] Log entry skipped` in journal | 0 (journal has been rotated) | `journalctl --user -u nyx-api` |

That number determines the threshold: **very low volume**, so raw count
doesn't mean anything and one event is not a signal. New `invalid` series available
**after** the first incident; all queries must tolerate empty series
(`or vector(0)` / `absent_over_time`).

### 10.23.2 Alarm

| Rules | Illuminates when | Meaning |
|---|---|---|
| `NyxKeyTransparencyInvalidWrites` (warning, `for: 1h`) | ≥3 events in 6 hours **and** >5% of all posts | persistent flow: PQ device has not moved |
| `NyxKeyTransparencyInvalidSpike` (warning, `for: 0m`) | ≥5 events in 15 minutes | burst: client bug / input defect |

Both have the case of **lighting on and not turning on** on `ops/prometheus/tests.yml`,
including the case "`invalid` series has never existed" (no power on, no error).
The "Share of KT posts skipped (invalid)" panel is on the dashboard
`nyx-overview` (color threshold is the same as the rule: 1% yellow, 5% red).

### 10.23.3 Daily reports (read-only, aggregate)

```bash
bash scripts/kt-invalid-report.sh
# PROMETHEUS_URL=… NYX_API_JOURNAL_UNIT=nyx-api SKIP_DB=1 SKIP_JOURNAL=1
```

It prints three things and none of them identify: (1) writing per `result` 24
hours/7 days + share `invalid`, (2) total device count / w/o
`signingKeyV2` / active ≤30 and ≤90 days (one transaction `READ ONLY`), (3)
`<reason>` of grouped journals, without identifier. If you journal already
rotated, section 3 is empty — those are limitations reported as is, right
"nol kejadian".

### 10.23.4 What to observe after deploy

| Window | What to see | Healthy | Troubled |
|---|---|---|---|
| 24 hours | share `invalid` | 0% (no legacy devices writing yet) | >5% since first hour → defective input, not migration |
| 7 days | share trends | down/flat, old active devices ≤ same amount | increases or remains >5% → device rotation does not work |
| 30 days | devices without `signingKeyV2` | decreasing numbers | numbers don't move **and** `invalid` remains → invisible account in log |

A sharper sign of trouble than numbers: `NyxKeyTransparencyInvalidSpike`
turns on repeatedly (client bug), or `invalid` appears with `<reason>` besides
`KT_V2_SIGNING_KEY_INVALID` (input defect/attack).

### 10.23.5 Decision options (owner's, not operator's)

1. **Encourage device rotation on the client** — force creation of `signingKeyV2` when
   next login (or light gate: features that require KT to reject the device
   long). Closes the gap, but adds friction and demands for client releases.
2. **Accept and document** — accounts on old devices are simply invisible
   in logs; `invalid` becomes a metric that is monitored, not corrected. Zero work,
   but the claim "every key change is audited" doesn't apply to that account.
3. **Broken label** (`invalid_signing_key` vs `invalid_input`) — create alert
   more targeted, but changes the metrics contracts intentionally maintain
   (`metrics.ts`, `docs/38` §38.2 line 3) and demands change of alert + panel +
   drill case at once. Not done; requires owner approval.

Either way, don't raise `invalid` to `error`: they both have it
different causes and actions, and `NyxKeyTransparencyWriteFailing` already
guards the `error` path.

## 10.24 PostgreSQL HA with `core-b` (B2) — added 2026-12-08

Decision and full plan: `docs/44` §44.3/§44.15. This is the operator runbook
for the sixth host; it does not replace the single-host (tier 4) setup.

**Role split**

| Host | Role |
|---|---|
| `core` `10.44.0.1` | nginx/web/API/relay/Redis + PostgreSQL primary (Patroni) |
| `core-b` `10.44.0.6` | nginx/API/relay + Redis replica + synchronous PostgreSQL standby (Patroni) + second etcd |
| `kt` `10.44.0.3` | KT log + third etcd member |

Three etcd members are required for quorum; do not run with two. Patroni owns
`postgresql.service` on both DB hosts — never start PostgreSQL directly.

**Install order**

1. Copy `ops/ha/etcd/etcd.<host>.yml` to all three hosts, start etcd, verify
   `etcdctl endpoint health --cluster`.
2. Install PostgreSQL 18 + Patroni on `core`, replace placeholders in
   `ops/ha/patroni.core.yml` (file owned `postgres`, mode 0600; pgBackRest
   cipher pass in `/etc/patroni/patroni.env`, 0600 root), enable
   `nyx-patroni`, and confirm
   `patronictl -c /etc/patroni/patroni.yml list` shows `core` as Leader.
3. Repeat on `core-b` with `patroni.core-b.yml`; Patroni clones it as a
   synchronous standby.
4. Install `ops/ha/haproxy.cfg` and `ops/ha/pgbouncer.ini` on both API hosts
   (`nyx-haproxy`, `nyx-pgbouncer`). Create the SCRAM userlist locally; never
   commit it.
5. Set `DATABASE_URL=postgresql://nyx:...@127.0.0.1:6432/nyx_app` on the API
   processes. Keep `DIRECT_URL` on `127.0.0.1:5432` for `prisma db push`.
6. Start `server-b`, add it to ingress, and only then enable
   `synchronous_commit=remote_apply` (Patroni config already sets it; verify
   `SHOW synchronous_commit` and `pg_stat_replication.sync_state`).
7. Run `bash scripts/ha/postgres-failover-drill.sh` and
   `bash scripts/ha/postgres-pitr-drill.sh` before claiming HA.

**Backups/PITR**

`ops/ha/pgbackrest.conf` archives WAL to an off-host S3/R2 repository with
AES-256 encryption and 14-day archive retention. `archive_command` failure is
visible through `pg_stat_archiver` (`failed_count`, `last_failed_wal`) and must
page before disk fills; the committed Prometheus rules do not yet scrape
postgres_exporter, so this check is still manual. Repository restore is drilled
by `scripts/ha/pgbackrest-restore-drill.sh` (S3-compatible LocalStack behind a
TLS proxy, full backup + WAL archive + `--type=time` restore). It proves the
before-target row returns and the after-target row does not. The older
`postgres-pitr-drill.sh` remains the credential-free local-archive drill.

**Failover behavior expected by the API**

In-flight transactions fail. Prisma surfaces a connection/transaction error;
the API must answer a retryable `503` (with `Retry-After`) rather than a generic
`500`. Writes are safe to retry only with an idempotency key (C9 for REST,
`deviceId+tempId` for realtime). Readiness must include a cheap DB probe but
must not restart every worker during a 30-second failover.

**Local simulation**

`docker-compose.yml` adds the `core-b` host group: `postgres-b` (streaming
standby built with `pg_basebackup`), `pgbouncer` + `pgbouncer-exporter`
(transaction pooling in front of the primary), and `server-b`. Ingress
load-balances `/api`, `/uploads`, and `/health` across `server` and `server-b`
with a sticky `nyx_sim_backend` cookie; `/socket.io` stays on the single
`relay`. The sim intentionally uses plain streaming replication rather than
Patroni/etcd to stay light; Patroni behavior is covered by
`scripts/ha/postgres-failover-drill.sh`. `scripts/sim/smoke.sh` checks
`pg_is_in_recovery()`, WAL receiver state, PgBouncer + exporter, both sticky
backends, `server-b` health, and the `nyx.host=core-b` labels.

## 10.25 Anonymous link-preview egress (`egress` host) — added 2026-12-31

Link previews are opt-in (default off) and fetched only when the user presses
**Preview link**. The target URL is **not** sent to the core API: it travels
inside a dedicated OHTTP envelope through a dedicated relay to the `egress` host.

**Data path**

`browser --OHTTP(preview)--> edge nginx /api/ohttp/preview/relay -> nyx-ohttp-relay-preview (127.0.0.1:4110) -> nyx-preview-egress (10.44.0.8:4200) --HTTPS--> target site`

- `edge` relay sees the client IP (for rate limiting only) and opaque ciphertext.
- `egress` sees the relay IP, the decrypted target URL, and an **account-free**
  capability token (`typ`-less HMAC payload with only `jti`, `iat`, `exp`; 120 s).
  It never sees a user ID, device ID, cookie, or core JWT.
- Target site sees the `egress` public IP, never the user's IP.
- Core API issues the short-lived capability token at `POST /api/previews/token`
  (auth required, rate-limited per user). It does not receive the URL.
- Core API `/api/previews` URL routes are removed; the client has no direct
  API fallback. Metadata and image responses are sealed in OHTTP. The image is
  sanitized, encrypted and uploaded as an encrypted attachment; only the
  encrypted descriptor enters the E2EE message JSON (§15.8).
- Preview gateway keys (`PREVIEW_OHTTP_*`) are separate from core `OHTTP_*`; the
  egress host cannot open core OHTTP envelopes, and core cannot open preview
  envelopes.
- No target URL, token or client IP is logged by the egress or API preview
  token route. `OHTTP_FORWARD_CLIENT_TAG=0` makes the preview relay omit its
  IP-derived tag, so the egress cannot link requests from one client address.
  The gateway allowlist has only `POST /api/previews` and
  `POST /api/previews/image`; body limit 4 KiB per request, per-token cap 8
  requests/120 s, SSRF-safe public-address/DNS pinning and HTTPS-only redirects.

**Host/network contract**

- `egress` (`10.44.0.8`, public TCP 22 only) has outbound Internet access and no
  WireGuard/network link to `core`, Redis, Postgres or KT. Only `edge` may reach
  `:4200` over WG (`scripts/mesh/links.tsv`).
- `nyx-ohttp-relay-preview` runs on `edge` (`127.0.0.1:4110`), targets
  `http://10.44.0.8:4200/gateway` with `OHTTP_GATEWAY_TRUSTED_HOSTS=10.44.0.8`.
- nginx exposes two exact same-origin paths:
  - `/api/ohttp/preview/config` → preview egress `/config` (public keys only; cookies stripped)
  - `/api/ohttp/preview/relay` → preview relay `/relay` (opaque envelope; cookies stripped)
- Plain `/gateway` on egress requires `PREVIEW_OHTTP_INTERNAL_TOKEN` from the
  relay and is never exposed by nginx.

**Install (tier prod)**

1. On `egress`: create `/etc/nyx/preview-egress/env` (0600) from
   `ops/systemd/nyx-preview-egress.env.example`; generate separate keys with
   `pnpm --filter nyx-server run ohttp-key:generate -- --prefix=PREVIEW_OHTTP`
   and `--suite=xwing --prefix=PREVIEW_OHTTP_XWING`; set `PREVIEW_TOKEN_SECRET`
   to the same value as core `.env`; set `PREVIEW_OHTTP_INTERNAL_TOKEN`; install
   `ops/systemd/nyx-preview-egress.service` and start it.
2. On `edge`: create `/etc/nyx/ohttp/nyx-ohttp-relay-preview.env` from
   `ops/systemd/nyx-ohttp-relay-preview.env.example` (same internal token,
   target `http://10.44.0.8:4200/gateway`) and install
   `ops/systemd/nyx-ohttp-relay-preview.service`.
3. On `core`: add `PREVIEW_TOKEN_SECRET` (≥32 chars) to `/root/nyx-app/.env`
   and restart `nyx-api`. Update nginx from `ops/nginx/nyx.conf`; in Docker/selfhost
   it uses `preview-egress:4200` / `ohttp-relay-preview:4110` (selfhost transform
   `127.0.0.1`). In tier prod these two locations run on the `edge` nginx because
   only `edge` has the WG link to `egress`; use `10.44.0.8:4200` and
   `127.0.0.1:4110` as upstreams there.
4. Verify on `edge`: `curl -fsS http://10.44.0.8:4200/healthz` and
   `curl -fsS http://127.0.0.1:4110/healthz`; through nginx:
   `curl -fsS https://api.nyx.example/api/ohttp/preview/config -o /dev/null`.

**Local simulation.** `docker-compose.yml` runs `preview-egress` (host label
`egress`, networks `egress` + internal `preview-edge` only), `ohttp-relay-preview`
(`edge`, networks `edge` + `egress`), and nginx routes. `.sim/preview-egress.env`
is generated by `scripts/sim/up.sh` with separate P-256/X-Wing preview keys and
secret; `scripts/sim/smoke.sh` checks health, public config/relay routing, label
placement, that the API cannot reach `preview-egress`, that `preview-egress`
cannot reach Redis, and that `/gateway` rejects calls without the relay token.
