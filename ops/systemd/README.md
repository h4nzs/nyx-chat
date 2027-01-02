# `ops/systemd/` — systemd units outside the `nyx-api` pm2 cluster

Services that **should not** live in the `nyx-api` cluster run as systemd units.
This repository ships the units, and the manual `deploy.yml` workflow refreshes
the ones that are enabled.

| File | Purpose |
|---|---|
| `nyx-kt-query-v2.service` | systemd unit for the **KT v2 log** (ML-DSA, LevelDB owner) |
| `nyx-kt-query-v2.env.example` | `EnvironmentFile` template for the v2 log (ports 8089/8088/8087, v2 snapshot) |
| `nyx-kt-auditor-v2.service` | systemd unit for **auditor v2** (ML-DSA, mode 3) |
| `nyx-kt-auditor-v2.env.example` | `EnvironmentFile` template for auditor v2 |
| `nyx-kt-auditor-java-v2.service` | systemd unit for the **Java fork** of the auditor (own host `auditor-java`, AGPL-3.0 fork of the upstream Signal Java auditor, NOTICE §4) |
| `nyx-kt-auditor-java-v2.env.example` | `EnvironmentFile` template for Java auditor v2 |
| `nyx-kt-query-v2` / `nyx-kt-auditor-v2` / `nyx-kt-v2-init` (binary) | v2 binaries + bootstrap tool; built in CI and shipped by `deploy.yml` |
| `nyx-prometheus-agent.service` | Prometheus **agent** unit for each multi-host host: scrapes that host's loopback and remote-writes to central Prometheus on `pir-b-ops` over WireGuard; the `host` label comes from the file_sd target (docs/10 §10.1.2) |
| `nyx-prometheus-central.service` | **central Prometheus** unit in `pir-b-ops`: remote-write receiver + `alerts.yml` evaluation, loopback and WireGuard `10.44.0.5:9090` (`ops/prometheus/central.yml`) |
| `nyx-alertmanager.service` | Alertmanager unit in `pir-b-ops`, loopback `:9093`, secret-free config `ops/alertmanager/alertmanager.yml` |
| `nyx-ntfy-relay.service` | Alertmanager relay unit to ntfy in `pir-b-ops`, loopback `:9095`; topic in `/etc/nyx/alertmanager/ntfy-relay.env` (0600) |
| `nyx-grafana.service` | Grafana unit in `pir-b-ops`, loopback `:3001`, datasource and dashboard provisioned from `ops/grafana/` |
| `user/nyx-ohttp-relay.service` | **user** unit (`systemctl --user`) for selfhost `~/nyx-selfhost`: separate OHTTP relay process (docs/10 §10.18) |
| `user/nyx-pir@.service` | **user** template unit for selfhost: two PIR sidecars (`nyx-pir@a` :9470, `nyx-pir@b` :9471; `PIR_ROLE=%i`, docs/10 §10.19, docs/42 §42.8) |

`nyx-api` and `nyx-sidecar` stay on **pm2** (managed by `deploy.yml`); do not
create systemd units for them. The processes moved to systemd have their own
lifecycle or must not be affected by `pm2 restart`: KT log/auditor, OHTTP relay,
PIR sidecar, and metrics agents.

Unit map for the tier 5-host setup (`docs/10` §10.1.1):

| Host | Units/processes |
|---|---|
| `core` | pm2 `nyx-api` + nginx; Prometheus agent |
| `edge` | pm2 or systemd `nyx-sidecar`, `nyx-ohttp-relay`, `nyx-ohttp-relay-preview`, coturn; Prometheus agent |
| `egress` | systemd `nyx-preview-egress` (link-preview OHTTP gateway + outbound fetcher); no DB/Redis; Prometheus agent |
| `kt` | `nyx-kt-query-v2`; Prometheus agent |
| `pir-a` | `nyx-pir@a`; Prometheus agent |
| `pir-b-ops` | `nyx-pir@b`, `nyx-kt-auditor-v2`, central Prometheus + Alertmanager + Grafana; Prometheus agent |
| `auditor-java` | `nyx-kt-auditor-java-v2` (Java fork, separate JVM + protobuf state; loopback Prometheus `:9469`); Prometheus agent |

