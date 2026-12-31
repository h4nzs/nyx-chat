# `deploy/sim` — full simulation environment (staging-like) on a single host

This stack powers **all** NYX services with the same topology as
deployment: web (Vite dev or production bundle, see *Web mode* below) on
behind nginx, the API, and the **WSS relay (`nyx-relay`)
separate process, three OHTTP relays (one common path + one per share PIR), a
separate preview OHTTP relay on edge, and an isolated preview egress host
(`egress`) for anonymous link previews (§10.25)**,
sidecar WebTransport (QUIC/UDP), two XOR-PIR sidecars, the KT v2 log + auditor,
Postgres, Redis, and coturn. API
run with `WSS_GATEWAY=relay`, so `/socket.io` actually goes through
container `relay` — not coincidentally still API served. This is intentionally more advanced
from default prod (`WSS_GATEWAY=api`): stack tests **target cutover**, and
rollback prod can still return to the in-API gateway without redeploying. The goal:
E2E Playwright and manual testing using the application
real, not a dev server with half the services turned off.

```bash
bash scripts/sim/up.sh        # build + power on, print URL
bash scripts/sim/smoke.sh     # check each service + network isolation
bash scripts/sim/down.sh      # stop (volume maintained)
bash scripts/sim/e2e.sh       # Playwright is full against the stack
```

Application: <http://localhost:8080> (same-origin API in `/api`).

If you call compose yourself (not via script), it is **required** to include
`--env-file .sim/env`:

```bash
docker compose -f docker-compose.yml --env-file .sim/env ps
```

Without it `${SIM_*}` falls to compose's default `not-for-prod`: JWT sidecar
≠ JWT API, WebTransport cert hash is empty, missing PIR manifest key, and token
PIR admin is different. The stack remains "alive", but WebTransport/PIR silently turns off.

Split-origin profile (mimicking `app.*` / `api.*` production, docs/10 §10.20):

```bash
SIM_SPLIT_ORIGIN=1 bash scripts/sim/up.sh   # app.localhost:8080, api.localhost:8081
SIM_SPLIT_ORIGIN=1 bash scripts/sim/smoke.sh
```

In that profile the application origin **doesn't** serve `/api` (404); absolute API,
CORS, `COOKIE_DOMAIN=localhost`, and socket.io to origin API (nginx → `relay`)
get tested. The E2E suite remains same-origin (`localhost:8080`) because of its global setup
use that port.

## Mode web: `dev` vs `prod`

One service `web`, two images, selected via `SIM_WEB_MODE`:

```bash
bash scripts/sim/up.sh                      # dev (default): Vite dev server
SIM_WEB_MODE=prod bash scripts/sim/up.sh    # prod: vite build + nginx statis
```

| Fashion | Image | Contents | For |
|---|---|---|---|
| `dev` (default) | `nyx-sim-web:dev` | Vite dev server, `/src/...` can be imported | `scripts/sim/e2e.sh`, fast debug |
| `prod` | `nyx-sim-web:prod` | `vite build` (minify/tree-shake), service worker, served nginx | manual test like real users |

Image `prod` uses Alpine nginx + `nginx-mod-http-brotli` so that `.br`
emitted `vite-plugin-compression2` is served (`brotli_static`), not compressed
dynamic reset by `edge` — ~25% smaller JS entries. Official image
`nginx:alpine` does not have that module.

Both listen to port `5173` on the Compose network, so `nginx` `edge`
keeps shooting `web:5173` without knowing which mode is active. The image name is different
per mode so that changing modes does not overwrite other images.

In `prod` mode all `VITE_*` **burned during build** (build arg from
`docker-compose.yml`); `SIM_TRANSPORT_CERT_HASH` is already available as `up.sh`
calculate the certificate pin before `build web`. Consequences to keep in mind:

- E2E suite **cannot** use prod mode — spec imports `/src/...`;
  `scripts/sim/e2e.sh` always forces `SIM_WEB_MODE=dev`;
- service workers from build prod can serve assets long after you
  change mode/code. Perform a hard reload or *Clear site data* on
  DevTools when moving from prod to dev (and vice versa);
- **browser state is bound to the account, not to the stack.** Vault SQLite/IndexedDB
  sealed with account `masterSeed`. If the stack is rebuilt (DB is empty)
  or you change mode/account on the same origin, the old line won't work
