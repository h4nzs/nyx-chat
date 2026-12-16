# NYX self-hosted (this machine)

This deployment uses **systemd user units**. PM2 is not used.

- Code + configuration: repo `nyx-chat` (this folder).
- State runtime: `~/nyx-selfhost` (KT v2, Grafana, Prometheus, env, certificates).
- Secrets and data **don't** enter git.

## Prerequisites

- Arch Linux, users with active linger.
- System packages: `postgresql`, `valkey`, `cloudflared`, `nginx`, `nodejs`, `pnpm`, `rust`, `go`, `age`, `rclone`.
- `age` and `rclone` can be installed user-locally on `~/.local/bin` if you don't want sudo.

## Instal / update

```bash
git clone git@github.com:h4nzs/nyx-chat.git ~/nyx-chat
cd ~/nyx-chat
bash deploy/selfhost/scripts/install-user.sh
bash deploy/selfhost/scripts/verify-boot.sh
```

`install-user.sh` calls `scripts/sync-selfhost.sh --apply` first, then mounts
14 units + `nyx.target` + backup timer. The unit on `~/nyx-selfhost` is a render;
don't edit there.

Code update:

```bash
cd ~/nyx-chat && git pull
bash scripts/sync-selfhost.sh --check   # look at the drift first
bash scripts/sync-selfhost.sh --apply
bash deploy/selfhost/scripts/rebuild.sh --restart
```

## OHTTP relay and `OHTTP_TRUSTED_PROXIES`

Selfhost **doesn't** use Docker: nginx (`nyx-nginx`) and relay
(`nyx-ohttp-relay`) is running on the same host, and nginx is connecting to the relay
in `127.0.0.1:4100` (rendered `sync-selfhost.sh`). Because it's a hop address
direct relay **always loopback**, and correct value for
`OHTTP_TRUSTED_PROXIES` in `~/nyx-selfhost/ohttp/relay.env` (and `server/.env`)
is **blank** — the default is to trust only `127.0.0.1`/`::1`.

| Profile | `OHTTP_TRUSTED_PROXIES` | Reason |
|---|---|---|
| `selfhost` (this machine) | *(blank)* | nginx → relay via loopback |
| `docker` (`SELFHOST_PROFILE=docker`) | `172.16.0.0/12` (or nginx IP) | nginx container → relay via container network |

Don't copy the Docker profile values here: relay then uses the nginx address
container for all clients, and an incorrect `OHTTP_TRUSTED_PROXIES` is worse
than empty — per-client tag missing without error.

Which must be on the nginx side (already brought `ops/nginx/nyx.conf`, don't edit it in
`~/nyx-selfhost`):

- `set_real_ip_from 127.0.0.1; set_real_ip_from ::1;` — cloudflared connects
from loopback (nginx listen `127.0.0.1:3000`), so without this `$remote_addr`
fixed `127.0.0.1` for all visitors;
- `proxy_set_header CF-Connecting-IP $remote_addr;` in the relay block and `/api`
 (audit N10-03) — the value passed is the restoration result of `real_ip`, no
 client submission header.

Check after install/update — `verify-boot.sh` part 9 tests both:

```bash
bash deploy/selfhost/scripts/verify-boot.sh
# manual:
grep -E '^OHTTP_TRUSTED_PROXIES=' ~/nyx-selfhost/ohttp/relay.env   # must be empty
grep -c 'CF-Connecting-IP \$remote_addr' ~/nyx-selfhost/nginx/nyx.conf  # ≥ 4
journalctl --user -u nyx-ohttp-relay -n 5 --no-pager              # no trust proxy warning
```

Symptoms if false: all OHTTP users share one rate-limit bucket (429
bulk when multiple clients verify contacts) and
`nyx_ohttp_client_tag_total{status="tagged"}` barely went up despite traffic
the relay runs.

## Backup

RPO 24 hours, RTO 4 hours (see `docs/39-disaster-recovery-runbook.md`).

Just once:

```bash
mkdir -p ~/.local/bin ~/.config/nyx-backup
sudo pacman -S --needed age rclone
age-keygen -o ~/.config/nyx-backup/age-identity
age-keygen -y ~/.config/nyx-backup/age-identity > ~/.config/nyx-backup/age.pub
```

Save `age-identity` **outside this machine** (password manager + offline media). Without it
the bundle cannot be opened. The public key may be on the machine.

Run:

```bash
bash deploy/selfhost/scripts/backup.sh
systemctl --user enable --now nyx-backup.timer   # daily 03:30
```

Bundle contents: `pg_dump -Fc`, KT v2 (`db`, `snapshots`, `auditor-state.json`, config,
`auditor.key`), the server/web/OHTTP/PIR/Grafana/ntfy/exporter env files, the
sidecar certificate, attestation roots, installed units, commit/version metadata,
the R2 manifest.

Upload using credentials `R2_*` from `server/.env` to bucket `R2_BUCKET_NAME`
prefix `nyx-backups/`. Override bucket with `NYX_BACKUP_R2_BUCKET`.

Optional configuration:

| Variable | Default |
|---|---|
| `NYX_BACKUP_DIR` | `~/nyx-backups` |
| `NYX_BACKUP_RECIPIENT_FILE` | `~/.config/nyx-backup/age.pub` |
| `NYX_BACKUP_RETENTION_DAYS` | `14` |
| `NYX_BACKUP_UPLOAD` | `1` |

## Restore

```bash
bash deploy/selfhost/scripts/restore.sh \
  --bundle ~/nyx-backups/nyx-backup-YYYYMMDDTHHMMSSZ.tar.gz.age
# dry-run; add --apply to write
```

Restore stops at `nyx.target`, restores Postgres, env, certificates, KT v2, then
reinstalled the unit and ran `verify-boot.sh`. Add `--db-push` if code
the restored one is newer than the dump.

## Secrets that must not be lost

`NYX_AT_REST_PEPPER`, KT v2 log key (`config.yaml`, `auditor.key`), `NYX_OPRF_SEED`,
`PIR_SIGNING_KEY_FILE` (manifest key), `BACKUP_KEY_SECRET`, OHTTP key, `JWT_SECRET`, `CHAT_SECRET`,
`CSRF_SECRET`. Details are at `SECRETS.md`.

## Notes

- `deploy.yml` now `workflow_dispatch`; push to `main` no longer auto-deploys to old VPS.
- public WebTransport remains down (cloudflared doesn't carry QUIC/UDP); WSS fallback client.
- Single host KT v2 auditor with API (not organization independent).