The first installation on the Java auditor host (`auditor-java`, `10.44.0.7`) is
manual (`deploy.yml` ships the log and Go auditor to the single VPS target, not
this unit): install a JDK 21+ runtime, run `server/kt-auditor-java-v2/build.sh`,
copy the shaded jar to `/opt/nyx/kt-auditor-java-v2/kt-auditor-java-v2.jar`,
install `nyx-kt-auditor-java-v2.service` plus its env file
`/etc/nyx/kt-v2/nyx-kt-auditor-java.env` (seed file mode 0600, state directory
`/var/lib/nyx/kt-auditor-java-v2`), register the public key on the `kt` host
(`nyx-kt-v2-init -second-auditor-name ...` or the existing config's
`api.auditors`), install `nyx-prometheus-agent` with
`/etc/prometheus/file_sd/nyx-kt-auditor-java-v2.json` pointing at
`127.0.0.1:9469` with `host: auditor-java`, then run
`systemctl enable --now nyx-kt-auditor-java-v2 nyx-prometheus-agent`.
The Java process exposes the same `nyx_kt_auditor_*` metrics as the Go auditor.

### Ops host (`pir-b-ops`): central Prometheus, Alertmanager, Grafana

The four system units in this directory cover the host ops observability stack.
The per-host agents above do the scraping; these units only accept remote-write,
evaluate rules, send notifications, and display dashboards. Alertmanager, the
relay, and Grafana listen on **loopback** (`9093`, `9095`, `3001`). Central
Prometheus listens on loopback plus the WireGuard address `10.44.0.5:9090`:
agents remote-write over WG to `:9090`, and nftables allows that port only from
agent WG addresses (`docs/10` §10.1.1). The Prometheus UI stays reachable through
loopback/SSH tunnel, never through nftables.

| Units | Config (from repo, do not edit on the server) | Data/state |
|---|---|---|
| `nyx-prometheus-central` | `ops/prometheus/central.yml` + `alerts.yml` → `/etc/prometheus/` | `/var/lib/prometheus` (`StateDirectory`) |
| `nyx-alertmanager` | `ops/alertmanager/alertmanager.yml` → `/etc/alertmanager/` | `/var/lib/alertmanager` |
| `nyx-ntfy-relay` | `ops/alertmanager/ntfy-relay.mjs` → `/opt/nyx/ops/alertmanager/`; topic in `/etc/nyx/alertmanager/ntfy-relay.env` (0600) | — |
| `nyx-grafana` | `ops/grafana/ops-host/grafana.ini` → `/etc/grafana/`; datasource `ops/grafana/provisioning/datasources/prometheus.yml`; provider `ops/grafana/ops-host/dashboards.yml`; dashboard `ops/grafana/dashboards/nyx-overview.json` | `/var/lib/grafana` |

Install sequence (once per host; requires `prometheus`, `alertmanager`, Node.js,
and Grafana on `/usr/share/grafana`):

```bash
# 1. Config — check first, then copy
promtool check config ops/prometheus/central.yml
promtool test rules ops/prometheus/tests.yml
amtool check-config ops/alertmanager/alertmanager.yml
install -d -m 755 /etc/prometheus /etc/alertmanager /etc/nyx/alertmanager
install -m 644 ops/prometheus/central.yml ops/prometheus/alerts.yml /etc/prometheus/
install -m 644 ops/alertmanager/alertmanager.yml /etc/alertmanager/

# 2. Grafana: provisioning + secret (0600)
install -d -m 755 /etc/grafana/provisioning/datasources \
                   /etc/grafana/provisioning/dashboards \
                   /var/lib/grafana/dashboards /etc/nyx/grafana
install -m 644 ops/grafana/provisioning/datasources/prometheus.yml \
               /etc/grafana/provisioning/datasources/
install -m 644 ops/grafana/ops-host/dashboards.yml /etc/grafana/provisioning/dashboards/
install -m 644 ops/grafana/dashboards/nyx-overview.json /var/lib/grafana/dashboards/
install -m 644 ops/grafana/ops-host/grafana.ini /etc/grafana/grafana.ini
install -m 600 /dev/null /etc/nyx/grafana/grafana.env
printf 'GF_SECURITY_ADMIN_PASSWORD=%s\nGF_SECURITY_SECRET_KEY=%s\n' \
  "$(openssl rand -base64 24)" "$(openssl rand -base64 32)" > /etc/nyx/grafana/grafana.env
chmod 600 /etc/nyx/grafana/grafana.env

# 3. ntfy relay: code + topic
install -d -m 755 /opt/nyx/ops/alertmanager
install -m 644 ops/alertmanager/ntfy-relay.mjs /opt/nyx/ops/alertmanager/
install -m 600 ops/alertmanager/ntfy-relay.env.example \
               /etc/nyx/alertmanager/ntfy-relay.env   # fill in NTFY_TOPIC
node /opt/nyx/ops/alertmanager/ntfy-relay.mjs --self-test

# 4. Units
install -m 644 ops/systemd/nyx-prometheus-central.service \
               ops/systemd/nyx-alertmanager.service \
               ops/systemd/nyx-ntfy-relay.service \
               ops/systemd/nyx-grafana.service /etc/systemd/system/
systemctl disable --now grafana-server 2>/dev/null || true   # package unit, port clash
systemctl daemon-reload
systemctl enable --now nyx-prometheus-central nyx-alertmanager nyx-ntfy-relay nyx-grafana
```

