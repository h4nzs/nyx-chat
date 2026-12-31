# `ops/systemd/` — unmanaged prod process `deploy.yml`

Services that **should not** live in cluster `nyx-api` are installed as units
systemd. This repo ships its units, so binary updates are no longer manual.

| File | Goals |
|---|---|
| `nyx-kt-query-v2.service` | Systemd units for **KT v2 log** (ML-DSA, LevelDB owner) |
| `nyx-kt-query-v2.env.example` | Template `EnvironmentFile` log v2 (port 8089/8088/8087, snapshot v2) |
| `nyx-kt-auditor-v2.service` | Systemd units for **auditor v2** (ML-DSA, mode 3) |
| `nyx-kt-auditor-v2.env.example` | Template `EnvironmentFile` auditor v2 |
| `nyx-kt-auditor-java-v2.service` | Systemd unit for the **Java fork** of the auditor (own host `auditor-java`, AGPL-3.0 fork of upstream Signal Java auditor, NOTICE §4) |
| `nyx-kt-auditor-java-v2.env.example` | Template `EnvironmentFile` Java auditor v2 |
| `nyx-kt-query-v2` / `nyx-kt-auditor-v2` / `nyx-kt-v2-init` (binary) | Binary v2 + bootstrap tool; built CI and shipped `deploy.yml` |
| `nyx-prometheus-agent.service` | Prometheus **agent** units per multi-host host: scrape loopback that host → remote-write to central Prometheus on `pir-b-ops` via WireGuard; label `host` coming from target_sd_file (docs/10 §10.1.2) |
| `nyx-prometheus-central.service` | **Central Prometheus** unit in `pir-b-ops`: receiver remote-write + evaluation `alerts.yml`, loopback `:9090` (`ops/prometheus/central.yml`) |
| `nyx-alertmanager.service` | Alertmanager unit on `pir-b-ops`, loopback `:9093`, secret free config `ops/alertmanager/alertmanager.yml` |
| `nyx-ntfy-relay.service` | Alertmanager relay unit → ntfy on `pir-b-ops`, loopback `:9095`; topic in `/etc/nyx/alertmanager/ntfy-relay.env` (0600) |
| `nyx-grafana.service` | Grafana unit on `pir-b-ops`, loopback `:3001`, datasource + dashboard provisioned from `ops/grafana/` |
| `user/nyx-ohttp-relay.service` | **user** unit (`systemctl --user`) for selfhost `~/nyx-selfhost`: separate process OHTTP relay (docs/10 §10.18) |
| `user/nyx-pir@.service` | Unit **user** template for selfhost: two PIR sidecars (`nyx-pir@a` :9470, `nyx-pir@b` :9471; `PIR_ROLE=%i`, docs/10 §10.19, docs/42 §42.8) |

`nyx-api` and `nyx-sidecar` **fixed at pm2** (managed `deploy.yml`); don't
created systemd units for both. The only ones that move to systemd are processes
have their own lifecycle or may not participate `pm2 restart`: log/auditor KT,
OHTTP relay, PIR sidecar, and metric agent.

Unit map to tier 5-host (`docs/10` §10.1.1):

| Host | Units/processes |
|---|---|
| `core` | pm2 `nyx-api` + nginx; agent Prometheus |
| `edge` | pm2 or systemd `nyx-sidecar`, `nyx-ohttp-relay`, `nyx-ohttp-relay-preview`, coturn; agent Prometheus |
| `egress` | systemd `nyx-preview-egress` (link-preview OHTTP gateway + outbound fetcher); no DB/Redis; agent Prometheus |
| `kt` | `nyx-kt-query-v2`; agent Prometheus |
| `pir-a` | `nyx-pir@a`; agent Prometheus |
| `pir-b-ops` | `nyx-pir@b`, `nyx-kt-auditor-v2`, central Prometheus + Alertmanager + Grafana; Prometheus agent |
| `auditor-java` | `nyx-kt-auditor-java-v2` (Java fork, separate JVM + state protobuf; loopback Prometheus `:9469`); agent Prometheus |

