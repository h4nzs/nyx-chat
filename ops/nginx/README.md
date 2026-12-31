# `ops/nginx` — nginx config that joins the repo

`nyx.conf` is the **source of truth** for NYX reverse proxy site config. In
selfhost machine it becomes `~/nyx-selfhost/nginx/nyx.conf`; `nginx/nginx.conf`
(master: worker/pid/log path) remains local because the path is host-specific and
never copied. Don't edit the copy on the machine — the changes are there
disappeared on the next sync and was never seen in the review.

## What's here

| Section | Notes |
|---|---|
| `set_real_ip_from` + `real_ip_header CF-Connecting-IP` | All traffic comes through Cloudflare. Without this block `$remote_addr` is a CF edge IP and `X-Forwarded-For` is built on spoofable inputs. **CF range changed** — check https://www.cloudflare.com/ips/ before deploy. |
| Double-sided CSP | Marketing is looser; application **without** `unsafe-eval` (zod jitless, WASM via `wasm-unsafe-eval`). Don't add `unsafe-eval` back. |
| `location = /api/ohttp/preview/{config,relay}` | Preview egress config + dedicated preview relay (`preview-egress:4200`, `ohttp-relay-preview:4110`; selfhost transforms to `127.0.0.1`). Cookies stripped; docs/10 §10.25. |
| `location = /api/ohttp/relay` | [docs/37 §37.4 P7] Forwards to separate OHTTP relay. In the repo it says `ohttp-relay:4100` (Docker); profile `selfhost` in the sync script changes it to `127.0.0.1:4100`. **Exact match** so that the prefix `/api` is not swallowed. The relay intentionally does not receive `X-Forwarded-For`/`X-Real-IP`. |
| `location /api` | Proxy to API: `server:4000` in repo (Docker), `127.0.0.1:4000` after profile `selfhost` transformed. |
| `brotli_static on` (application block) | `web/dist` carries `.br` from `vite-plugin-compression2`; nginx serves it as is (~25% smaller than dynamic gzip). **Requires module** `brotli_static` on host: `libnginx-mod-http-brotli` (Debian/Ubuntu) or `nginx-mod-http-brotli` (Alpine). Without module `nginx -t` fails `unknown directive "brotli_static"` — install the module first before copying this config. |
| COOP/COEP application | `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` in `location /` app for SQLite OPFS/`SharedArrayBuffer`. Cross-origin assets (R2, Turnstile, Google Fonts) **must** send CORP/CORS; media is served from the R2 public domain, so the bucket side is the only place that needs arranging. |

What **shouldn't** be added to this config: route metrics. Six exporters
(`9464`–`9469`) is loopback only and has no auth; expose it via nginx=
leaks topology and traffic rate (docs/10 §10.12).

## Synchronization

```bash
# dry-run (doesn't write anything)
SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh

# write the copy + reload hint
SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh --apply

# verification (exit 1 if drift)
SELFHOST_DIR=~/nyx-selfhost bash scripts/sync-selfhost.sh --check
```

Two profiles:

- `selfhost` (default): change `/var/www/nyx-*` → `@NYX_REPO@/*/dist`,
  `server:4000`/`ohttp-relay:4100` → `127.0.0.1`, merender placeholder path,
then sync `ops/systemd/user/*`, nginx master, Grafana, Alertmanager,
  and dashboard → `{SELFHOST}/`.
- `docker`: copies as is + `docker-compose.yml` + system unit.

Secrets (`.env`, KT key, certificate) are **not** synchronized.

## After changing the config

```bash
sudo cp /root/nyx-selfhost/nginx/nginx.conf /etc/nginx/nginx.conf
sudo nginx -t
sudo systemctl reload nginx
```

If the change touches `/api/ohttp/relay`: make sure the service relay is on
(`curl -fsS http://127.0.0.1:4100/healthz`) and `OHTTP_RELAY_EXTERNAL=1` already
set in the API environment.