decrypted (`Cannot open the SQLite database`, `ciphertext cannot be decrypted using that key`) and the pre-key bundle failed to upload. Before
  register a new account, delete site data `localhost:8080` (IndexedDB, OPFS,
  localStorage, sessionStorage, service worker, cookie) or use
  clean profile/incognito.

## Host-group (mirip tier 5-host + `core-b` + `auditor-java`)

Each service is labeled `nyx.host` which states its role in the host
`docs/10` §10.1.1. `smoke.sh` checks that label, so the "auditor's limit is not in
host log", "Go auditor ≠ Java auditor host/key", and "PIR A ≠ PIR B" cannot
disappear silently when compose is changed.

| `nyx.host` | Service |
|---|---|
| `core` | postgres (primary), pgbouncer + exporter, redis (master), redis-ha (HAProxy), sentinel-a, migrate, server (API), relay (WSS `:4001`), web, edge (nginx) |
| `core-b` | postgres-b (streaming standby), redis-b (Redis replica), sentinel-b, server-b (second API) |
| `edge` | sidecar WebTransport, ohttp-relay, ohttp-relay-a, coturn |
| `kt` | kt-init, kt-query (log KT + snapshot), sentinel-c (odd quorum member outside the two DB hosts) |
| `pir-a` | pir-a |
| `pir-b-ops` | pir-b, kt-auditor (Go), ohttp-relay-b |
| `auditor-java` | kt-auditor-java (forked upstream Java auditor, own key volume + state) |

Everything remains one Docker machine; label + assertion that makes the separation real
for testing purposes. What's really separated in this stack: both auditors don't
mount `ktdata` (only their own `ktauditor*-key` volume + state), the Java auditor
runs in a separate container with its own state format (`state.pb`), and PIR A/B
uses a volume per shard. `smoke.sh` also runs `nyx-kt-client-v2` (port of upstream
`cmd/kt-client`) and waits until **both** auditors have a stored, accepted tree head.

[B2/docs/44 §44.15] `core-b` is the sixth host (the Java auditor `auditor-java` is the seventh, above). The sim stores the shape — a
CSV standby (`postgres-b`, built once with `pg_basebackup`), a local transaction
pool (`pgbouncer`), and a second API process (`server-b`). `edge` load-balances
`/api` and `/health` across `server` and `server-b`; the first
request gets a `nyx_sim_backend` cookie and later requests stay on that API
(sticky). Docker makes all host traffic look like one gateway IP, so the initial
choice is a deterministic split of IP + User-Agent rather than `ip_hash`;
production nginx/Cloudflare can use real client IPs. `/socket.io` still goes to
the single `relay` process, matching the current production WSS gateway. The sim
does **not** run Patroni/etcd: the real failover semantics are proved by
`scripts/ha/postgres-failover-drill.sh`, PITR by
`scripts/ha/postgres-pitr-drill.sh`, and repository restore by
`scripts/ha/pgbackrest-restore-drill.sh`. Those three plus the Redis drill run
weekly in `.github/workflows/drills.yml`.

Redis has its own HA path because Patroni does not manage it: `redis-b` is a
replica on `core-b`, `sentinel-a/b/c` sit on `core`/`core-b`/`kt` with quorum 2,
and `redis-ha` (HAProxy) forwards only to the node that answers `role:master`.
The app uses `REDIS_URL=redis://redis-ha:6379`, so a master death changes the
route, not the configuration. `smoke.sh` asserts
`pg_is_in_recovery()`, WAL receiver `streaming`, PgBouncer readiness,
`pgbouncer-exporter`, both sticky backends, `server-b /health`, and both
`nyx.host=core-b` labels.

## Created `up.sh`

| Artifacts | Location | Notes |
|---|---|---|
| Random secret | `.sim/env` (0600, gitignored) | DB, JWT/CSRF/CHAT, pepper, internal token OHTTP/PIR, TURN; missing keys from old env autocomplete without replacing already used values ​​|
| VAPID Key | `.sim/env` | created once for server + `VITE_VAPID_PUBLIC_KEY`; push remains disabled in dev build |
| OHTTP gateway key | `.sim/env` | P-256 **and** X-Wing (hybrid), built once; rotation = delete row `OHTTP_*` then `up.sh` |
| PIR manifest key | `.sim/pir-keys/{a,b}.key` + `.sim/env` | ML-DSA-65 deterministic per role (`a` and `b` use different keys) |
| WebTransport Certificate | volume `sidecar-certs` | Self-signed, hash pinned to build web |
| Config + KT v2 key | volume `ktdata` | Created `nyx-kt-v2-init`; **never** ever went through CI |