Verification (proves the series really **comes from the agent**, not just that a
process is live):

```bash
curl -s 127.0.0.1:9090/-/ready                        # "Prometheus Server is Ready."
curl -s 127.0.0.1:9090/api/v1/alertmanagers           # activeAlertmanagers is not empty
# The seven monitored hosts should appear as seven different `host` values once the
# agent is installed on auditor-java. If not, check the host's agent or remote_write
# rejection (404 = receiver is not active).
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=count by (host) (up{job="node"})'
curl -s 127.0.0.1:9090/api/v1/rules | grep -o '"name":"nyx[^"]*"' | wc -l   # number of rules
curl -s 127.0.0.1:9093/-/ready                        # "Alertmanager is Ready."
curl -s 127.0.0.1:9095/                                # relay on (not 502)
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" 127.0.0.1:3001/api/health
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" \
  127.0.0.1:3001/api/datasources/uid/prometheus/health   # "Successfully queried…"
```

Known limitations: only the WG agent addresses listed in `docs/10` §10.1.2 are
allowed to reach `:9090`; adding a host means updating the host ops nftables and
`agent.yml` (address `10.44.0.5:9090`). The units above have never been run on a
real ops host (there is no second host on the development machine); they were
checked with `systemd-analyze verify`, Prometheus config checks, and YAML
provisioning only.

> **KT log v1 is retired (2026-10-28).** Units `nyx-kt-query.service` and
> `nyx-kt-auditor.service` were removed with the v1 log (`docs/38`). `deploy.yml`
> turns off and deletes a v1 unit that is still `enabled` on the VPS; LevelDB v1
> was left on disk for the operator archive/rollback (`docs/39`).

Deployment of these units is handled by the manual workflow in
`.github/workflows/deploy.yml` (docs/10 §10.3): build binaries from vendor →
include them in `nyx-deploy.zip` → copy to `/root/nyx-app/server/kt-query/` and
refresh units to `/etc/systemd/system/` → restart `nyx-kt-query-v2`, then
`nyx-kt-auditor-v2` **if the unit is `enabled`**. The order matters: the auditor
calls `TreeSize`/`Audit`/`SetAuditorHead` on the log service. Before restart,
the old binary is saved as `nyx-kt-query-v2.prev` for fast rollback.

The first v2 installation also runs during `deploy.yml` when
`/etc/nyx/kt-v2/config.yaml` does not exist yet: `nyx-kt-v2-init` creates the
ML-DSA config and key **on the VPS** (never in CI), then both units are enabled
and `KT_V2_SERVER_URL=http://127.0.0.1:8088` is added to `/root/nyx-app/.env` if
it is not already present. `deploy.yml` does not change `KT_QUERY_URL`.

Why systemd and not pm2: this service holds a **LevelDB flock**, so it must be
one process. Two processes at once (for example one in pm2 and one in systemd)
fail with `resource temporarily unavailable`. It also has its own lifecycle:
`pm2 restart nyx-api` must not disconnect KT read services.

## Bootstrap v2 (created by `nyx-kt-v2-init`)

- `config.yaml` (ML-DSA signing seed 32 bytes, prefix/opening 32 bytes, entry
  `api.auditors` contains the auditor's ML-DSA-65 public key, `distinguished: 1m`,
  `db.file=/var/lib/nyx/kt-v2/tree.db`);
- auditor seed file at `NYX_KT_V2_AUDITOR_KEY_FILE`;
- directory mode `0700` for config, DB, snapshot, and auditor state.

