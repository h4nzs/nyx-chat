# Migration to new server

24 hour RPO / 4 hour RTO. Don't start without a decryptable backup bundle.

## 1. Before leaving the old host

```bash
cd ~/nyx-chat
git status                      # must be clean
git rev-parse HEAD              # record the SHA
bash deploy/selfhost/scripts/backup.sh
sha256sum ~/nyx-backups/*.age
```

Copy `*.age` + private key age to the new host via a secure channel. Don't go through the repo.

## 2. New host

Install Arch, `postgresql`, `valkey`, `cloudflared`, `nginx`, `nodejs`, `pnpm`, `rust`,
`go`, `age`, `rclone`; create user, enable linger; prepare `/etc/cloudflared`
(tunnel token from Cloudflare dashboard — not in the bundle).

```bash
git clone git@github.com:h4nzs/nyx-chat.git ~/nyx-chat
cd ~/nyx-chat && git checkout <SHA>
pnpm install --frozen-lockfile
pnpm --filter @nyx/shared build
pnpm --filter nyx-server build
pnpm --filter nyx-web build
pnpm --filter marketing build
```

## 3. Restore

```bash
bash deploy/selfhost/scripts/restore.sh --bundle /path/bundle.tar.gz.age
bash deploy/selfhost/scripts/restore.sh --bundle /path/bundle.tar.gz.age --apply
bash deploy/selfhost/scripts/verify-boot.sh
```

Restore order: stop `nyx.target` → Postgres → env/certificate → KT v2
→ unit → verify. KT v2 starts query first, auditor follows.

## 4. Cutover

1. Make sure `verify-boot.sh` passes and KT v2 mode 3 returns head.
2. Point the tunnel/DNS to the new host (same tunnel token or create a new one).
3. Cek `https://api.nyx.example/health`, app, marketing, upload, login.
4. Short-term credential rotation (Grafana, ntfy, exporter).
5. Keep old host 7 days for rollback; do not delete data before that.

## 5. Rollback

Point the tunnel/DNS back to the old host. The old host is not changed during migration.

## 6. What is not in the bundle

- Token tunnel Cloudflare (`/etc/cloudflared`).
- R2 objects (manifest only; bucket remains in Cloudflare).
- Binary Prometheus/Grafana/Alertmanager/exporter (redownload; config exists).
- Database role/password if different from dump.