First build a few minutes (Rust sidecar + PIR, Go KT, Node, Vite). Next using
layer cache.

Two things that make the first build resistant to bad networks (don't remove them):

- `pnpm install` in `Dockerfile.node` / `Dockerfile.web.{dev,prod}` wear
  `--trust-lockfile`. Without that pnpm reverifies the policy
  supply-chain for ~1400 lockfile entries by shooting registry metadata
  one by one; on a slow network this ends
  `ERR_PNPM_MINIMUM_RELEASEAGE_VIOLATION` after dozens of minutes despite lockfile
  valid. Lockfile has been verified `pnpm install` on host/CI.
- The pnpm store is in the sixth shared BuildKit cache mount (`id=pnpm-store`).
  service Node, so the tarball is downloaded once and persists between builds
  (`docker builder prune` deleted it).


## Port

| Ports | Services | Exposure |
|---|---|---|
| 8080/tcp | nginx: web + `/api` + `/socket.io` + `/api/ohttp/relay{,a,b}` | host |
| 8081/tcp | nginx API-only (profile `SIM_SPLIT_ORIGIN=1`): `/api`, `/socket.io`, `/health`, `/api/ohttp/relay{,a,b}` | host (split profile only) |
| 33333/udp | sidecar WebTransport | host |
| 3478/udp + 49160–49200/udp | coturn | host (`network_mode: host`) |
| 55432/tcp, 56379/tcp | Postgres/Redis | **only** E2E override, loopback |
| 19464/tcp | exporter metrics API (`/metrics`) | **only** E2E override, loopback |

Postgres, Redis, PIR, KT, WSS relay, and all three OHTTP relays never
published to the host on a regular `up.sh`. The client reaches the WSS relay via nginx
`/socket.io`; ports `4001`/`4100` live only on the Compose network.

## Network limits

- `edge` — web, API, relay WSS, general/A/B OHTTP relays, sidecar, coturn (ingress nginx).
- `appnet` (internal) — API ↔ relay OHTTP ↔ PIR ↔ KT.
- `data` (internal) — Postgres/Redis; only API, WSS relay, and sidecar.
- `split` (profile `SIM_SPLIT_ORIGIN=1`) — nginx exposes two server blocks:
`app.localhost:8080` (web only, `/api` 404) and `api.localhost:8081`
  (`/api`, `/socket.io`, `/health`, `/api/ohttp/relay{,a,b}`).
- `e2e-publish` (bridge, non-internal) — **only** when overriding E2E; used
  Postgres/Redis. Docker does not publish container ports only
  connected to network `internal: true`, so without this network
  `127.0.0.1:55432`/`56379` never listens even though the compose config is correct.

`smoke.sh` checks that container `web` **cannot** resolve
`postgres`/`redis`. That's a real limit, not just a network name.

## Intentional differences from production

- **Default `web` is Vite dev server, not production bundle.** Suite E2E import source module
  (`await import('/src/lib/…')` inside `page.evaluate`), so `dev` mode runs `vite` and nginx
  only proxies `/` to `web:5173`. consequently `VITE_*` is read at start (not burned), and
  minify/tree-shake is not tested on the stack — it's a chore `vite build` + job `build` in
  CI. For manual testing of bundles production, run `SIM_WEB_MODE=prod bash scripts/sim/up.sh`
  (see *Web mode*); what remains to be tested on the stack is the integration of real
  services: APIs, coturn, WebTransport, OHTTP, PIR, KT, and network isolation.
- **WebTransport certificate is self-signed and pinned.** `dev` reading mode
  `VITE_TRANSPORT_CERT_HASH` on start; `prod` mode burns it as a build
  arg. Without a pin, the browser refuses
  QUIC self-signed. Real production deployments leave this variable empty
  and use a public CA certificate.
- **nginx resolves upstream via Docker DNS** (`resolver 127.0.0.11` +
  variable `proxy_pass`). `docker compose up -d` which is just a remake
  `server`/`web` gives new IP; without this the edge is not regenerated
  shot the old IP and the whole stack looked "API not ready" (502).
- **`NODE_ENV=development` in API.** Page served `http://localhost`;
  cookie `secure` will not be sent. Production selfhost uses TLS at the edge.
- **PIR client is live on E2E** (`SIM_PIR_CLIENT=1`). E2E override changes cron
  dirty from 3 minutes to 5 seconds (`PIR_DIRTY_REFRESH_CRON` in
  `docker-compose.e2e.yml`), and the search helper waits one tick before looking
  for new users. Manual test uses default 3 minutes — wait ≤3 minutes or run
  `docker compose exec server pnpm exec tsx scripts/pir-snapshot.ts`. Both
  shares use different OHTTP relays (`ohttp-relay-a`/`-b`), according to docs/42
  §42.7.
- **No R2, Turnstiles, or payouts.** The lane requires
  third party credentials; the service keeps booting with a warning. Local VAPID
  created `up.sh`, but push remains disabled in dev build (`isPushSupported()`),
  so the new push feature was tested in the production build.
- **One machine, host labels + isolated networks.** KT auditor, PIR B, and share B
  OHTTP relay share label `pir-b-ops`; PIR A and OHTTP relay A are separate;
  `preview-egress` is label `egress` and sits only on `egress` + `preview-edge`
  (API/Redis not attached). That proves volume/mount and network limits, not
  organizational independence — the same operator retains all hosts.
- **Manual split-origin, not gate CI.** Profile `SIM_SPLIT_ORIGIN=1` tests
  CORS/cookie/absolute API URL with Chromium; it does not run the E2E suite
  (which requires one-origin for `global.setup.ts`). `*.localhost` is mapped
  Chromium, not all system resolvers — curl on `smoke.sh` uses headers
  `Host` to not depend on DNS.

## E2E

`scripts/sim/e2e.sh` uses `web/playwright.stack.config.ts`:

- project `chrome` (real WebTransport/QUIC), `workers: 1`;
- no `webServer` — page served Vite dev in container `web`
  (nginx stack proxies `/`); API, coturn, WebTransport, OHTTP, PIR, and KT
  is a real service on the Compose network;
- global setup fixed `web/e2e/global.setup.ts`; Postgres/Redis published
  loopback via `deploy/sim/docker-compose.e2e.yml` because
  `reset-test-env.ts` deliberately rejects non-loopback hosts;
- the spec set is the same as snapshot gate `chrome` (a11y/PIR/storage/opfsApp
  has its own stack), then `verify-required-tests.mjs --project chrome`
executed.
- `ohttp.spec.ts` **actually runs** here, not skip: relay process
  separate, P-256 + X-Wing key, internal token relay → same gateway in
  both processes (`OHTTP_INTERNAL_TOKEN`), and the exporter metrics API are published
  in `127.0.0.1:19464` so that the client counter tag can be read. Because PIR clients
  active, search uses two share relays (`relay-a`/`relay-b`); general relay
  (`/api/ohttp/relay`) is still used by another OHTTP line. If OHTTP dies on the stack
  this, the spec fails (not skip) because `NYX_STACK_BASE_URL` is set.
- `PP_SYNC_REQUIRED=1` is only overridden E2E: gate Privacy Pass is
  stricter product configuration than this build default (docs/45 §45.5.1),
  and `up.sh` used to leave it blank so that manual behavior = behavior
  product. In the harness, `privacyPassSync.spec.ts` proves sync without proof
  rejected 403 `PP_PROOF_REQUIRED` and single use token accepted.
- `OHTTP_TRUSTED_PROXIES` filled Docker network range (`172.16.0.0/12`) in
  this stack: nginx is in the container network, not loopback, so without it
  relay ignores `CF-Connecting-IP` and all clients share one limiter tag.
  Do not use a range this wide on a host without network isolation.
- **`up.sh` waits for every service to be ready**, not just `/health` API: server,
  WSS relay, three OHTTP relays, preview relay/egress, KT query/auditor, PIR A/B, sidecar, web, and
edges. If one fails, the script prints that service's log and exits non-zero,
  so a half-life stack no longer looks like success.

The PIR spec is still tested on a separate job (`test:e2e:pir`) because it requires a snapshot
which is built in the middle of the spec. This stack verifies the PIR at the service level
(`smoke.sh` + internal cron job), not via UI.

## CI

Job `e2e-stack` in `.github/workflows/ci.yml` executes `scripts/sim/e2e.sh`
in the Linux runner: Docker Compose builds the entire image, fires up the stack, then
Playwright runs on the host against `http://localhost:8080`.