```bash
# Status after deploy (all loopback):
curl -s 127.0.0.1:8089/healthz
systemctl status nyx-kt-query-v2 nyx-kt-auditor-v2 --no-pager
journalctl -u nyx-kt-query-v2 -n 30 --no-pager
curl -s 127.0.0.1:9468/metrics | grep -E '^nyx_kt_query_(tree_size|writes)'
curl -s 127.0.0.1:9469/metrics | grep -E '^nyx_kt_auditor_'
```

**Do not** run `nyx-kt-v2-init -force` on logs that already contain evidence: it
replaces the log identity and all old evidence becomes unverified. Later
deployments never overwrite existing config or keys.

## NYX server side (`/root/nyx-app/.env`, docs/10 §10.6)

```bash
KT_V2_SERVER_URL=http://127.0.0.1:8088   # = NYX_KT_V2_WRITE_ADDR (write)
KT_QUERY_URL=http://127.0.0.1:8089       # = NYX_KT_V2_QUERY_ADDR (read)
KT_SNAPSHOT_DIR=/var/lib/nyx/kt-v2-snapshots  # = NYX_KT_V2_SNAPSHOT_DIR
pm2 restart nyx-api
```

`KT_SERVER_URL` is no longer read: if it is still in `.env`, boot writes one
warning and ignores it. The client only receives config `abiVersion: 2`, so a
`KT_QUERY_URL` that still points at a v1 service makes all KT verdicts
`unavailable` (visible), not secretly verified.

```bash
# Proof that the server side uses KT (not TOFU):
curl -s 127.0.0.1:9464/metrics | grep '^nyx_kt_queries_total'
curl -s https://api.nyx.example/health   # liveness probe remains green

# KT log metrics (job scrape `nyx-kt-query-v2`):
curl -s 127.0.0.1:9468/metrics | grep -E '^nyx_kt_query_(tree_size|distinguished_timestamp)'
```

No ports need to be opened on the firewall: all listeners are loopback
(docs/10 §10.9).

## Third party auditor (mode 3)

Log mode 1 (`ContactMonitoring`, empty `api.auditors`) verifies only the log's
own signature; there is no independent auditor. Adding entries to `api.auditors`
enables mode 3: the client then **requires** an auditor head. Until the first
auditor sends `SetAuditorHead`, client verification fails with `auditor tree head
not provided even though auditing is required`. Prepare the auditor first, then
activate mode 3.

`nyx-kt-v2-init` creates an auditor seed and an `api.auditors` entry for one name
(default `-auditor-name`). Verify:

```bash
systemctl status nyx-kt-auditor-v2 --no-pager
journalctl -u nyx-kt-auditor-v2 -n 50 --no-pager   # search for "tree head SENT treeSize=..."
/root/nyx-app/server/kt-query/nyx-kt-auditor-v2 \
  -name <name> -key-file /etc/nyx/kt-v2/auditor.key -check
```

Operational notes:

- Auditors can be stopped without stopping the log: old evidence is still served,
  only new heads stop. The client rejects auditor heads older than **7 days**
  (`timeAuditorMaxBehind` upstream), so keep the signing interval under 24 hours
  (`NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL`).
- When the auditor finds an inconsistency it stops signing (`INCONSISTENT — tree
  head not sent`) and does **not** save state; restarting does not skip past the
  failed update.
- Auditor state lives at `NYX_KT_V2_AUDITOR_STATE_FILE` (default
  `/var/lib/nyx/kt-auditor-v2/state.json`, mode 0600, signed). Deleting it makes
  the auditor re-audit from position 0; it is not a disaster, but the last signed
  position is lost.
- Auditors on the same host prove **historical consistency**, not organizational
  independence (`docs/38` §38.3).

## Upgrade & rollback

- **Binary:** updated whenever the manual `deploy.yml` workflow runs (§10.3). A
  push to `main` only runs CI and deploys nothing. If the unit is `enabled`,
  deploy restarts it and verifies `systemctl is-active`; failure stops the deploy
  with a red status (KT log dead = new identity key not audited).
- **Unit:** also copied from the repository during deploy, so unit changes apply
  on the next deploy; do not edit only the unit on the VPS.
- **Fast rollback:** `/root/nyx-app/server/kt-query/nyx-kt-query-v2.prev` is the
  binary from the previous deploy; run
  `install -m 755 nyx-kt-query-v2.prev nyx-kt-query-v2 && systemctl restart nyx-kt-query-v2`.
  Rolling back to **log v1** is no longer an option: the client rejects ABI 1 and
  the v1 writer was removed; it would need a redeploy of an older commit
  (`docs/38` §38.2).