First install of the Java auditor host (`auditor-java`, `10.44.0.7`) is manual
(`deploy.yml` ships the log and Go auditor on the single VPS target, not this
unit): install a JDK 21+ runtime, run `server/kt-auditor-java-v2/build.sh`, copy
the shaded jar to `/opt/nyx/kt-auditor-java-v2/kt-auditor-java-v2.jar`, install
`nyx-kt-auditor-java-v2.service` + its env file `/etc/nyx/kt-v2/nyx-kt-auditor-java.env`
(seed file mode 0600, state directory `/var/lib/nyx/kt-auditor-java-v2`), register
the public key on the `kt` host (`nyx-kt-v2-init -second-auditor-name ...` or the
existing config's `api.auditors`), install `nyx-prometheus-agent` with
`/etc/prometheus/file_sd/nyx-kt-auditor-java-v2.json` pointing at `127.0.0.1:9469`
with `host: auditor-java`, then `systemctl enable --now nyx-kt-auditor-java-v2 nyx-prometheus-agent`.
The Java process exposes the same `nyx_kt_auditor_*` metrics as the Go auditor.

### Ops host (`pir-b-ops`): central Prometheus, Alertmanager, Grafana

The four system units in this directory cover the host ops observability stack.
The agent per host (above) still does the scraping; the unit below only accepts
remote-write, evaluate rules, send notifications, and display
dashboards. All listeners **loopback** — `9090`, `9093`, `9095`, `3001` opened
via tunnel/SSH, never via nftables (`docs/10` §10.1.1 only
allow `9090` from the WG agent address).

| Units | Config (from repo, don't edit on server) | Data/state |
|---|---|---|
| `nyx-prometheus-central` | `ops/prometheus/central.yml` + `alerts.yml` → `/etc/prometheus/` | `/var/lib/prometheus` (`StateDirectory`) |
| `nyx-alertmanager` | `ops/alertmanager/alertmanager.yml` → `/etc/alertmanager/` | `/var/lib/alertmanager` |
| `nyx-ntfy-relay` | `ops/alertmanager/ntfy-relay.mjs` → `/opt/nyx/ops/alertmanager/`; topic in `/etc/nyx/alertmanager/ntfy-relay.env` (0600) | — |
| `nyx-grafana` | `ops/grafana/ops-host/grafana.ini` → `/etc/grafana/`; datasource `ops/grafana/provisioning/datasources/prometheus.yml`; provider `ops/grafana/ops-host/dashboards.yml`; dashboard `ops/grafana/dashboards/nyx-overview.json` | `/var/lib/grafana` |

Install sequence (once per host; requires `prometheus`, `alertmanager`, Node.js, and
Grafana on `/usr/share/grafana`):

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

# 4. Unit
install -m 644 ops/systemd/nyx-prometheus-central.service \
               ops/systemd/nyx-alertmanager.service \
               ops/systemd/nyx-ntfy-relay.service \
               ops/systemd/nyx-grafana.service /etc/systemd/system/
systemctl disable --now grafana-server 2>/dev/null || true   # package unit, port clash
systemctl daemon-reload
systemctl enable --now nyx-prometheus-central nyx-alertmanager nyx-ntfy-relay nyx-grafana
```

Verification (which is proven: the series really **comes** from the agent, not just
live process):

```bash
curl -s 127.0.0.1:9090/-/ready                        # "Prometheus Server is Ready."
curl -s 127.0.0.1:9090/api/v1/alertmanagers           # activeAlertmanagers is not empty
# The seven monitored hosts should appear as seven different `host` values once the
# agent is installed on auditor-java. If not enough, check the host's agent or remote_write rejection
# (404 = receiver is not active).
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=count by (host) (up{job="node"})'
curl -s 127.0.0.1:9090/api/v1/rules | grep -o '"name":"nyx[^"]*"' | wc -l   # number of rules
curl -s 127.0.0.1:9093/-/ready                        # "Alertmanager is Ready."
curl -s 127.0.0.1:9095/                                # relay on (not 502)
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" 127.0.0.1:3001/api/health
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" \
  127.0.0.1:3001/api/datasources/uid/prometheus/health   # "Successfully queried…"
```

Honest limitations: **WG agent address has not been permitted by anyone other than the list
in `docs/10` §10.1.2** — adding host means updating nftables host ops
and `agent.yml` (address `10.44.0.5:9090`). All the units above have never been
run on real ops host (no second host on development machine); which
checked only unit syntax (`systemd-analyze verify`), config
Prometheus, and YAML provisioning.

> **KT log v1 is retired (2026-10-28).** Units `nyx-kt-query.service` and
> `nyx-kt-auditor.service` removed from co-author v1 repo (`docs/38`).
> `deploy.yml` turns off + deletes v1 unit which is still `enabled` on VPS;
> LevelDB v1 was left on disk (archive/rollback operator, docs/39).

Which is **automatic** since this unit is in the repo (`.github/workflows/deploy.yml`, docs/10 §10.3):
build binary from vendor → enter `nyx-deploy.zip` → copied to
`/root/nyx-app/server/kt-query/` (+ units refreshed to `/etc/systemd/system/`) →
`systemctl restart nyx-kt-query-v2` then `nyx-kt-auditor-v2` **if the unit has
`enabled`** (the order is important: the auditor calls `TreeSize`/`Audit`/`SetAuditorHead`
to the log service). Before restart, the old binary is saved as
`nyx-kt-query-v2.prev` for fast rollback.

The first installation of v2 is also automatic if `/etc/nyx/kt-v2/config.yaml` does not already exist:
`nyx-kt-v2-init` creates ML-DSA config + key **on VPS** (never goes through CI),
then the two units `enable` and `KT_V2_SERVER_URL=http://127.0.0.1:8088` are added
to `/root/nyx-app/.env` if it doesn't already exist. `KT_QUERY_URL` **not** changed deploy.

Why systemd and not pm2: this service holds a **LevelDB flock** — it must be one
process. Two processes at once (e.g. one in pm2 + one in systemd) die with
`resource temporarily unavailable`. It also has its own lifecycle: `pm2 restart nyx-api` should not disconnect KT read services.

## Bootstrap v2 (made by `nyx-kt-v2-init`)

- `config.yaml` (seed signing ML-DSA 32 byte, prefix/opening 32 bytes, the entry
`api.auditors` contains the auditor's ML-DSA-65 public key, `distinguished: 1m`,
  `db.file=/var/lib/nyx/kt-v2/tree.db`);
- auditor seed file at path `NYX_KT_V2_AUDITOR_KEY_FILE`;
- `0700` directory for config, DB, snapshot, and state auditor.

```bash
# Status after deploy (all loopbacks):
curl -s 127.0.0.1:8089/healthz
systemctl status nyx-kt-query-v2 nyx-kt-auditor-v2 --no-pager
journalctl -u nyx-kt-query-v2 -n 30 --no-pager
curl -s 127.0.0.1:9468/metrics | grep -E '^nyx_kt_query_(tree_size|writes)'
curl -s 127.0.0.1:9469/metrics | grep -E '^nyx_kt_auditor_'
```

**Don't** run `nyx-kt-v2-init -force` on logs that already contain evidence:
it replaces the log identity and all old evidence becomes unverified.
Subsequent deployments never overwrite existing config/keys.

## NYX server side (`/root/nyx-app/.env`, docs/10 §10.6)

```bash
KT_V2_SERVER_URL=http://127.0.0.1:8088   # = NYX_KT_V2_WRITE_ADDR (write)
KT_QUERY_URL=http://127.0.0.1:8089       # = NYX_KT_V2_QUERY_ADDR (read)
KT_SNAPSHOT_DIR=/var/lib/nyx/kt-v2-snapshots  # = NYX_KT_V2_SNAPSHOT_DIR
pm2 restart nyx-api
```

`KT_SERVER_URL` is no longer read: if it is still on `.env`, boot writes one
warning and ignore it. The client only receives config `abiVersion: 2`, so
`KT_QUERY_URL` which still points to v1 service will make all KT verdicts
`unavailable` (visible), not secretly verified.

```bash
# Proof that the server side has used KT (not fallen into TOFU):
curl -s 127.0.0.1:9464/metrics | grep '^nyx_kt_queries_total'
curl -s https://api.nyx.example/health   # liveness probe remains green

# KT's own process log evidence exposes metrics (job scrape `nyx-kt-query-v2`):
curl -s 127.0.0.1:9468/metrics | grep -E '^nyx_kt_query_(tree_size|distinguished_timestamp)'
```

No ports need to be opened on the firewall: all loopback listeners (docs/10 §10.9).

## Third party auditor (mode 3)

Running log **mode 1** (`ContactMonitoring`) while `api.auditors` is empty: proof
contains the auditor's signature byte, but zero auditor head means none check it
(`docs/34` §34.5). Adding entry `api.auditors` turns on mode 3 — and from then on the
client **requires** the head auditor: until the first auditor sends `SetAuditorHead`,
client verification failed with `auditor tree head not provided even though auditing is required`. Therefore the order is: prepare the auditor first, just activate mode 3.

`nyx-kt-v2-init` has created an auditor seed + entry `api.auditors` for one name
(default to `-auditor-name`). Verification:

```bash
systemctl status nyx-kt-auditor-v2 --no-pager
journalctl -u nyx-kt-auditor-v2 -n 50 --no-pager   # search for "tree head SENT treeSize=..."
/root/nyx-app/server/kt-query/nyx-kt-auditor-v2 \
  -name <name> -key-file /etc/nyx/kt-v2/auditor.key -check
```

Operational notes:

- Auditors can be turned off without turning off the log: old evidence is still served, only tokens
  new hand that stops. The client rejects head auditors older than **7
  day** (`timeAuditorMaxBehind` upstream), so don't put a signature beat
  longer than 24 hours (`NYX_KT_V2_AUDITOR_SIGNATURE_INTERVAL`).
- When the auditor finds inconsistencies, he stops signing (log
`INCONSISTENT — tree head not sent`) and **doesn't** save state;
  restarting doesn't make it skip past the failed update.
- State auditor is in `NYX_KT_V2_AUDITOR_STATE_FILE` (default
`/var/lib/nyx/kt-auditor-v2/state.json`, mode 0600, signed). Delete it = auditor
re-audits from position 0, not a disaster, but he loses the last position he had
signed.
- Auditors on the same host prove **historical consistency**, not independence
  organisasi (`docs/38` §38.3).

## Upgrade & rollback

- **Binary:** automatically every push to `main` (§10.3). If the unit is already `enabled`,
  deploy restarts and verifies `systemctl is-active`; if it fails, deploy
  stopped with red status (KT log dead = new identity key not audited).
- **Unit:** is also copied from the repo when deploying. Unit changes in repo due
  it applies to the next deploy — don't edit it only on VPS.
- **Fast rollback:** `/root/nyx-app/server/kt-query/nyx-kt-query-v2.prev` is binary
  from previous deploy; `install -m 755 nyx-kt-query-v2.prev nyx-kt-query-v2 && systemctl restart nyx-kt-query-v2`. Rollback to **log v1** is no longer an option
  env: client rejected ABI 1 and writer v1 was removed — it needs a redeploy commit
  previously (`docs/38` §38.2).
- **Config/keys are never touched by deploy** — that's the only part that isn't
  can be restored automatically.

## If you have problems

| Symptom | Most common cause |
|---|---|
| `resource temporarily unavailable` in journal | There is another process holding LevelDB — checks `pgrep -af nyx-kt-query` and `ss -tlnp \| grep 8089`; v1 units that are still on must be turned off |
| Service failed with `read config /etc/nyx/kt-v2/config.yaml` | Bootstrap is not working, or permissions/files are incorrect (`ls -l /etc/nyx/kt-v2`) |
| `read-only file system` | `db.file`/`-snapshot-dir` outside `ReadWritePaths` unit (`ProtectSystem=strict`) |
| Clients fall into TOFU | `KT_QUERY_URL` is empty/still pointing to v1, or the service is dead — check `nyx_kt_queries_total{result="disabled"}` |
| Snapshot alert lights up | `KT_SNAPSHOT_DIR` (server) ≠ `NYX_KT_V2_SNAPSHOT_DIR` (unit), archive has never been created, or R2 credentials |
| `distinguished` does not advance | `api.distinguished` is empty in config YAML (unit does not pass `-distinguished`); check log `[kt-query-v2]` at start |
| Alert `NyxKtQueryDown` lights up | The log process is dead/disconnected. Registration **still** works (fail-open), so there are no errors in the application — check `systemctl status nyx-kt-query-v2`, `NYX_KT_V2_METRICS_ADDR`, and `curl -s 127.0.0.1:9468/metrics` |
| Alert `NyxKtQuerySnapshotStalled` lights up | Local snapshots are not created >48 hours even though `NYX_KT_V2_SNAPSHOT_DIR` is filled — check disk space + log `snapshot` in journal (archives are created by the same process, so restarting too often also closes the path) |

## `nyx-ohttp-relay` (separate process OHTTP relay)

Not KT service, but installed with the same pattern and need
`OHTTP_GATEWAY_TARGET` (loopback). See `nyx-ohttp-relay.env.example` and
`docs/10` §10.18. This process doesn't hold any DB/Redis/locks; if
The EnvironmentFile starts to contain `DATABASE_URL`/`JWT_SECRET`, there are responsibilities
which is in the wrong place. Status: `curl -fsS http://127.0.0.1:4100/healthz`.

## `nyx-preview-egress` + `nyx-ohttp-relay-preview` (anonymous link-preview egress)

Separate host `egress` (`10.44.0.8`): `nyx-preview-egress` owns the preview
gateway keys and fetches target sites; `nyx-ohttp-relay-preview` on `edge`
(`127.0.0.1:4110`) forwards opaque envelopes to it. Neither unit needs
DATABASE_URL/Redis/JWT_SECRET. Full install and key generation: docs/10 §10.25,
`nyx-preview-egress.env.example` and `nyx-ohttp-relay-preview.env.example`.
Status: `curl -fsS http://127.0.0.1:4110/healthz` on edge and
`curl -fsS http://10.44.0.8:4200/healthz` from edge.

## Which is still not automatic (honestly)

- KT archive recovery exercise **from R2** is still a manual step (§10.13). Drill
  currently available (`scripts/kt-v2-restore-drill.sh`, job CI `kt-recovery-v2`)
  uses **local** created snapshot `nyx-kt-query-v2`; object download from R2
  not included. `--bundle` mode (real `.age` bundle) is prepared for operators
  but has never been executed (`docs/39` §39.5c).
- Auditor on another machine/operator: protocol is the same, but second install not yet
executed (`docs/34` §34.6).
- **Prometheus central + Alertmanager + Grafana** already have units in this directory
  (`nyx-prometheus-central`, `nyx-alertmanager`, `nyx-ntfy-relay`, `nyx-grafana`), but
  the installation is still manual and has never been run in real ops hosts (§10.12).
  Coturn is also still owner ops. - WireGuard/nftables: config per host generated
  `scripts/mesh/gen.sh` (inventory `scripts/mesh/hosts.tsv` + link
  `scripts/mesh/links.tsv`, output `build/mesh/<host>/`), but still installed manually
  by owner ops — no systemd units and nothing else enforces mesh address
  `10.44.0.0/24` on boot.