- **Config/keys are never touched by deploy** — that is the only part that
  cannot be restored automatically.

## If you have problems

| Symptom | Most common cause |
|---|---|
| `resource temporarily unavailable` in journal | Another process holds LevelDB — check `pgrep -af nyx-kt-query` and `ss -tlnp \| grep 8089`; v1 units that are still enabled must be disabled |
| Service failed with `read config /etc/nyx/kt-v2/config.yaml` | Bootstrap failed, or permissions/files are wrong (`ls -l /etc/nyx/kt-v2`) |
| `read-only file system` | `db.file`/`-snapshot-dir` outside the unit's `ReadWritePaths` (`ProtectSystem=strict`) |
| Clients fall into TOFU | `KT_QUERY_URL` is empty or still points at v1, or the service is dead — check `nyx_kt_queries_total{result="disabled"}` |
| Snapshot alert fires | `KT_SNAPSHOT_DIR` (server) ≠ `NYX_KT_V2_SNAPSHOT_DIR` (unit), no archive exists yet, or R2 credentials are missing |
| `distinguished` does not advance | `api.distinguished` is empty in the config YAML (the unit does not pass `-distinguished`); check `[kt-query-v2]` in the log at startup |
| Alert `NyxKtQueryDown` fires | The log process is dead or disconnected. Registration **still** works (fail-open), so the application shows no errors — check `systemctl status nyx-kt-query-v2`, `NYX_KT_V2_METRICS_ADDR`, and `curl -s 127.0.0.1:9468/metrics` |
| Alert `NyxKtQuerySnapshotStalled` fires | Local snapshots have not been created for >48 hours even though `NYX_KT_V2_SNAPSHOT_DIR` is set — check disk space and `snapshot` in the journal (archives are created by the same process, so restarting too often also prevents them) |

## `nyx-ohttp-relay` (separate OHTTP relay process)

Not a KT service, but installed the same way. It needs `OHTTP_GATEWAY_TARGET`
(loopback). See `nyx-ohttp-relay.env.example` and `docs/10` §10.18. This process
holds no DB, Redis, or locks; if its `EnvironmentFile` starts to contain
`DATABASE_URL`/`JWT_SECRET`, the responsibility is in the wrong place. Status:
`curl -fsS http://127.0.0.1:4100/healthz`.

## `nyx-preview-egress` + `nyx-ohttp-relay-preview` (anonymous link-preview egress)

Separate host `egress` (`10.44.0.8`): `nyx-preview-egress` owns the preview
gateway keys and fetches target sites; `nyx-ohttp-relay-preview` on `edge`
(`127.0.0.1:4110`) forwards opaque envelopes to it. Neither unit needs
`DATABASE_URL`/Redis/`JWT_SECRET`. Full install and key generation: docs/10
§10.25, `nyx-preview-egress.env.example`, and
`nyx-ohttp-relay-preview.env.example`. Status:
`curl -fsS http://127.0.0.1:4110/healthz` on edge and
`curl -fsS http://10.44.0.8:4200/healthz` from edge.

## Which is still not automatic (honestly)

- KT archive recovery exercise **from R2** is still a manual step (§10.13). The
  available drill (`scripts/kt-v2-restore-drill.sh`, CI job `kt-recovery-v2`) uses
  a **locally** created snapshot from `nyx-kt-query-v2`; object download from R2
  is not included. `--bundle` mode (a real `.age` bundle) is prepared for
  operators but has never been executed (`docs/39` §39.5c).
- Auditor on another machine/operator: the protocol is the same, but the second
  installation has not been executed yet (`docs/34` §34.6).
- **Central Prometheus + Alertmanager + Grafana** already have units in this
  directory (`nyx-prometheus-central`, `nyx-alertmanager`, `nyx-ntfy-relay`,
  `nyx-grafana`), but installation is still manual and has never been run on
  real ops hosts (§10.12). Coturn is also still owned by ops.
- **WireGuard/nftables:** config per host is generated by `scripts/mesh/gen.sh`
  (inventory `scripts/mesh/hosts.tsv` + links `scripts/mesh/links.tsv`, output
  `build/mesh/<host>/`), but still installed manually by ops — there are no
  systemd units and nothing else enforces the mesh address `10.44.0.0/24` at boot.
