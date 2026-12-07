# 10 — Deployment & Operations

## 10.1 Topology (prod)

Topologi produksi mengikuti **tier 5-host** `docs/43` §43.6.4. Kolom `Host`
memakai nama/alamat WG mesh `10.44.0.0/24`; deployment satu host (VPS sekarang)
tetap sah, tetapi itu setara tier 4-host dengan semua kompromi yang ditulis di
§43.6.3 — bukan "topologi produksi yang benar".

| Component | Host (tier 5) | Where | Notes |
|---|---|---|---|
| Web app | `core` `10.44.0.1` | `https://app.nyx-app.my.id` | Static build in `/var/www/nyx-web` (nginx) |
| API | `core` `10.44.0.1` | `https://api.nyx-app.my.id` → `localhost:4000` | pm2 `nyx-api` (cluster); gateway WSS hanya ada di sini bila `WSS_GATEWAY=api` (default) |
| Relay WSS | `core` `10.44.0.1` | `127.0.0.1:4001` (loopback) | pm2 `nyx-relay` (fork), gateway socket.io yang sama; ingress `/socket.io` dari nginx/cloudflared; kelas I, jadi **tidak** di `edge`; `WSS_GATEWAY=relay` memindahkan gateway ke sini (§10.10.0) |
| Marketing | `core` `10.44.0.1` | `https://nyx-app.my.id` | `/var/www/nyx-marketing` |
| DB | `core` `10.44.0.1` | `127.0.0.1:5432/nyx_app` (user `nyx`) | Local PostgreSQL 18 (versi prod dari dump — `docs/28` §28.7); wajib satu host dengan API |
| Redis | `core` `10.44.0.1` | `127.0.0.1:6379` (atau `10.44.0.1:6379` dari `edge`) | pub/sub bridge + caches; klien Rust tanpa TLS → WG + `requirepass` (§10.1.1) |
| WebTransport | `edge` `10.44.0.2` | `https://rt.nyx-app.my.id:33333` | pm2 `nyx-sidecar` (Rust, satu fork) atau unit systemd; lihat §10.1.1 untuk Redis lintas-host |
| Relay OHTTP | `edge` `10.44.0.2` | `127.0.0.1:4100` (proses terpisah) | unit `nyx-ohttp-relay` dikirim `deploy.yml` pada deployment satu host; di tier 5-host operator memasangnya di `edge`, dan gateway API ada di `10.44.0.1:4000` lewat WG (§10.1.1, §10.18) |
| TURN (WebRTC) | `edge` `10.44.0.2` | coturn `:3478/udp+tcp`, `:5349/tls` + rentang relay | **primer** untuk kredensial `/api/keys/turn`; Cloudflare TURN hanya cadangan; prosesnya systemd = owner ops (§10.9) |
| Key Transparency | `kt` `10.44.0.3` | `10.44.0.3:8089` (HTTP baca), `:8088` (gRPC tulis), `:8087` (gRPC auditor) — loopback saja bila satu host | binary Go `nyx-kt-query-v2` + LevelDB miliknya — **satu-satunya** pemilik log KT sejak v1 pensiun (`docs/38`); binary + unit systemd dikirim `deploy.yml` (config + kunci log tetap owner ops, §10.15) |
| Sidecar PIR A/B | `pir-a` `10.44.0.4`, `pir-b-ops` `10.44.0.5` | `:9470` / `:9471` di alamat WG masing-masing | binary `server/pir-sidecar`; **tidak** ikut `deploy.yml` — owner ops memasang unit `nyx-pir@.service` (§10.19); dua host terpisah adalah syarat privasi XOR-PIR |
| Storage | (eksternal) | Cloudflare R2 | Encrypted blobs + arsip snapshot KT v2 (`kt-snapshots/`); kredensial hanya di proses server |
| Observability | `pir-b-ops` `10.44.0.5` + agent di tiap host | NYX `127.0.0.1:9464`, sidecar `:9465`, log KT v2 `:9468`, auditor KT v2 `:9469`; Prometheus pusat `:9090` (remote-write receiver, loopback + izin WG agent); Alertmanager `:9093` + relay ntfy `:9095`; exporter node `:9100`, postgres `:9187`, redis `:9121`; Grafana | exporter tetap loopback **per host**; agent me-remote-write ke `pir-b-ops` lewat WG (§10.1.2). Konfigurasi di-commit di `ops/`; pemasangan manual |

`deploy.yml` mengurus **web, marketing, `nyx-api`, `nyx-relay`, `nyx-sidecar`, binary + unit systemd log/auditor KT v2, dan unit `nyx-ohttp-relay`** pada satu target VPS (relay di-restart hanya bila unitnya `enabled`); di tier 5-host hanya `core` yang dijangkau pipeline, sedangkan `edge`/`kt`/`pir-*` dipasang operator. Yang **tidak pernah** dikirim otomatis (owner ops, sinkron manual): `ops/nginx/nyx.conf` (§10.9), config + kunci log KT (§10.15), coturn, `ops/prometheus` + `ops/grafana` (§10.12), sysctl/PostgreSQL/Redis (§10.11), WireGuard/nftables (§10.1.1; confignya dibangkitkan `scripts/mesh/gen.sh`), dan `.env` (hanya disalin lokal di VPS).

Host dev/staging saat ini: Debian 13, 4 core / 8GB RAM / 4GB swap. **Spesifikasi host bukan batasan desain**: angka di §10.11 adalah default satu host gabungan (tier 4), bukan plafon. Prinsip `docs/26` §26.9 tetap: kapasitas dipakai untuk fitur privasi, bukan bloat.

### 10.1.1 Interkoneksi privat (WireGuard + firewall per host)

Tidak ada layanan internal yang boleh mendengar di internet. Satu-satunya link
antar-host adalah **WireGuard** `wg0` (mesh `10.44.0.0/24`, satu `/32` per host,
`ListenPort=51820/udp` hanya menerima alamat publik peer). Di atas link itu,
tetap berlaku autentikasi aplikasi: Redis `requirepass`, token internal OHTTP,
dan token admin PIR. Port publik per host hanya yang tercantum di §10.1; sisanya
default-deny.

| Link | Protokol / port | Enkripsi | Izin firewall |
|---|---|---|---|
| klien → `core` | HTTPS/WSS 443 (tunnel) | TLS | publik |
| klien → `edge` | QUIC 33333/udp, TURN 3478 tcp+udp, 5349/tcp, rentang relay | DTLS/TLS | publik (hanya di `edge`) |
| `edge` → `core` | Redis 6379, gateway OHTTP `:4000/api/ohttp/gateway`, rate-limit/presence | WG (Redis plaintext di dalamnya) | `wg0` dari `10.44.0.2` saja |
| `core` → `kt` | HTTP `:8089` (baca), gRPC `:8088` (tulis) | WG | `wg0` dari `10.44.0.1` |
| `pir-b-ops` (auditor) → `kt` | gRPC `:8087` (`SetAuditorHead`), HTTP `:8089` (`Audit`/`TreeSize`) | WG | `wg0` dari `10.44.0.5` |
| `core` → `pir-a`/`pir-b` | HTTP `:9470`/`:9471` (`/query`, `/admin/rebuild`) | WG + token admin | `wg0` dari `10.44.0.1` |
| agent → `pir-b-ops` | remote-write `:9090/api/v1/write` | WG | `wg0` dari `10.44.0.1`–`.4` |

Hal yang mudah salah:

- **Redis.** `requirepass` dari `/etc/nyx/redis.pass` (0600), `REDIS_URL=redis://:<pass>@10.44.0.1:6379` di `nyx-api` dan sidecar. `redis-server` tetap bind `127.0.0.1` + `10.44.0.1` (jangan `0.0.0.0`), dan nftables hanya mengizinkan `6379` dari alamat WG `edge`. Klien Rust memang tidak memakai TLS; WG adalah lapisan enkripsinya, jadi jangan pernah menaruh Redis di link publik "sementara".
- **Gateway OHTTP.** Di `edge`, set `OHTTP_GATEWAY_TARGET=http://10.44.0.1:4000/api/ohttp/gateway` **dan** `OHTTP_GATEWAY_TRUSTED_HOSTS=10.44.0.1`. Tanpa pasangan itu relay menolak start (target non-loopback) atau gagal meneruskan tag klien. API `core` harus mendengar di alamat WG (`HOST=10.44.0.1`, **bukan** `0.0.0.0`) atau relay diarahkan ke nginx yang mem-proxy ke loopback; jangan membuka `:4000` ke internet. Relay tetap tidak boleh berada di `core`.
- **KT.** `KT_QUERY_URL=http://10.44.0.3:8089`, `KT_V2_SERVER_URL=http://10.44.0.3:8088` di `.env` `core`; `NYX_KT_V2_AUDITOR_ADDR=10.44.0.3:8087` dan `NYX_KT_V2_QUERY_URL=http://10.44.0.3:8089` di unit auditor. LevelDB tetap dimiliki satu proses; WG tidak mengubah aturan flock. Tambahkan `10.44.0.3` ke `ReadWritePaths`? Tidak — path itu lokal; yang berubah hanya alamat listener.
- **PIR.** `PIR_SERVERS='[{"id":"a","url":"http://10.44.0.4:9470"},{"id":"b","url":"http://10.44.0.5:9471"}]'` dan `PIR_ALLOW_INSECURE_HTTP=1` **hanya** bila semua URL adalah alamat WG. Flag itu kasar (mengizinkan host apa pun yang lolos parse), jadi yang menjaganya adalah firewall + aturan "hanya alamat WG". Sidecar PIR bind ke alamat WG (`PIR_BIND=10.44.0.4:9470`, `PIR_ALLOW_NON_LOOPBACK_BIND=1`) dan tidak pernah ke `0.0.0.0`.
- **Cookie/CORS saat origin dipecah.** REST relatif di `app.*`, relay di `api.*`: `CORS_ORIGIN` harus memuat origin app, `COOKIE_DOMAIN` harus domain induk (`.nyx-app.my.id`), dan socket tetap mengirim `handshake.auth.token` sebagai jalur kedua (insiden 2026-10-25, §10.20).

Config per host dibangkitkan **`scripts/mesh/gen.sh`** dari dua berkas data:
`scripts/mesh/hosts.tsv` (alamat WG, IP publik atau `-` = di belakang NAT,
`ListenPort`, port publik TCP/UDP) dan `scripts/mesh/links.tsv` (tabel link di
atas: sumber, tujuan, protokol, port). Keluarannya
`build/mesh/<host>/{wg0.conf,nyx.nft}` — `AllowedIPs` `/32` untuk setiap peer,
aturan input `drop` dengan handshake WG dibatasi `ip saddr` alamat publik peer,
lalu aturan link hanya di host tujuan. `--keys` membuat kunci privat (`wg
genkey`, 0600) + `pubkeys.txt` untuk didistribusikan; tanpa itu kuncinya
placeholder yang sengaja tidak bisa dipakai. Skrip **tidak** memasang apa pun dan
menolak inventaris tak konsisten (alamat/host ganda, port tidak sah, link ke host
tak dikenal); host tanpa IP publik hanya bisa mendial, dan link yang tujuannya
host seperti itu diperingatkan. Pemakaian + batasan: `scripts/mesh/README.md`.

Contoh nftables minimum di `core` (bentuk yang dibangkitkan skrip, sisanya
default deny):

```nft
table inet nyx {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iif lo accept
    # Skrip membatasi saddr ke alamat publik peer; tanpa itu 51820 terbuka:
    udp dport 51820 accept
    tcp dport { 22, 443 } accept           # SSH admin + nginx/tunnel
    ip saddr 10.44.0.2 tcp dport { 6379, 4000 } accept       # edge saja
  }
}
```

Di `pir-b-ops`, ganti baris izin WG `edge` dengan `ip saddr { 10.44.0.1,
10.44.0.2, 10.44.0.3, 10.44.0.4 } tcp dport 9090 accept` (remote-write receiver)
dan `ip saddr 10.44.0.1 tcp dport 9471 accept` untuk PIR B (auditor hanya
koneksi keluar ke KT, tidak listen).
Firewall host lain mengikuti tabel di atas; **jangan** menyalin izin `core` ke
`edge` (edge tidak butuh 6379 terbuka ke siapa pun kecuali keluar).

### 10.1.2 Observability multi-host (agent + remote-write)

Exporter NYX sengaja loopback-only (§10.12), jadi Prometheus pusat tidak bisa
men-scrape host lain. Yang dipakai: **satu Prometheus agent per host** yang hanya
men-scrape loopback host itu dan me-remote-write ke Prometheus pusat di
`pir-b-ops`.

| Host | Agent men-scrape | Job |
|---|---|---|
| `core` | API (`9464`, semua worker pm2), node `9100`, postgres `9187`, redis `9121` | `nyx-api` (file_sd), `node`, `postgres`, `redis` |
| `edge` | sidecar WT `9465`, node `9100` | `nyx-sidecar`, `node` |
| `kt` | log KT `9468`, node `9100` | `nyx-kt-query-v2`, `node` |
| `pir-a` | node `9100` | `node` |
| `pir-b-ops` | auditor `9469`, node `9100` | `nyx-kt-auditor-v2`, `node` |

- Unit: `ops/systemd/nyx-prometheus-agent.service` (tanpa `EnvironmentFile`;
  agent tidak butuh rahasia). Config agent: `ops/prometheus/agent.yml` (satu
  `file_sd` per job, mis.
  `/etc/prometheus/file_sd/nyx-sidecar.json`; file yang tidak dibuat berarti
  host itu tidak menjalankan layanan tersebut — host tanpa layanan tidak boleh
  memunculkan `up == 0` palsu). Setiap entri **wajib** berlabel
  `"labels":{"host":"edge"}`: mode agent menolak `external_labels`, jadi label
  itulah yang membedakan `node`/`postgres`/`redis` antar-host.
- Pusat: `ops/prometheus/prometheus.yml` tetap dipakai untuk deployment satu
  host; di multi-host pakai `ops/prometheus/central.yml` (**tanpa**
  `scrape_configs`, hanya receiver) dengan `--web.enable-remote-write-receiver`.
  Aturan alert + `promtool test rules` tetap di pusat. Menyalin target loopback
  ke pusat akan membuat seri host ops ganda (agent + pusat).
- **Host ops punya unit sendiri** di `ops/systemd/`:
  `nyx-prometheus-central` (config `central.yml`, storage `/var/lib/prometheus`),
  `nyx-alertmanager` (`:9093`), `nyx-ntfy-relay` (`:9095`, topik ntfy di
  `/etc/nyx/alertmanager/ntfy-relay.env` 0600), dan `nyx-grafana` (`:3001`,
  provisioning dari `ops/grafana/ops-host/`). Urutan pasang + perintah verifikasi
  ada di `ops/systemd/README.md`; semuanya loopback dan tidak masuk zip deploy.
- **Alarm host bisu.** `up{job="nyx-api"} == 0` hanya menyala bila agent masih
  hidup dan scrape gagal. Bila seluruh host mati, tidak ada sampel sama sekali;
  karena itu aturan `NyxMetricsSourceSilent` memakai `absent_over_time(...)` per
  job (lihat `alerts.yml`). Tanpa aturan itu, agent multi-host justru lebih buta
  daripada scrape langsung.
- Jangan membuka `9464`–`9469`, `9090`, `9093`, atau `3001` ke WG publik; UI
  Grafana/Prometheus diakses lewat tunnel/SSH, dan remote-write hanya menerima
  alamat WG agent.

> ℹ️ The pre-upgrade sizing notes ("low-memory Postgres", replica caps, `password.ts` Argon2 "sweet spot") were written for the 1 GB box — treat them as historical context, not current constraints.

## 10.2 CI (`.github/workflows/ci.yml`)

On PR and push to `main`:

| Job | Content |
|---|---|
| `build` | gate cepat `scripts/check-wasm-artifacts.sh` + `scripts/check-vendor.sh` → Go build/vet/test `server/kt-query` **dari vendor** → frozen-lockfile install → prisma generate → `pnpm run build` |
| `wasm` | [R1] bangun ULANG `packages/spqr-wasm` dan `packages/keytrans-wasm-v2` (fork lokal) lalu bandingkan hash dengan `packages/wasm-artifacts.json` (`scripts/wasm-repro-build.sh --verify`) — biner yang dikirim ke browser harus bisa dibuktikan asalnya |
| `unit` | `pnpm run test` + `test:coverage` — seluruh test server (`node:test` + `tsx`) dan web (vitest), dengan lantai coverage per-glob (`docs/11` §11.1d); pada PR, `scripts/check-changed-lines.mjs` melaporkan baris baru yang belum teruji (non-blocking). Sengaja tanpa angka di dokumen ini: hitungannya berubah tiap penambahan test, dan angka basi di sini pernah menyesatkan |
| `lint` | **BLOCKING** — `pnpm run lint` = `oxlint src` per paket (ESLint dihapus 2026-10-15). Nol temuan untuk rule level `error` + kategori `correctness`; `no-unused-vars` sengaja `warn` |
| `alerts` | `SKIP_LIVE=1 scripts/drill-alerts.sh` — drill aturan Prometheus 4 lapis (§10.12); aturan yang merujuk metrik tak terdeklarasi ditolak di sini |
| `dr-oracle` | [WS-G(6)] `tools/dr-oracle` (Go, implementasi kedua tanpa libsodium): vet/test + gate drift vektor ter-commit + test NYX↔oracle & interop dua arah |
| `audit` | `pnpm audit --prod` |
| `e2e` | Postgres+Redis services, `prisma db push` (consent env), Playwright chromium — transport specs auto-skip; setelah suite, `nyx-api` dinyalakan dan drill alert dijalankan terhadap exporter nyata (`METRICS_URL`) |
| `e2e-chrome` | Full Chrome via apt + Rust sidecar built & started; cert hash parsed into `VITE_TRANSPORT_CERT_HASH`; **coturn installed & started** (loopback relay, `allow-loopback-peers` only in CI) with `TURN_URLS`/`TURN_STATIC_AUTH_SECRET` in the job env; runs only the WebTransport/TURN subset (`e2e/wt-specs.json`) with gate `--core --core-specs e2e/wt-specs.json` |
| `e2e-stack` | Full Chrome via apt + `bash scripts/sim/e2e.sh`: Docker Compose brings up nginx/Vite, API, WebTransport sidecar, OHTTP relay, two PIR sidecars, KT v2 + auditor, Postgres/Redis and coturn. **Owner of the full `chrome` suite** (32 tests) and its `--project chrome` gate since 2026-11-29 |

Pemulihan tidak hanya per-PR: **`drills.yml`** berjalan terjadwal (Senin 04:00 UTC) + `workflow_dispatch` dan menjalankan tiga drill sekaligus — alert promtool (`SKIP_LIVE=1`), pemulihan KT v2 11 langkah, dan restore klien (`.nyxbak` di atas dump Postgres sementara). Ini satu-satunya jalur otomatis untuk `client-restore`; rincian prosedur di `docs/39` §39.4b/§39.5.

## 10.3 Deploy pipeline (`deploy.yml`)

`deploy.yml` bersifat **manual** (`workflow_dispatch`) — push ke `main` hanya menjalankan `ci.yml`, tidak men-deploy apa pun. Saat dijalankan, ia menjalankan:

- **Guards (gagal cepat, sebelum install):** `scripts/check-wasm-artifacts.sh` (artefak WASM ter-commit + cocok hash manifest `packages/wasm-artifacts.json`) dan `scripts/check-vendor.sh` (sumber Signal ter-vendor cocok pin `NOTICE`) — tanpa keduanya, clone bersih tidak bisa dibangun ulang.
1. Install (frozen lockfile) → assert secrets (`VITE_TURNSTILE_SITE_KEY` — satu-satunya yang di-assert hari ini) → build shared → web → marketing → server (incl. `prisma generate`) → Rust sidecar (`cargo build --release`) → binary layanan log KT (`bash server/kt-query/build.sh`, dari vendor; §10.15).
2. Package ke `nyx-deploy.zip`: manifest root + `packages/shared` (+ `dist`) + `web/dist` + `marketing/dist` + `server/{src,dist,package.json,tsconfig.json,prisma}` + binary sidecar + `server/kt-query/{nyx-kt-query-v2,nyx-kt-auditor-v2,nyx-kt-v2-init}` + `ops/systemd/`. **Tidak** ikut: `ops/nginx/nyx.conf`, `ops/{prometheus,grafana}`, `scripts/`, `docker-compose.yml`.
3. SCP to VPS (`root@…`) → `pm2 stop nyx-api nyx-sidecar` → binary KT lama disimpan sebagai `nyx-kt-query-v2.prev` (rollback cepat) → unzip ke `/root/nyx-app` (menimpa; `server/{src,dist}`, `web/`, `marketing/` dihapus lebih dulu).
4. On VPS: `pnpm install --frozen-lockfile` → **copy `/root/nyx-app/.env` → `server/.env`** (prod secrets live only on the VPS) → `prisma generate` → `prisma db push` (consent env, `|| true`) → deploy web/marketing to `/var/www/…` → reload nginx → `pm2 delete` + `pm2 start` `nyx-api` (`-i max`, `--max-old-space-size=1024`) dan `nyx-sidecar` → `pm2 save --force`.
5. Layanan log KT v2 (§10.15): unit v1 yang masih `enabled` dimatikan + dihapus (pensiun, `docs/38`), binary di-`chmod +x`, unit `/etc/systemd/system/nyx-kt-query-v2.service` (+ auditor v2) disegarkan dari `ops/systemd/` + `systemctl daemon-reload`. Kalau config belum ada, `nyx-kt-v2-init` menjalankan bootstrap. Kalau unit **`enabled`**: `systemctl restart nyx-kt-query-v2` → tunggu 2 s → `is-active` + `curl 127.0.0.1:8089/healthz`; gagal ⇒ deploy berhenti **merah** (log KT mati = kunci identitas baru tidak ter-audit). Kalau belum `enabled`: hanya pesan informatif — pemasangan pertama ada di `ops/systemd/README.md`.
6. Relay OHTTP (§10.18): unit `/etc/systemd/system/nyx-ohttp-relay.service` disegarkan dari `ops/systemd/`. Kalau unit **`enabled`**: pastikan `server/dist/ohttp/relay.js` ada, `systemctl restart nyx-ohttp-relay`, lalu `is-active` + `curl 127.0.0.1:4100/healthz`; gagal ⇒ deploy merah. Kalau belum `enabled`: pesan informatif (relay masih dilayani API bila `OHTTP_RELAY_EXTERNAL` tidak diset). Sidecar PIR **tidak** ikut deploy (belum ada unit sistem/pm2).

> ⚠ Any change to `.env` on the VPS will be **overwritten from `/root/nyx-app/.env`** on the next deploy. Edit the root file, not `server/.env`.

## 10.4 VPS runbook (SSH)

```bash
ssh -i <key> root@<VPS>

pm2 list                                # nyx-api (cluster), nyx-sidecar (fork), nyx-relay (fork, §10.10.0)
pm2 logs nyx-api --lines 100 --nostream # API logs
pm2 restart nyx-api                     # restart after .env change
systemctl status postgresql redis-server
systemctl status nginx coturn            # reverse proxy + TURN primer (bila sudah dipasang)
pg_isready && redis-cli ping
free -m                                 # RAM pressure watch
ls /root/backups/                       # nightly pg_dumps
curl -s 127.0.0.1:9464/metrics | head    # exporter metrik NYX (loopback, §10.12)
curl -s 127.0.0.1:8089/healthz           # layanan KT v2: {treeSize,timestamp} (§10.15)
ls /var/lib/nyx/kt-v2-snapshots/         # arsip snapshot KT terverifikasi (§10.13)
```

## 10.5 Post-deploy checklist

1. `curl https://api.nyx-app.my.id/health` → `{"status":"ok bang"}`.
2. `pm2 logs nyx-api` — no `DatabaseNotReachable` / `TlsConnectionError`; sweeper started. Bila `WSS_GATEWAY=relay`, cek `pm2 status nyx-relay`, handshake `/socket.io` lewat ingress, dan API menjawab **404** untuk `/socket.io` (gateway tidak boleh tetap menempel di dua proses).
3. Open the app with a **hard reload** (service worker update) — check console for `missingKey` or CSP violations.
4. Register + send a message between two accounts.
5. Confirm no `unsafe-eval` CSP errors (Zod jitless must be intact).
6. [R11] Baca peringatan boot `⚠️  [startup]` di `pm2 logs nyx-api`: guard
   anti-abuse dan rahasia admin cleanup yang belum diset dilaporkan di sana, dan
   gauge `nyx_abuse_guard_enabled` harus membuat alert `NyxAbuseGuardDisabled`
   menyala bila guard memang sengaja dimatikan. Jangan biarkan alert itu menyala
   tanpa keputusan eksplisit.
7. [R1] Pastikan job CI `wasm` hijau: biner WASM yang di-deploy terbukti berasal
   dari `vendor/signal/*` (`scripts/wasm-repro-build.sh --verify`).
8. [§10.15] Layanan KT v2 hidup: `systemctl is-active nyx-kt-query-v2` → `active`,
   lalu `curl -s http://127.0.0.1:8089/healthz` → `{treeSize,timestamp}`, dan
   `/api/keys/kt/*` menjawab bukti (bukan 503 `KT_QUERY_DISABLED`). `GET /config`
   harus `abiVersion: 2`. Health check penuh `nyx-kt-query-v2 -check` membuka
   LevelDB, jadi **hentikan service dulu** (`systemctl stop`, lalu `start`) — beda
   tree head dengan `latest.json` terakhir berarti basis data dan arsip tidak sinkron.
9. [§10.12] `curl -s http://127.0.0.1:9464/metrics` hidup, dan
   `nyx_metrics_rejected_total` tetap **0**.

## 10.6 Environment variables (full table)

### Server (`/root/nyx-app/.env`)

**Wajib di production.** `config.ts` memperingatkan var wajib yang kosong (`PORT`, `CORS_ORIGIN`, `JWT_SECRET`) dan **menolak boot** bila `JWT_SECRET` kosong / bernilai `dev-secret`; `NYX_AT_REST_PEPPER` melempar error begitu dipakai tanpa nilai di produksi. Privacy Pass tidak punya issuer key sejak `docs/43` §43.4.1.

| Var | Purpose |
|---|---|
| `DATABASE_URL` | `postgres://nyx:<pw>@127.0.0.1:5432/nyx_app` (PostgreSQL lokal, plaintext — `server/src/lib/prisma.ts` menambahkan `sslmode=require` **hanya** untuk host non-lokal) |
| `DIRECT_URL` | (opsional) URL untuk `prisma db push`; `prisma.config.ts` memakai `DIRECT_URL \|\| DATABASE_URL` |
| `PORT` | Port Express (default `4000`) — ikut daftar env wajib `config.ts` |
| `CORS_ORIGIN` | Origin yang diizinkan, dipisah koma (default produksi `https://app.nyx-app.my.id`) |
| `JWT_SECRET` | Token signing (≥32 chars). Produksi menolak boot bila kosong / bernilai `dev-secret` |
| `CSRF_SECRET` | CSRF state secret. Kosong di produksi → jatuh ke `JWT_SECRET` + peringatan boot (isolasi lebih lemah) |
| `NYX_AT_REST_PEPPER` | [docs/28 Tier 0] Pepper hash identifier at-rest + kunci seal `p1`. **Wajib**: `utils/atRestSecrets.ts` melempar error di produksi tanpa ini; bocor = dump DB bisa dibalik |
| `NYX_AT_REST_KEYRING` / `NYX_AT_REST_KEYRING_FILE` | [docs/43 §43.3.3, docs/10 §10.17] Key ring untuk `ENC2:<keyId>:…` (AAD). Kosong = hanya kunci `p1` turunan pepper. Isi JSON `{active,keys}` atau path file 0400. Tidak ada job re-seal: jangan rotasi selama ada baris ter-seal |
| `NODE_ENV` | `production` — **diset `deploy.yml`** (`NODE_ENV=production pm2 start …`), bukan lagi diandalkan dari `.env`. Menentukan cookie `Secure`, CSP/HSTS produksi, guard `JWT_SECRET`, dan matinya access-log morgan (§10.20) |

**Perilaku & fitur** (kosong = fitur mati / degradasi yang terlihat):

| Var | Purpose |
|---|---|
| `HOST` | Interface bind, default `127.0.0.1` (`server/src/index.ts`) — tunnel satu host. Di tier 5-host, relay OHTTP di `edge` membutuhkan `HOST=10.44.0.1` (alamat WG), bukan `0.0.0.0`; jangan buka tanpa alasan |
| `APP_URL` | Origin publik API (dipakai pada tautan/redirect) |
| `REDIS_URL` | `redis://127.0.0.1:6379` — bridge pub/sub, rate limit, presence. Lintas-host: `redis://:<pass>@10.44.0.1:6379` lewat WG + `requirepass` (§10.1.1) |
| `CHAT_SECRET` | Rahasia umum (masih dipakai beberapa fitur) — **fallback** kunci `/api/admin/cleanup` |
| `ADMIN_CLEANUP_SECRET` | [R6] Rahasia KHUSUS `/api/admin/cleanup` (endpoint destruktif). Sangat disarankan terpisah dari `CHAT_SECRET`; kosong → `CHAT_SECRET` + peringatan boot |
| `ADMIN_CLEANUP_IP_ALLOWLIST` | [R6] CSV IP yang boleh memicu `/api/admin/cleanup`. Kosong = tanpa batasan IP. Diperiksa **sebelum** kunci |
| `BACKUP_KEY_SECRET` | HMAC kunci objek backup R2 (fallback `JWT_SECRET` + peringatan; harus **STABIL** — rotasi JWT_SECRET akan membuat backup awan lama tak ditemukan, `docs/31` §31.6b) |
| `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` / `R2_PUBLIC_DOMAIN` | Cloudflare R2: blob terenkripsi + arsip snapshot KT |
| `UPLOAD_DIR` | Direktori fallback upload lokal bila tidak memakai bucket R2 (default `uploads`) |
| `GROUP_RELEASE_JITTER_MS` | [docs/37 P8] Jitter rilis pesan grup (ms, default kosong = mati, clip 2000). Menambah latensi ACK? Tidak — ACK dikirim dulu; hanya relay yang ditunda. Metrik `nyx_group_release_delay_ms` |
| `OHTTP_PRIVATE_KEY` / `OHTTP_PUBLIC_KEY` | [docs/35 Fase 3] Pasangan kunci gateway P-256 (key id 1); `OHTTP_NEXT_*` untuk rotasi (key id 2). Generate: `pnpm --filter nyx-server run ohttp-key:generate`. Private key hanya di `/root/nyx-app/.env` (0600) |
| `OHTTP_XWING_PRIVATE_KEY` / `OHTTP_XWING_PUBLIC_KEY` | [docs/43 §43.12.4] Slot hybrid X-Wing (key id 3; public 1216 byte). Opsional dan harus diisi berdua. Klien baru meminta lewat `Accept: application/ohttp-keys+xwing`; klien lama tetap P-256. `OHTTP_XWING_NEXT_*` untuk rotasi (key id 4). Generate: `pnpm --filter nyx-server run ohttp-key:generate -- --suite=xwing` |
| `OHTTP_RELAY_EXTERNAL` | [docs/37 P7] `1` = relay OHTTP dijalankan proses terpisah; API tidak memasang `/api/ohttp/relay`. Butuh `nyx-ohttp-relay`; klien memakai default same-origin `/api/ohttp/relay` (nginx → `:4100`), `VITE_OHTTP_RELAY_URL` hanya bila relay berada di origin lain (§10.18) |
| `OHTTP_TOKEN_MODE` | `on` (default) \| `off`. `off` = relay mencetak token sendiri (butuh sesi/CSRF, hanya loopback) — wajib `OHTTP_INTERNAL_TOKEN` atau `JWT_SECRET` yang sama di semua worker (§10.18) |
| `OHTTP_INTERNAL_TOKEN` | [audit F-06/N9-01] Rahasia relay → gateway **dan** kunci HMAC tag klien relay (≥32 karakter). Saat `OHTTP_TOKEN_MODE=off` kosong = HMAC(`JWT_SECRET`) deterministik (tanpa keduanya boot gagal); pada mode `on` kosong = tanpa tag klien. Isi eksplisit **juga pada mode `on`** bila relay adalah proses/systemd sendiri, dengan nilai sama di API dan relay (§10.18) |
| `OHTTP_GATEWAY_TARGET` / `OHTTP_GATEWAY_TRUSTED_HOSTS` | [docs/37 P7] Tujuan gateway untuk relay proses terpisah (wajib loopback kecuali host disebut di CSV `TRUSTED_HOSTS`) — §10.18 |
| `PP_SYNC_REQUIRED` | [docs/43 §43.4.1] `1` = sync anonim tanpa bukti Privacy Pass sah dijawab `403 PP_PROOF_REQUIRED` (fail-closed). Kosong = bukti hanya dihabiskan bila klien mengirimnya. Token 256-bit dibuat klien; server hanya menyimpan HMAC komitmen (`NYX_AT_REST_PEPPER` harus stabil). Nyalakan setelah semua klien memakai protokol baru; metrik `nyx_privacy_pass_total{route,result}` + alert `NyxPrivacyPassDenied`. Prosedur: §10.22 |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile verify (register/PoW) |
| `VAPID_SUBJECT` / `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Web Push |
| `TURN_URLS` / `TURN_STATIC_AUTH_SECRET` / `TURN_TTL` | coturn self-host **primer** (WebRTC): kredensial HMAC time-limited, username memakai `identityTag` (bukan userId). Kosong → jatuh ke Cloudflare. `docs/30` §30.9 |
| `ICE_STUN_URLS` | STUN milik operator (opsional, dipisah koma). Kosong = **tidak ada** STUN pihak ketiga; kegagalan TURN jadi 503/502 yang terlihat (`docs/29` §5.7) |
| `CF_ACCOUNT_ID` / `CF_TURN_KEY_ID` / `CF_TURN_API_TOKEN` | Cloudflare TURN (WebRTC) — **cadangan** sejak WS-E(1) |
| `KT_V2_SERVER_URL` / `KT_TIMEOUT_MS` | gRPC test-update log KT v2; samakan dengan `-write-addr` `nyx-kt-query-v2` (`http://127.0.0.1:8088`). Kosong = penulisan log nonaktif (`docs/32` §32.8). `KT_SERVER_URL` (v1) tidak dibaca lagi — hanya memicu peringatan boot |
| `KT_QUERY_URL` / `KT_QUERY_TIMEOUT_MS` | Layanan baca KT v2 (`http://127.0.0.1:8089`). Kosong = `/api/keys/kt/*` menjawab 503 `KT_QUERY_DISABLED` dan klien jatuh ke TOFU (metrik `result="disabled"`). Menunjuk layanan v1 = semua verdict `unavailable` (klien hanya menerima `abiVersion: 2`) |
| `KT_SNAPSHOT_DIR` | Direktori arsip milik `nyx-kt-query-v2` (default `/var/lib/nyx/kt-v2-snapshots`); diisi = unggahan harian 03:30 ke R2 + retensi 30 hari (§10.13) |
| `MIN_CLIENT_VERSION` | [R2] Versi klien minimum (mis. `3.0.0`). Klien dengan versi lebih kecil ditolak `426 CLIENT_TOO_OLD` + pesan "perbarui aplikasi" — bukan kehilangan kunci grup secara senyap. Kosong = gerbang mati; klien **tanpa** header versi selalu lolos kecuali `CLIENT_VERSION_REQUIRE_MUTATIONS=1` (§10.14) |
| `CLIENT_VERSION_REQUIRE_MUTATIONS` | [D1] `1` = **mutasi** (non-GET/HEAD/OPTIONS) tanpa header versi yang bisa dibaca ditolak `426 CLIENT_VERSION_REQUIRED`; baca tetap fail-open. Kosong = perilaku lama (fail-open). Nyatakan hanya saat cutover — lihat §10.14 |
| `METRICS_HOST` / `METRICS_PORT` | Exporter metrik loopback (default `127.0.0.1:9464`; `0` = mati) — §10.12 |
| `WSS_GATEWAY` | `api` (default) = gateway socket.io menempel di proses API; `relay` = hanya proses `nyx-relay` yang melayaninya. Ubah SETELAH nginx meneruskan `/socket.io` ke `RELAY_PORT` — §10.10.0 |
| `RELAY_PORT` / `RELAY_HOST` | Alamat relay WSS (default `4001` / `127.0.0.1`). Port tidak sah menolak boot; host kosong jatuh ke loopback |
| `RELAY_METRICS_PORT` | Exporter metrik relay (default `9466`; `0` = mati). Saat `WSS_GATEWAY=relay`, `nyx_wss_ingress_seconds` keluar dari sini — §10.10.0 |
| `ABUSE_REGISTRATION_GUARD` | `on` \| `shadow` \| `off`. `on` = guard burst registrasi (per IP ter-HMAC, per instalasi, per ASN) **menahan**; `shadow` = evaluasi penuh tapi tidak menahan siapa pun (mengukur false-positive NAT lewat `nyx_registration_guard_observed_total`); default `off` (no-op). `docs/30` §30.12 |
| `ABUSE_REQUIRE_ATTESTATION` | `on` = SEMUA akun baru wajib attestation perangkat keras. Heuristik burst sybil per-ASN tetap meminta attestation walau ini `off` |
| `ABUSE_ATTESTATION_FORMATS` / `ABUSE_ATTESTATION_BLOCKED_AAGUIDS` / `ABUSE_ATTESTATION_ROOTS` | Kebijakan attestation: format yang diterima, AAGUID yang diblokir, fingerprint root yang dipercaya |
| `ABUSE_ATTESTATION_ALLOW_SELF` / `ABUSE_ATTESTATION_ALLOW_NONE` / `ABUSE_ATTESTATION_ALLOW_SYNCED` / `ABUSE_ATTESTATION_ALLOW_UNATTESTED` / `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN` / `ABUSE_ATTESTATION_ALLOW_NO_AIK_EKU` | Pelonggaran verifikasi. `ALLOW_NONE=on` + `ALLOW_SYNCED=on` + `none` di `ABUSE_ATTESTATION_FORMATS` = **mode passkey**: menerima passkey tersinkron Google/Apple (`fmt: none`, `multiDevice`) yang dipakai default di Android/iOS; gate hanya membuktikan authenticator ber-UV. `ALLOW_UNATTESTED=on` = perangkat tanpa authenticator sama sekali boleh mendaftar tanpa bukti (hanya bila permintaan datang dari kebijakan global, bukan dari burst per-ASN). Kedua jalur membuat akun `isVerified=false` (sandbox: upload & pencarian luas tertutup) dan memunculkan peringatan boot. `ALLOW_SELF`/`ALLOW_UNVERIFIED_CHAIN` tetap **hanya untuk test** — keduanya membuat tier "hardware" bisa dipalsukan |
| `ASN_DB_FILE` | Tabel `prefix,asn` LOKAL (ekspor GeoLite2-ASN). Kosong = lapisan ASN nonaktif; IP mentah tidak pernah disimpan, yang masuk Redis hanya nilai ter-pepper |
| `NOWPAYMENTS_API_KEY` / `NOWPAYMENTS_IPN_SECRET` | Payments (crypto-only) |
| `DISCORD_REPORT_WEBHOOK_URL` | Abuse reports |

> Catatan: `RESEND_API_KEY` dan `SUPABASE_URL/SUPABASE_SERVICE_KEY` yang dulu ada di tabel ini **sudah tidak ada di kode** (tidak ada pemakaian `process.env.*`-nya maupun di `.env.example`) — jangan diset lagi.

### `nyx-sidecar` (env proses Rust, `docs/08` §8.2)

`JWT_SECRET` (harus sama dengan API — token AUTH diverifikasi di sidecar), `REDIS_URL`, `TRANSPORT_PORT` (default `33333`, **UDP**), opsional `PROD_CERT_PATH` / `PROD_KEY_PATH` (sertifikat CA di produksi; tanpa keduanya sidecar membuat self-signed dan mencetak hash-nya), `TRANSPORT_METRICS_ADDR` (default `127.0.0.1:9465`; **wajib loopback** — alamat non-loopback ditolak saat start; `0` = exporter mati).

### `nyx-kt-query-v2` (env proses log KT, §10.15) — satu-satunya log sejak 2026-10-28

`KT_V2_CONFIG_FILE` (config YAML berisi kunci ML-DSA + `db.file`),
`NYX_KT_V2_QUERY_ADDR` (default `127.0.0.1:8089`), `NYX_KT_V2_WRITE_ADDR`
(`:8088`), `NYX_KT_V2_AUDITOR_ADDR` (`:8087`), `NYX_KT_V2_SNAPSHOT_DIR`,
`NYX_KT_V2_SNAPSHOT_INTERVAL` (`24h`), `NYX_KT_V2_SNAPSHOT_KEEP` (`7`),
`NYX_KT_V2_METRICS_ADDR` (default `127.0.0.1:9468`; wajib loopback, `0` = mati).
Unit + contoh env: `ops/systemd/nyx-kt-query-v2.*`; auditor ML-DSA:
`nyx-kt-auditor-v2.*` (`NYX_KT_V2_AUDITOR_*`, metrics `:9469`). Saat
`/etc/nyx/kt-v2/config.yaml` belum ada, `deploy.yml` menjalankan
`nyx-kt-v2-init` lalu meng-`enable` kedua unit (bootstrap otomatis); setelah
`enabled`, setiap deploy me-restart + health-check. Semua alamat = loopback;
tidak ada port KT yang boleh publik.

### Web (`web/.env` → build-time `VITE_*`, disuntik `deploy.yml` dari secrets)

| Var | Purpose |
|---|---|
| `VITE_API_URL` | Origin REST API |
| `VITE_TRANSPORT_URL` | Origin WebTransport (mis. `https://rt.nyx-app.my.id:33333`); kosong = diturunkan dari `VITE_API_URL` **hanya bila absolut**. Dengan `VITE_API_URL` relatif, WebTransport dilewati dan klien langsung memakai WSS (§10.20) |
| `VITE_TRANSPORT_CERT_HASH` | Pin sertifikat sidecar. Dipakai bila variabel ini diset — dev/localhost dan build produksi stack simulasi; produksi sungguhan membiarkannya kosong sehingga memakai trust CA `rt.nyx-app.my.id` |
| `VITE_TURNSTILE_SITE_KEY` | Situs Turnstile — satu-satunya secret yang di-assert `deploy.yml` |
| `VITE_VAPID_PUBLIC_KEY` | Kunci publik Web Push |
| `VITE_APP_SECRET` | Secret aplikasi klien (diambil dari secrets CI saat build) |
| `VITE_WSS_TRANSPORTS` | Transports socket.io untuk fallback WSS (mis. `websocket` di belakang LB tanpa sticky) — §10.10 |
| `VITE_WSS_URL` | Origin relay WSS bila klien tidak lewat nginx `/socket.io`; kosong = origin API — §10.10.0 |
| `VITE_SPQR_FORCE_V1` / `VITE_SPQR_FORCE_V2` | Kill switch operator jalur ratchet v2 / override uji-E2E (`docs/33` §33.10) |
| `INDEXNOW_API_KEY` | Ping IndexNow setelah build |

## 10.7 Secrets policy

- `.env` files are gitignored; `.env.example` (root) and `server/.env.example` are the templates — setiap var di §10.6 punya komentarnya di sana.
- GitHub Actions secrets: `VPS_HOST/PORT/USER/SSH_KEY`, `VITE_API_URL`, `VITE_TRANSPORT_URL`, `VITE_TURNSTILE_SITE_KEY` (di-assert saat deploy), `VITE_APP_SECRET`, `VITE_VAPID_PUBLIC_KEY`, `INDEXNOW_API_KEY`, `CI_DATABASE_URL` (optional). **`VPS_SSH_KEY`** = private key OpenSSH utuh (header/footer ikut) yang public key-nya ada di `/root/.ssh/authorized_keys`; `VPS_PASSWORD` sudah **tidak** dibaca sejak 2026-11-29 (docs/43 §43.15.2 #9), jadi pasang secret itu sebelum deploy berikutnya atau langkah scp/ssh gagal. `VITE_TRANSPORT_CERT_HASH` **bukan** secret deploy — ia di-parse dari banner sidecar hanya di job `e2e-chrome` dan untuk dev lokal.
- Do not commit: DB passwords (VPS: `/root/.nyx_db_pass`), VAPID private keys, R2 secret keys, sidecar private keys (`*.der`).
- Kunci yang **wajib** ada hanya di `.env` produksi (bukan di DB, bukan di backup): `NYX_AT_REST_PEPPER` dan config YAML `nyx-kt-v2` (kunci ML-DSA `signing-key`/`prefix-key`/`opening-key` log KT). Bocornya pepper = identifier at-rest bisa dibalik; bocornya kunci log KT = log bisa ditulis oleh pihak lain.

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
curl -sS -D - -o /dev/null -H 'X-Forwarded-For: 1.2.3.4'       https://api.nyx-app.my.id/api/csrf-token | grep -i ratelimit
curl -sS -D - -o /dev/null -H 'X-Forwarded-For: 5.6.7.8'       https://api.nyx-app.my.id/api/csrf-token | grep -i ratelimit

# b) Disallowed origin: HTTP 200, NO access-control-allow-origin header, NOT 500.
curl -sS -D - -o /dev/null -H 'Origin: https://evil.example'   https://api.nyx-app.my.id/health

# c) /api/keys mutations are CSRF-protected now: expect 403 EBADCSRFTOKEN.
curl -sS -D - -o /dev/null -X POST https://api.nyx-app.my.id/api/keys/prekey-bundle \
  -H 'Content-Type: application/json' -d '{"userIds":["x"]}'
```

Also re-check §10.5 items 3–5 (console free of CSP violations after hard reload).

### Step 5 — L1 hardening (updated 2026-08-24, "Option A" decision)

`rt.nyx-app.my.id` must stay **direct-to-origin**: Cloudflare does not proxy
WebTransport sessions (edge terminates HTTP/3; tunnel is HTTP(S) off-ramp only),
and Spectrum is out of budget. So `dig rt.nyx-app.my.id` keeps revealing the VPS
IP (`103.169.207.156`). The mitigation is to make that knowledge worthless:

1. **Loopback-bind every TCP listener** so nothing answers on the public IP:
   - Express: default `HOST=127.0.0.1` since commit `b36541ac` (verify:
     `ss -tlnp | grep 4000` → `127.0.0.1:4000`).
   - nginx: both server blocks now `listen 127.0.0.1:3000;` (cloudflared connects
     over loopback, unaffected). Verify after sync: `ss -tlnp | grep 3000`.
   - Result: satu-satunya soket publik yang tersisa adalah QUIC sidecar di
     `:33333` — dirancang untuk P2P langsung (auth JWT + pinning cert-hash di klien)
     — plus listener coturn begitu TURN primer dipasang, yang memang **harus**
     dapat dijangkau publik supaya panggilan bisa direlay.
2. **Firewall default-deny inbound** (owner ops on the VPS):
   ```bash
   ufw default deny incoming
   ufw allow 22/tcp          # or restrict to your admin IP(s)
   ufw allow 33333/udp       # WebTransport sidecar (QUIC)
   # Bila coturn berjalan (TURN primer, §10.6 / docs/30 §30.9): TURN memang harus
   # bisa dijangkau dari internet — samakan rentang relay dengan min-port/max-port
   # di turnserver.conf (CI memakai 49160-49200; instalasi umum 49152-65535).
   ufw allow 3478/udp
   ufw allow 3478/tcp
   ufw allow 5349/tcp
   ufw allow 49152:65535/udp
   ufw enable && ufw status verbose
   ```
   cloudflared egress (:7844 outbound) is unaffected. Port Prometheus/exporter dan
   `nyx-kt-query-v2` **tidak** pernah dibuka ke internet: exporter tetap loopback
   (§10.12); di tier 5-host listener KT berpindah ke alamat WG `10.44.0.3` dan
   hanya diizinkan dari peer WG yang relevan (§10.1.1, §10.15).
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
CF edge ──tunnel──► nginx :3000      (app.nyx-app.my.id static, nyx-app.my.id marketing)
CF edge ──tunnel──► Express :4000    (api.nyx-app.my.id REST — DIRECT, bypasses nginx)
CF edge ──tunnel──► nyx-relay :4001  (api.nyx-app.my.id/socket.io — setelah cutover WSS_GATEWAY=relay)
P2P QUIC ─────────► sidecar :33333   (rt.nyx-app.my.id WebTransport)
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
   - **Cutover relay WSS:** `api.*` saat ini masuk langsung ke Express `:4000`.
     Sebelum `WSS_GATEWAY=relay`, tambahkan ingress cloudflared untuk path
     `/socket.io*` ke `http://127.0.0.1:4001` (atau pindahkan `api.*` ke nginx dan
     proxy `/socket.io` ke `:4001`). Tanpa langkah ini API sudah melepas gateway
     tetapi path `/socket.io` tetap menuju `:4000` → 404 (§10.10.0).

## 10.10 Realtime horizontal scaling (added 2026-08-24)

The WSS fallback gateway (`server/src/realtime/gateway.ts`) was designed so a single
Node process today can become N replicas later without protocol changes.

### 10.10.0 Proses relay WSS terpisah (2026-11-29)

Gateway socket.io tidak harus menempel pada proses API. `server/src/realtime/relay.ts`
menjalankan **hanya** `/socket.io` di port sendiri (`RELAY_PORT`, default `4001`,
bind `127.0.0.1`), sehingga host relay pada topologi `docs/43` §43.6 tidak perlu
membawa permukaan REST (upload, preview, admin, KT/PIR).

**Penempatan:** `nyx-relay` berada di **`core`**, bukan `edge`. Relay memegang
token sesi, id perangkat, dan metadata koneksi (kelas I) serta membutuhkan Redis
(rate limit, pub/sub, gerbang perangkat) dan Postgres (gerbang token); `edge`
sengaja hanya untuk layanan buta isi. Di tier 5-host relay tetap satu host dengan
API/Redis. Host relay fisik terpisah baru masuk akal setelah link Redis-over-WG
diuji — belum ada hari ini.

Kontraknya — yang membuat pemisahan ini tidak mengubah perilaku klien:

- **Satu gateway, bukan salinan.** Relay memanggil `attachWssGateway()` yang sama.
  Tabel inbound (`wssInboundTable()`) dan pemetaan downstream (`wssDownstreamRoute()`)
  tetap satu sumber, jadi event WSS tidak bisa "hilang, kurang, atau berbeda" dari
  jalur WT yang memakai `realtimeHandlers` yang sama. `server/tests/relayGateway.test.ts`
  menolak daftar event lokal di relay; `gatewayParity.test.ts` menolak case
  `handleKeySync` yang tidak punya rute WSS (daftar gap kini kosong).
- **Tanpa langganan upstream ganda.** Relay tidak memanggil
  `initializeRedisBridge()`; ia hanya butuh `redisClient` + klien publish
  (`connectRelayPublishClient()`). Dua proses yang berlangganan `nyx:upstream:*`
  akan memproses satu pesan klien WT dua kali.
- **Outbound tetap broadcast-and-filter.** Relay berlangganan `nyx:downstream`
  sendiri dan hanya mengirim ke socket yang dipegangnya — tidak ada socket.io
  Redis adapter, tidak ada pengiriman ganda ke satu socket.

Cutover (default tetap satu proses, jadi deploy tanpa langkah ini tidak berubah).
Topologi produksi sekarang melewati **cloudflared → Express `:4000` langsung**
untuk `api.*` (§10.6 Step 6), bukan nginx; memindahkan flag tanpa memindahkan
path `/socket.io` akan membuat endpoint itu 404.

```bash
# 1. jalankan relay (deploy.yml sudah melakukannya sebagai pm2 `nyx-relay`)
pm2 start server/dist/realtime/relay.js --name nyx-relay --cwd server
# 2. pindahkan ingress /socket.io ke relay. Pilih SALAH SATU:
#    a) cloudflared (topologi sekarang): path api.nyx-app.my.id/socket.io*
#       → http://127.0.0.1:4001
#    b) nginx: pindahkan api.* ke nginx, lalu
#       location /socket.io/ { proxy_pass http://127.0.0.1:4001; ... }
# 3. baru lepas gateway dari API
#    server/.env: WSS_GATEWAY=relay
pm2 restart nyx-api --update-env
```

Rollback: hapus `WSS_GATEWAY=relay` (API memasang gateway lagi) lalu kembalikan
nginx ke port API — tanpa deploy ulang. Klien yang memakai `VITE_WSS_URL`
langsung ke relay tidak perlu nginx; klien lain tetap memakai origin API.

Metrik relay memakai exporter sendiri (`RELAY_METRICS_PORT`, default `9466`,
loopback) karena `METRICS_PORT` 9464 milik worker API; deploy menulis
`/etc/prometheus/file_sd/nyx-relay.json`. Kalau `WSS_GATEWAY=api`, histogram
`nyx_wss_ingress_seconds` tetap keluar dari `nyx-api` dan target relay hanya
menyajikan seri nol.

Alarmnya `NyxRelayDown` (`up{job="nyx-relay"} == 0`, 10 menit, grup
`nyx-relay` di `ops/prometheus/alerts.yml`). Ia sengaja tidak membedakan
`WSS_GATEWAY`: dengan `api` relay memang menganggur, tetapi proses yang mati
tetap kehilangan visibilitas — dan saat `relay`, matinya berarti klien yang
mundur dari WebTransport tidak punya jalur WSS sama sekali. Drill-nya punya tiga
kasus (`ops/prometheus/tests.yml`): menyala saat `up == 0`, diam saat hidup, dan
diam di host yang tidak menulis `nyx-relay.json`.

**Why the design is already replica-safe** (relay proses terpisah maupun gateway in-API)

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
   `nyx-api`. Jumlah replika mengikuti RAM host peran itu — di host 8 GB dengan
   Postgres/Redis bersama, ~4–6 replika muat; di topologi produksi (`docs/43`
   §43.6) Postgres dan relay ada di host sendiri, jadi batas itu bukan batas
   sistem.
5. The Rust WebTransport sidecar keeps its own session map per replica — if you ever
   run multiple sidecars, device targeting already tolerates unknown device IDs
   (continue-on-nonmatch), but presence fan-out assumes one sidecar; treat multi-sidecar
   as unsupported until it needs to exist.

## 10.11 Default tuning satu host (bukan batasan)

Nilai di bawah adalah default untuk **satu host gabungan** (dev/staging, setara
tier 4-host). Di tier 5-host (`docs/43` §43.6.4) setiap peran punya host sendiri,
jadi persentase RAM di sini dihitung ulang per host — bukan angka yang diwarisi
seluruh sistem. Owner ops di VPS; `deploy.yml` tidak mengelola
sysctl/Postgres/Redis.

**Sysctl / kernel**

- `vm.swappiness=10` — swap sebagai buffer darurat, bukan area kerja.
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

- `maxmemory 768mb` + `maxmemory-policy allkeys-lru` for the cache keyspace; rate-limit keys rely on `noeviction` semantics — keep them in a separate logical DB or ensure the LRU pool never contains them (docs/27 §27.1).
- Enable AOF persistence (`appendonly yes`, `appendfsync everysec`) — the bridge state is rebuildable but restarts are faster and pub/sub counter state survives.

**PM2 / Node**

- `deploy.yml` starts `nyx-api` with `-i max` (cluster = 1 worker per core) and `--max-old-space-size=1024`. Worst case ≈ core × 1 GB; bandingkan dengan RAM host peran itu — di topologi produksi (`docs/43` §43.6) Postgres dan Redis tidak berbagi host dengan API. Naikkan ke `1536` hanya kalau RSS benar-benar naik; jangan preemptive.
- The Rust sidecar's tokio runtime now gets real parallelism — leave `nyx-sidecar` as a single fork instance; it no longer competes with the API cluster for the one core.



## 10.12 Observability tanpa telemetry (added 2026-10-11, docs/30 WS-G)

Prinsipnya dari `docs/27` §27.7 dan `docs/30` §30.1: **hitung event, jangan
pernah identitas.** Yang menegakkan itu bukan disiplin penulis kode, melainkan
`server/src/utils/metrics.ts`:

1. Metrik wajib dideklarasikan lebih dulu (`defineCounter/Gauge/Histogram`) →
   tidak ada deret waktu yang lahir dari nilai runtime (kardinalitas tak
   terbatas adalah jalur exfil paling mudah).
2. Label wajib ada di deklarasi; nilai label wajib pendek (≤24 char) dan bukan
   bentuk UUID / heksadesimal ≥32 / base64url ≥22 / IPv4 / IPv6 / email.
3. Pelanggaran **ditolak lalu dihitung** di `nyx_metrics_rejected_total` →
   percobaan menaruh identitas ke metrik justru memicu alert
   (`NyxMetricsIdentityLeakAttempt`), bukan hilang diam-diam.

**Endpoint.** `GET /metrics` dilayani oleh HTTP listener terpisah yang hanya
bind loopback (`METRICS_HOST=127.0.0.1`, `METRICS_PORT=9464`; `0` = mati) —
**bukan** route Express: jalur publik ke Express (`/api`, `/uploads`,
`/.well-known` lewat nginx, dan `api.*` yang bahkan melewati nginx) sengaja tidak
pernah membawa endpoint metrik. pm2 cluster membuka satu port per worker
(`METRICS_PORT + NODE_APP_INSTANCE * 10`, jadi 9464, 9474, 9484, … — stride
10 menghindari sidecar :9465 dan KT :9466–:9469); job `nyx-api` di
`ops/prometheus/` memakai `file_sd` `/etc/prometheus/file_sd/nyx-api.json` yang
dibuat deploy dengan `scripts/metrics-targets.mjs` setelah pm2 start. Jangan
membuka port ini ke internet, dan jangan menambah relabel Prometheus yang
menyuntikkan header/query ke label.

**Metrik yang tersedia hari ini** (daftar ini harus sama dengan
`server/src/utils/metrics.ts` — aturan alert yang merujuk metrik tak terdeklarasi
akan ditolak lapis kontrak metrik di `scripts/drill-alerts.sh`):

| Metrik | Arti |
|---|---|
| `nyx_relay_ops_total{op,result}` | Operasi relay upstream (`accepted`/`blocked`/`unhandled`/`error`) per opcode |
| `nyx_security_blocks_total{op,reason}` | Blokir keamanan sesi/perangkat (`device_inactive`, `session_revoked`, `identity_missing`, `hardware_mismatch`) |
| `nyx_sweeper_duration_seconds{result}` | Durasi putaran sweeper |
| `nyx_sweeper_last_run_timestamp_seconds{result}` | Kapan sweeper terakhir selesai (termasuk yang gagal) |
| `nyx_sweeper_deleted_rows_total{kind}` | Baris dibersihkan (`refresh_token`, `session_key`, `account`, `subscription`, `story`) |
| `nyx_backup_ops_total{op,result}` | Operasi endpoint backup R2 (presign/unduh/hapus) per hasil — `docs/31` |
| `nyx_kt_writes_total{result}` | Penulisan entri log KT **v2**, per hasil (nama lama dipertahankan; `nyx_kt_v2_writes_total` dihapus 2026-10-28) |
| `nyx_kt_last_success_timestamp_seconds` | Unix timestamp penulisan log KT v2 terakhir yang **berhasil** (lag = selisihnya) |
| `nyx_kt_queries_total{result}` | Permintaan bukti lewat `/api/keys/kt/*`; `result="disabled"` = `KT_QUERY_URL` kosong (klien jatuh ke TOFU) |
| `nyx_kt_snapshot_upload_total{result}` | Unggahan arsip snapshot KT ke R2 (§10.13) |
| `nyx_kt_snapshot_deleted_total{result}` | Arsip snapshot KT yang dihapus karena retensi |
| `nyx_registration_guard_observed_total{action,reason}` | Hasil evaluasi guard registrasi (mode `shadow` = keputusan hipotetis) |
| `nyx_attestation_registration_total{result,reason}` | Hasil gerbang attestation saat pendaftaran (`accepted`/`rejected`/`missing`/`challenge_invalid`/`malformed`; `reason` = kode enum pendek, `unmapped` = kode baru yang belum dipetakan) |
| `nyx_attestation_roots_expired_certs` | Jumlah sertifikat di bundle root attestation yang sudah lewat `validTo` (alert `NyxAttestationRootExpired`) |
| `nyx_attestation_roots_next_update_timestamp_seconds` | `nextUpdate` FIDO MDS dari metadata bundle root (alert `NyxAttestationRootBundleStale`); seri tidak ada bila metadata tidak ada |
| `nyx_admin_cleanup_total{result}` | Pemanggilan `/api/admin/cleanup` — termasuk yang DITOLAK (`forbidden`, `rate_limited`) |
| `nyx_abuse_guard_enabled{guard}` | 1 = guard menyala saat boot, 0 = off (alert `NyxAbuseGuardDisabled`) |
| `nyx_client_version_rejected_total{result}` | Request ditolak gerbang versi (§10.14): `too-old` = versi terbaca tapi < minimum; `strict-no-header` = mutasi tanpa header saat `CLIENT_VERSION_REQUIRE_MUTATIONS=1` |
| `nyx_metrics_rejected_total{reason}` | Harus **selalu 0** di produksi; >0 = ada kode yang mencoba mengirim identitas ke metrik |
| `nyx_wss_capability_total{capability}` | Kapabilitas hasil negosiasi jalur WSS (socket.io), per kapabilitas — `none` = klien mengiklankan sesuatu yang tak dikenal gateway (`docs/29` §5.6). Seri datar = tidak ada klien yang mengiklankan apa pun, bukan "semua sudah v2" |
| `nyx_wss_ingress_seconds` (histogram) | Latensi ingress jalur **WSS**: dari event socket.io diterima sampai handler selesai (validasi + rate limit + perangkat + publish). Pembanding `nyx_transport_ingress_seconds` — lihat "Latensi jalur" di bawah. Rendah tanpa label → tetap dirender (bernilai 0) sejak boot, jadi `rate(..._count[15m])` = **0**, bukan "No data" |

**Metrik auditor log KT** (`server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go`,
exporter loopback terpisah di `NYX_KT_V2_AUDITOR_METRICS_ADDR`, default
`127.0.0.1:9469`) — scrape config-nya job `nyx-kt-auditor-v2`. Aturan privasinya sama (deklarasi dulu,
label enum, penolakan dihitung):

| Metrik | Arti |
|---|---|
| `nyx_kt_auditor_rounds_total{result}` | Putaran audit selesai: `ok` / `error` (layanan log tak menjawab) / `inconsistent` (**peristiwa keamanan**) |
| `nyx_kt_auditor_updates_verified_total` | Update log yang berhasil diverifikasi (detak log) |
| `nyx_kt_auditor_head_sends_total{result}` | Pengiriman tree head bertanda tangan, per hasil; `error` = `SetAuditorHead` ditolak/mati |
| `nyx_kt_auditor_tree_size` | Ukuran pohon menurut auditor (sudah diverifikasi) |
| `nyx_kt_auditor_head_tree_size` | Ukuran pohon pada tree head terakhir yang **DITERIMA** log (selisihnya = belum ditandatangani) |
| `nyx_kt_auditor_last_round_timestamp_seconds` | Putaran audit terakhir selesai (hasil apa pun) |
| `nyx_kt_auditor_last_consistent_timestamp_seconds` | Putaran terakhir yang seluruh buktinya konsisten |
| `nyx_kt_auditor_last_head_timestamp_seconds` | Tree head terakhir yang diterima log — **tidak ada** sebelum kiriman pertama berhasil |
| `nyx_kt_auditor_uptime_seconds` | Umur proses: pembeda "proses baru (head pertama masih menunggu irama)" dari "proses lama yang tak pernah menandatangani" |
| `nyx_kt_auditor_metrics_rejected_total{reason}` | Penjaga privasi sisi auditor; harus **selalu 0** |

**Metrik proses LOG KT** (`server/kt-query/cmd/nyx-kt-query-v2/metrics.go`,
exporter loopback terpisah di `NYX_KT_V2_METRICS_ADDR`, default `127.0.0.1:9468`)
— job `nyx-kt-query-v2`. Ini
proses yang **menulis** riwayat, bukan yang mengauditnya: kegagalannya fail-open
(registrasi tetap sukses tanpa jejak audit), jadi tidak ada satu pun error di
aplikasi yang menunjuk kemari:

| Metrik | Arti |
|---|---|
| `nyx_kt_query_writes_total{result}` | Penulisan entri oleh proses log sendiri; `ok`, `duplicate` (idempoten, **bukan** kegagalan), `invalid` (permintaan klien salah), `error` (pohon/basis data gagal) |
| `nyx_kt_query_reads_total{op,result}` | Operasi baca (`search`, `distinguished`, `monitor`, `config`, `head`, `health`); `not_found` dipisah dari `invalid`/`error` karena "belum ada di log" adalah jawaban sah |
| `nyx_kt_query_snapshot_total{result}` | Percobaan snapshot lokal; `ok` = arsip tersimpan **dan** terverifikasi |
| `nyx_kt_query_snapshot_last_timestamp_seconds` | Arsip lokal terverifikasi terakhir — **tidak ada** sebelum snapshot pertama (karena itu aturannya memakai `absent_over_time`) |
| `nyx_kt_query_distinguished_timestamp_seconds` | Timestamp anchor `distinguished` yang tersimpan; ditulis ulang setiap putaran yang berhasil, jadi seri yang diam = loop berhenti (§10.15) |
| `nyx_kt_query_tree_size` | Ukuran pohon menurut proses log |
| `nyx_kt_query_uptime_seconds` | Umur proses (pembeda restart cepat) |
| `nyx_kt_query_metrics_rejected_total{reason}` | Penjaga privasi sisi log; harus **selalu 0** |

Nama metrik `nyx_kt_query_*`/`nyx_kt_auditor_*` sengaja tidak diberi sufiks v2:
sejak log v1 pensiun hanya ada satu log, dan nama lama menjaga dashboard/alert
serta histori seri tetap berlaku.

**Metrik sidecar WebTransport** (`server/transport-sidecar/src/metrics.rs`,
`TRANSPORT_METRICS_ADDR`, default `127.0.0.1:9465`) — job `nyx-sidecar`. "Aplikasi
hidup" tidak berarti jalur ini hidup: klien yang gagal handshake **turun ke WSS
secara senyap** (`web/src/lib/transportMode.ts`), jadi tanpa metrik ini sidecar
boleh mati berhari-hari tanpa satu pun error di mana pun:

| Metrik | Arti |
|---|---|
| `nyx_transport_connections_total{result}` | Handshake masuk: `accepted` / `rejected` / `failed` |
| `nyx_transport_auth_total{method}` | Sesi terautentikasi (`ticket` / `bwh`) |
| `nyx_transport_auth_failures_total{reason}` | Gagal auth (`ticket_invalid`, `token_too_large`, `bwh_invalid`, `no_identifier`, `revoked`) |
| `nyx_transport_session_kicks_total` | Sesi lama diputus aturan satu-perangkat-aktif |
| `nyx_transport_rejected_frames_total{reason}` | Frame dibuang sebelum diteruskan (`chaff` = traffic-cover normal, bukan anomali) |
| `nyx_transport_relay_published_total{path}` | Frame yang **berhasil** diteruskan ke `nyx:upstream` (`bidi` / `uni` / `datagram`) |
| `nyx_transport_downstream_total{result}` | Pesan `nyx:downstream` (`delivered` / `no_session` / `dropped`) |
| `nyx_transport_bytes_total{direction}` | Byte payload per arah (`in` / `out`) |
| `nyx_transport_active_sessions` | Sesi WebTransport aktif saat scrape |
| `nyx_transport_uptime_seconds` | Umur proses (restart terlihat dari nilai yang turun) |
| `nyx_transport_ingress_seconds` (histogram) | Latensi ingress jalur **WebTransport**: dari frame klien utuh diterima sampai diteruskan ke Redis (`nyx:upstream`). Hop inilah satu-satunya bagian ingress yang dimiliki sidecar — lihat "Latensi jalur" di bawah |

Tidak ada `…metrics_rejected_total` di sisi sidecar: semua nilai label di sana
**bertipe enum** (bukan string bebas), jadi nilai berbentuk identitas tidak bisa
masuk by construction — berbeda dari dua exporter lain yang menerima string dari
pemanggil. Yang tetap berlaku sama: nama metrik wajib dideklarasikan lebih dulu,
sehingga salah tulis nama ketahuan dari lapis kontrak `scripts/drill-alerts.sh`.

**Catatan penting soal `increase()` dan restart** (akar satu alarm palsu nyata,
2026-10-16): `prom-client` (nyx-api) **baru membuat label child saat `.inc()`
pertama**, jadi setelah restart seri `{result="ok"}` bisa hilang dari eksposisi —
dan `increase()` atas seri yang tak ada = 0, sehingga pola
`increase(counter) == 0` menyala palsu. Kedua exporter Go/Rust di atas tidak
punya sifat itu: keduanya merender **seluruh** nilai enum bernilai 0 sejak awal
proses (`ALL` di `metrics.rs`, tabel nilai di `metrics.go`). Karena itu aturan
untuk keduanya boleh memakai `increase(...) > 0` ("ada kegagalan **baru**") tanpa
takut restart, dan justru itulah bentuk yang dipakai. Untuk metrik yang memang
hanya lahir dari peristiwa (nyx-api), polanya diganti **gauge yang diturunkan
dari kenyataan luar** (mis. daftar objek R2, `…_remote_latest_timestamp_seconds`)
— bukan counter, lihat §10.13.

**Pemasangan (ops di VPS).** Prometheus + Grafana + exporter node/postgres/redis
di host yang sama (`nyx-api` :9464, sidecar :9465, log KT v2 :9468, auditor KT
v2 :9469 — semuanya **loopback**). Teks ini adalah pemasangan **satu host**; di
tier 5-host target dipisah per host dan Prometheus pusat menerima remote-write
dari agent (lihat §10.1.2 + `ops/systemd/nyx-prometheus-agent.service`, lalu
unit host ops `nyx-prometheus-central` / `nyx-alertmanager` / `nyx-ntfy-relay` /
`nyx-grafana` — langkahnya di `ops/systemd/README.md`).

Alertmanager juga di-commit, tetapi **tanpa
rahasia**: `ops/alertmanager/alertmanager.yml` hanya menunjuk relay loopback,
dan topik ntfy hidup di EnvironmentFile 0600 di VPS (§10.12 sub-bagian
notifikasi).
Semua listener **loopback**: nginx tidak mem-proxy `/metrics`, `:9090`, maupun
`:3001` — jangan menambahkan route untuk itu.

```bash
# 1. Prometheus — config + aturan dari repo (bukan diedit di server)
install -d -m 755 /etc/prometheus /var/lib/prometheus /etc/prometheus/file_sd
install -m 644 ops/prometheus/prometheus.yml /etc/prometheus/
install -m 644 ops/prometheus/alerts.yml    /etc/prometheus/
promtool check config /etc/prometheus/prometheus.yml   # WAJIB: menolak config/aturan rusak
promtool test rules ops/prometheus/tests.yml           # kasus menyala + tidak-menyala
prometheus --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/var/lib/prometheus --web.listen-address=127.0.0.1:9090 \
  --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=2GB

# 2. Grafana — port 3001, karena 127.0.0.1:3000 sudah dipakai nyx-nginx.
#    Datasource + dashboard DIPROVISIKAN dari berkas (tanpa impor manual):
#      conf/custom.ini                     → http_addr=127.0.0.1, http_port=3001, path
#      provisioning/datasources/prometheus.yml → uid `prometheus` (WAJIB sama dengan
#                                                datasource.uid di JSON dashboard)
#      provisioning/dashboards/nyx.yml     → provider folder NYX, muat ulang 60 s
#      dashboards/nyx-overview.json        → SALINAN ops/grafana/dashboards/
#    Password admin + secret key cookie lewat GF_SECURITY_ADMIN_PASSWORD /
#    GF_SECURITY_SECRET_KEY (EnvironmentFile 0600), bukan di berkas config.

# 3. Exporter host: node_exporter :9100, postgres_exporter :9187, redis_exporter :9121
#    (job `node`/`postgres`/`redis` sudah ada di prometheus.yml; tanpa exporter ini
#     target-nya `up == 0` dan alert host/Redis menyala tanpa sebab nyata)
```

Verifikasi pemasangan (yang dibuktikan di sini: scrape **nyata**, bukan sekadar
proses hidup):

```bash
curl -s 127.0.0.1:9090/-/ready                       # "Prometheus Server is Ready."
curl -s 127.0.0.1:9090/api/v1/targets | grep -o '"health":"[a-z]*"' | sort | uniq -c
curl -s 127.0.0.1:9090/api/v1/rules   | grep -o '"name":"nyx[^"]*"' | wc -l   # 50 aturan
# Jumlah target nyx-api = jumlah worker pm2 (-i max); 0 bila METRICS_PORT=0.
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=count(up{job="nyx-api"})'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-kt-auditor-v2"}'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-kt-query-v2"}'
curl -s 127.0.0.1:9090/api/v1/query --data-urlencode 'query=up{job="nyx-sidecar"}'
# Semua target harus `up` — target yang mati TIDAK menyalakan alarm lain (aturan
# yang bergantung padanya "diam" karena tidak ada data), jadi `up` diperiksa eksplisit.
curl -s 127.0.0.1:9090/api/v1/targets | python3 -c 'import json,sys; [print(t["labels"]["job"], t["health"]) for t in json.load(sys.stdin)["data"]["activeTargets"]]'
curl -s 127.0.0.1:9090/api/v1/alertmanagers   # activeAlertmanagers TIDAK boleh kosong
curl -s 127.0.0.1:9093/-/ready                # "Alertmanager is Ready."
# Grafana (basic auth: admin + GF_SECURITY_ADMIN_PASSWORD)
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" 127.0.0.1:3001/api/health
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" \
  127.0.0.1:3001/api/datasources/uid/prometheus/health    # "Successfully queried…"
curl -s -u admin:"$GF_SECURITY_ADMIN_PASSWORD" '127.0.0.1:3001/api/search?type=dash-db'
```

**Pemasangan tanpa root** (dev/self-host, diverifikasi 2026-10-16): berkas dan
aturan yang **sama**, hanya path-nya di bawah `$HOME` — biner di
`~/nyx-selfhost/{prometheus,grafana}/bin`, config di `…/prometheus/conf`, data di
`…/prometheus/data`, unit `systemd --user`. Langkah lengkap + catatan lingkupnya
ada di `~/nyx-selfhost/README.md`; intinya identik dengan blok di atas.

**Dashboard yang di-commit** memakai metrik yang sama dengan alert — ambang di
panel dijaga identik dengan `alerts.yml` supaya tidak ada dua kebenaran. Panel
`nyx_metrics_rejected_total` (harus 0) dan `Redis key ter-evict` sengaja diberi
warna merah pada nilai > 0: keduanya berarti jaminan privasi/rate-limit sudah
bocor, bukan sekadar performa. Sejak 2026-10-16 dashboard punya baris **Key
Transparency (auditor mode 3 + log nyx-kt-query-v2)**: auditor hidup, umur tree head
terakhir **dan** umur proses (batang kedua — pembeda "proses baru" dari "tak
pernah menandatangani"), penjaga label identitas auditor, posisi pohon
(diverifikasi vs head yang diterima), tulis/baca log KT, putaran audit + head per
hasil, snapshot KT, dan umur tulis KT sukses terakhir. Sejak 2026-10-17 ada dua
baris lagi, sejajar dengan aturan alertnya: **Transport WebTransport
(`nyx-sidecar`)** — sidecar hidup, sesi aktif + handshake per hasil, auth gagal
per alasan, frame dibuang selain chaff — dan **Log KT: prosesnya sendiri
(`nyx-kt-query-v2`)** — proses hidup, tulisan per hasil, baca per operasi, umur
snapshot lokal, umur anchor `distinguished`, plus panel **ukuran pohon: pandangan
log vs auditor** (selisih yang melebar = auditor tertinggal, padahal itu satu-
satunya hal yang membuat log KT punya jaminan auditas).

Dua panel lama diperbaiki judulnya karena menyesatkan: "Eksporter metrik hidup"
kini menampilkan `up{job=~"nyx-.*"}` (keempat proses, bukan hanya nyx-api), dan
panel "Tulis/baca log KT" yang memakai `nyx_kt_writes_total`/`nyx_kt_queries_total`
kini berjudul **"… dari sisi API (nyx-api)"** — metrik itu milik server, sedangkan
yang PROSES log tulis ada di baris barunya. Dua hal berbeda: satu mengukur apa yang
dikirim server, satu mengukur apa yang benar-benar diterima log.

**Fuzz parser (gate §30.11 butir 4) — bukan bagian deploy, jalankan nightly:**
`pnpm --filter nyx-web run fuzz:parsers:hour` dan
`cd server/transport-sidecar && NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing`
(lihat docs/11 §11.1c). Per-PR cukup `cargo test` + kampanye pendek vitest.

**Load test relay:** `scripts/load/relay.k6.js` (500 VU, ambang p95 < 200 ms,
error < 1%). Pakai pembungkusnya, `scripts/load/run-relay-load.sh`: ia memeriksa
API hidup, menyiapkan akun+device+percakapan uji (`server/scripts/load-test-user.ts`,
idempoten), menjalankan **SMOKE 5 VU lebih dulu** (tanpa langkah ini, kegagalan
autentikasi/CSRF tampak seperti beban ringan — ditolak cepat tanpa menyentuh DB),
baru beban penuh. Skrip ini **menulis** pesan — jalankan hanya ke server uji,
bukan produksi. Terukur 2026-10-14 (500 VU): send p95 74,4 ms, fetch p95 68,8 ms,
`http_req_failed` 0%. Jalur biner WebTransport/WSS diukur terpisah lewat harness
browser (`docs/11`), karena k6 tidak punya WebTransport.

**Drill alert (gate M1) — jalankan sebelum percaya pada aturan apa pun:**

```bash
scripts/drill-alerts.sh                              # 4 lapis, promtool di-cache
METRICS_URL=http://127.0.0.1:9464/metrics scripts/drill-alerts.sh
SKIP_LIVE=1 scripts/drill-alerts.sh                   # tanpa exporter hidup
```

Empat lapis: config + kompilasi aturan → **`promtool test rules`** (kasus
menyala **dan** tidak-menyala per aturan) → kontrak metrik (nama `nyx_*` yang
dirujuk aturan **atau panel dashboard** harus ada **di salah satu dari empat
sumber deklarasi**: `server/src/utils/metrics.ts`,
`server/kt-query/cmd/nyx-kt-auditor-v2/metrics.go`,
`server/kt-query/cmd/nyx-kt-query-v2/metrics.go`,
`server/transport-sidecar/src/metrics.rs`) → cakupan drill (aturan baru wajib
punya kasus). Lapis terakhir opsional men-scrape `/metrics` nyata dari keempat
exporter. Kontrak untuk dashboard ditambahkan bersama panel baris transport/log
(2026-10-17): panel dengan nama metrik salah tulis **tidak** menghasilkan error
apa pun, hanya "No data" — dan "No data" di produksi paling sering dibaca
sekadar sebagai "sedang sepi". **Sebuah aturan yang merujuk metrik yang
salah tulis tidak akan pernah menyala dan tidak menghasilkan error apa pun** —
itu yang dicegah lapis ketiga. Ini juga jalan per-PR (job CI `alerts`, dan versi
scrape-nyata di job `e2e`).

Kelompok `nyx-transport` (6 aturan) dan `nyx-kt-query-v2` (5 aturan) ditambahkan
2026-10-17, saat kedua proses itu akhirnya punya exporter — justru keduanya
adalah kelas kegagalan **senyap**: sidecar yang mati hanya membuat klien turun ke
WSS, dan proses log yang mati hanya menghilangkan jejak audit (fail-open).
Keduanya berbagi dua aturan bentuk sama: `…Down` (proses/exporter hilang) dan
`…Restarting` (`changes(up[1h]) > 2` **atau** `resets(uptime[1h]) > 1`, karena
restart yang lebih cepat dari satu irama scrape tidak pernah terlihat sebagai
`up == 0`).

**Latensi jalur: WebTransport vs WSS (`…IngressSlow` + `…SlowerThanWss` + `…Unused`).**
Jalur cepat yang **melambat** tidak menghasilkan satu pun error: klien tidak tahu
ia sedang memakai jalur yang seharusnya lebih cepat, sidecar tetap `up`, dan
`…Down` diam — sampai handshake-nya gagal dan semua klien mundur ke WSS. Dua
aturan menutup jendela itu dengan dua histogram dari dua proses berbeda:

| Jalur | Metrik | Titik awal → titik akhir |
|---|---|---|
| WebTransport | `nyx_transport_ingress_seconds` (sidecar :9465) | frame klien utuh diterima → diteruskan ke Redis (`nyx:upstream`) |
| WSS | `nyx_wss_ingress_seconds` (nyx-api :9464, atau relay :9466 bila `WSS_GATEWAY=relay` — §10.10.0) | event socket.io diterima → handler selesai (validasi + rate limit + perangkat + publish) |

Cakupan keduanya **tidak identik, dan itu disengaja**: pekerjaan yang di jalur WSS
ada di dalam span-nya (rate limit, pemeriksaan perangkat) justru terjadi di proses
Node SETELAH hop yang diukur di sidecar. Jadi span WSS memuat lebih banyak
pekerjaan, dan aturan pembandingnya (`NyxTransportSlowerThanWss`, p95 WT > p95 WSS
selama 30 menit) hanya menyala ketika jalur cepat benar-benar sudah kehilangan
keunggulannya — arah yang salah untuk alarm palsu. Aturan `NyxTransportIngressSlow`
(250 ms) adalah jaring terakhir yang tidak bergantung pembanding.

Yang membuat perbandingan ini sah: **bucket kedua histogram wajib sama**
(`INGRESS_BUCKETS` di `server/transport-sidecar/src/metrics.rs` ↔
`WSS_INGRESS_SECONDS` di `server/src/utils/metrics.ts`). p95 dari dua histogram
dengan pembagian bucket berbeda tidak sebanding, dan itu tidak memunculkan error
apa pun — hanya perbandingan yang bohong. Keduanya juga **dirender bernilai 0
sejak proses hidup** (nol observasi), jadi panel laju menampilkan 0 dan penjaga
`rate(..._count[15m]) > 0` bekerja seperti yang dimaksud; kuantilnya sendiri
bernilai NaN sampai ada sampel pertama (`histogram_quantile` atas histogram kosong
memang tidak punya jawaban) — dan `NaN > ambang` bernilai salah, jadi tidak ada
alarm dari data yang belum ada.

Bentuk penurunan **ketiga** ditangkap `NyxTransportUnused`: sesi WT **pernah ada
lalu habis** sementara WSS terus melayani dan prosesnya masih `up`. Di sini tidak
ada yang melambat dan tidak ada yang mati — yang hilang adalah pemakaiannya, dan
keempat aturan transport lain (handshake, auth, frame, latensi) tetap diam;
fallback memang dirancang berjalan senyap, jadi tidak ada satu pun keluhan yang
muncul sampai seseorang kebetulan membuka dashboard. Penjaganya
`max_over_time(nyx_transport_active_sessions[1h]) > 0`: instalasi yang memang belum
pernah memakai jalur cepat (host ini salah satunya selama WT belum terjangkau dari
publik) tidak ikut berteriak, karena "selalu nol sejak awal" bukan penurunan.

Kelompok `nyx-kt-auditor-v2` (8 aturan) memisahkan kelas kegagalan yang tindakannya
berbeda: proses mati (`…Down`), hidup tapi tak maju (`…RoundStalled`), layanan log
tak terhubung (`…RoundFailing`), riwayat tidak konsisten (`…ProofInconsistent` —
insiden keamanan), head ditolak (`…HeadRejected`), dan dua pasangan yang saling
menutup: `…HeadStale` + `…Restarting`. Pasangan itu lahir dari drill 2026-10-16:
cabang "belum pernah ada tree head" pada `…HeadStale` **menyala 30 menit setelah
setiap restart** (head pertama memang menunggu irama tanda tangan), jadi
sekarang cabang itu dijaga `nyx_kt_auditor_uptime_seconds > 2 jam`; sementara
proses yang start ulang terus (umurnya selalu muda, jadi `…HeadStale` buta)
ditangkap `…Restarting` lewat `changes(up[1h])` **atau**
`resets(nyx_kt_auditor_uptime_seconds[1h])` — sinyal kedua untuk restart yang
lebih cepat dari satu irama scrape. Aturan yang menyala setiap deploy akan
berakhir diabaikan, dan itu sama saja dengan tidak ada aturan.

Kalau ingin mereproduksi gejalanya dengan tangan: matikan exporter →
`NyxMetricsExporterDown`; isi disk sampai <12% → `NyxHostDiskLow`; hentikan
sweeper → `NyxSweeperStale`.

**Notifikasi: Alertmanager → relay loopback → ntfy (ditambahkan 2026-10-17).**
Sampai blok `alerting:` ada di `prometheus.yml`, semua aturan di atas hanya
terlihat di UI `/alerts`: tidak ada yang diberi tahu, dan alarm yang tidak pernah
sampai sama saja dengan tidak ada. Blok itu menunjuk Alertmanager di loopback
(`127.0.0.1:9093`); dari sana notifikasi melewati `ops/alertmanager/ntfy-relay.mjs`
(127.0.0.1:9095) ke topik ntfy.

Kenapa relay, bukan receiver ntfy langsung: Alertmanager 0.34.1 tidak punya
receiver `ntfy` (`amtool check-config` → `field ntfy_configs not found`), dan
payload `webhook_configs` (JSON v4) bukan bentuk pesan yang terbaca di aplikasi
ntfy. Relay menerjemahkan payload itu → judul + pesan + prioritas (skala ntfy
1–5 dari label `severity`: `critical`→5, `high`→4, `warning`→3, `resolved`→2,
jadi kabar "sudah pulih" tetap terlihat tetapi tidak berkedip seperti alarm).
Yang **tidak** dikirim ke mana pun: topik dan token tidak pernah dicetak log
(`ntfy-relay.mjs` hanya mencatat panjang topik), dan isi alert hanya enum NYX
(job, severity, port, umur snapshot) — bukan identitas pengguna.

```bash
# 1. Biner + config (config TANPA rahasia — aman di-commit, disalin apa adanya)
install -m 644 ops/alertmanager/alertmanager.yml <conf-dir>/alertmanager.yml
amtool check-config <conf-dir>/alertmanager.yml          # WAJIB sebelum start

# 2. Topik ntfy di EnvironmentFile 0600 (BUKAN di config, jangan di repo)
install -m 600 ops/alertmanager/ntfy-relay.env.example \
                ~/nyx-selfhost/alertmanager/ntfy-relay.env   # lalu isi NTFY_TOPIC

# 3. Dua unit systemd: nyx-alertmanager (:9093) + nyx-ntfy-relay (:9095).
#    Port relay sengaja 9095, BUKAN 9094: 9094/tcp dipakai Alertmanager sebagai
#    listener gossip HA — memakai 9094 membuat prosesnya gagal start
#    (`listen tcp 0.0.0.0:9094: bind: address already in use`, terlihat 2026-10-17).
#    Cluster gossip juga dimatikan (`--cluster.listen-address=`) karena ini satu
#    instance tanpa HA — gossip hanya menambah port dan peringatan.

# 4. Verifikasi (bukan hanya "proses hidup")
node ops/alertmanager/ntfy-relay.mjs --self-test          # format pesan, tanpa jaringan
curl -s 127.0.0.1:9093/-/ready                            # "Alertmanager is Ready."
curl -s 127.0.0.1:9090/api/v1/alertmanagers               # activeAlertmanagers terisi
amtool alert add alertname=NyxChannelTest severity=critical \
  --alertmanager.url=http://127.0.0.1:9093                # uji ujung-ke-ujung
```

Langkah 4 terakhir adalah satu-satunya bukti yang benar: alert uji harus benar-
benar sampai ke perangkat. Jurnal relay mencatat `terkirim: "1 firing: …"`
untuk setiap kiriman yang diterima ntfy, jadi kegagalan jaringan tidak bisa
menyamar sebagai "sudah dikirim".

Aturan routing & peredaman yang dipakai (`ops/alertmanager/alertmanager.yml`):
`critical` dikirim seketika (`group_wait: 0s`, ulang tiap 1 jam), `high` setelah
1 menit (ulang tiap 2 jam), sisanya 30 detik (ulang tiap 4 jam) — `repeat_interval`
sengaja tidak lebih lama dari itu supaya alarm yang menyala berhari-hari (mis.
guard OFF) tidak terlupakan. Empat inhibit rule mencegah notifikasi turunan yang
menyesatkan: (a) proses/exporter yang mati (`NyxMetricsExporterDown`,
`NyxKtAuditorDown`, `NyxKtQueryDown`, `NyxTransportSidecarDown`) meredam semua
alarm `high`/`warning` berbasis metriknya — nilai yang "diam" tidak lagi berarti
"sehat"; (b) `…Restarting` meredam `…HeadStale` (auditor) dan lonjakan
auth/frame (sidecar), karena keduanya gejala dari satu sebab yang sama.

**Residual yang disadari:** topik ntfy default memakai server publik `ntfy.sh`,
jadi judul+ringkasan alert melewati pihak ketiga (tidak ada identitas pengguna di
dalamnya, dan topik bisa diset ke instance sendiri lewat `NTFY_URL`). Satu server
ntfy yang mati juga berarti notifikasi berhenti tanpa alarm — itu sebabnya
`up{job="prometheus"}` tidak dipakai sebagai alarm (Prometheus yang mati tidak
bisa mengalarmkan dirinya sendiri).

## 10.13 Operasional harian: pembersihan & snapshot log KT (added 2026-10-14)

Dua pekerjaan latar ini berjalan tanpa intervensi, tetapi **keduanya gagal secara
senyap kalau tidak dipantau** — karena itu metriknya wajib ada di dashboard.

**Pembersihan basis data.** Cron `jobs/systemSweeper.ts` (00:00) dan endpoint
manual `POST /api/admin/cleanup` (header `x-admin-key`) menjalankan **kode yang
sama** (`jobs/cleanup.ts`): refresh token kadaluarsa/revoked, session key
kadaluarsa/basi (> 30 hari), dead-man's switch (akun dorman, baris ter-sealnya,
lampiran R2 lewat ledger, dan backup `.nyxbak`), langganan jatuh tempo → FREE,
story kadaluarsa (media R2 dihapus sebelum barisnya). Setiap langkah diisolasi: satu
tabel yang gagal tidak menahan langkah lain, dan kegagalannya dilaporkan per
langkah.

**Pembersihan pesan (tiap menit).** `jobs/messageSweeper.ts` berjalan
`* * * * *` dengan `noOverlap`: menghapus pesan yang sudah lewat `expiresAt`
**dan** semua pesan yang lebih tua dari **14 hari** (retensi tetap, bukan
pengaturan per-pesan), lalu memberi tahu klien lewat event
`message:deleted_batch` supaya barisnya hilang dari UI tanpa menunggu reload.
Job ini tidak muncul di metrik sweeper harian — kalau retensi macet, satu-satunya
gejala adalah tabel `Message` yang tumbuh. Urutannya `expiresAt` paling lama
dulu (NULL = baris >14 hari, didahulukan) dan satu run menguras sampai 20 halaman
× 500 baris (10.000 pesan/menit); kalau batas itu tercapai, log menulis
`Message Sweeper mencapai batas … halaman`. Backlog yang terus tersisa berarti
burst kedaluwarsa > 10k/menit — naikkan batas, jangan mengandalkan run berikutnya.

- Respons endpoint memuat hitungan per jenis + `errors`. **HTTP 500 bila ada
  langkah gagal** — jangan membaca 200 sebagai "semua bersih".
- Metrik: `nyx_sweeper_last_run_timestamp_seconds{result}` (alert
  `NyxSweeperStale`), `nyx_sweeper_deleted_rows_total{kind}`,
  `nyx_sweeper_duration_seconds`.
- **Endpoint ini destruktif** — sejak 2026-10-15 ia benar-benar menghapus baris
  (sebelumnya stub yang hanya menjawab "Cleanup triggered"). Pengamanannya:
  rahasia khusus `ADMIN_CLEANUP_SECRET` (fallback `CHAT_SECRET`), allow-list IP
  opsional `ADMIN_CLEANUP_IP_ALLOWLIST`, rate limit 5/jam per IP, dan metrik
  `nyx_admin_cleanup_total{result}` (`ok`/`partial`/`error`/`forbidden`/
  `rate_limited`) — jadi pemanggilan yang **ditolak** pun terlihat, bukan senyap.
- Jalur manual untuk operator (rahasia khusus dulu, fallback `CHAT_SECRET`):
  `curl -sS -X POST -H "x-admin-key: $ADMIN_CLEANUP_SECRET" https://api.nyx-app.my.id/api/admin/cleanup`

**Snapshot log Key Transparency.** Log KT hanya ada di LevelDB milik
`nyx-kt-query-v2` (§10.15). Setel `NYX_KT_V2_SNAPSHOT_DIR` di service itu (mis.
`/var/lib/nyx/kt-v2-snapshots`) untuk menyalakan arsip harian:

1. Penulisan dijeda (mutex yang sama dengan penulis log), direktori LevelDB
   disalin, salinan **dibuka ulang** dan tree head + root-nya dibandingkan dengan
   pohon hidup. Beda → arsip dibuang, langkah dilaporkan gagal, `latest.json`
   tidak ditulis. Snapshot yang belum terverifikasi tidak pernah diunggah.
   Manifes juga mencatat **auditor head** yang ikut tersimpan
   (`auditorName`/`auditorTreeSize`/`auditorTimestamp`). Kosong = auditor belum
   menandatangani head saat arsip dibuat, sehingga instance hasil pulih butuh
   auditor berjalan lebih dulu (`docs/39` §39.5d). Proses log menulis peringatan
   saat itu terjadi; snapshot tetap dibuat (menghentikannya justru menghapus
   jalur pemulihan tepat saat risikonya naik).
2. Arsip `kt-snapshot-<waktu>Z.tar.gz` + `latest.json`; arsip lokal dipangkas ke
   `NYX_KT_V2_SNAPSHOT_KEEP` (default 7).
3. Proses server NYX (`KT_SNAPSHOT_DIR` di `.env`) mengunggah arsip terbaru ke R2
   tiap 03:30 (`kt-snapshots/<nama arsip>`, kredensial objek hanya di sana),
   idempoten, dan menghapus objek lebih tua dari **30 hari**.

- Metrik: `nyx_kt_snapshot_upload_total{result}` (alert bila `error` bertambah)
  dan `nyx_kt_snapshot_deleted_total`.
- Tanpa `KT_SNAPSHOT_DIR`, job log satu peringatan dan tidak mengunggah apa pun —
  ini kondisi yang harus terlihat, bukan dianggap normal.
- **Latihan pemulihan: otomatis lagi sejak 2026-10-29.** `bash
  scripts/kt-v2-restore-drill.sh` (11 langkah, job CI `kt-recovery-v2`) menulis
  lewat penulis produksi, menunggu snapshot terverifikasi, menghapus DB,
  memulihkan **hanya** dari arsip, memverifikasi bukti dengan
  `transparency.VerifySearch`, lalu membuktikan log bisa tumbuh tanpa memutus
  anchor pra-bencana — ditambah empat kontrol negatif dan skenario rollback.
  Prosedur manual (bila drill tidak bisa dijalankan) ada di `docs/39` §39.5b:
  hentikan layanan (LevelDB single-process), pindahkan DB hidup, ekstrak arsip,
  `-check` **lalu bandingkan treeSize/root** (`-check` exit 0 saja bukan bukti
  integritas), jalankan layanan, **jalankan auditor**, baru verifikasi klien.
  Mode `--bundle <file.tar.gz.age>` (bundle backup nyata) disiapkan untuk operator.

## 10.14 Versi klien minimum (`MIN_CLIENT_VERSION`) — added 2026-10-15, R2

Sejak 2026-10-10 envelope distribusi sender-key **v0/v1 tidak lagi dibaca** dan
metadata grup non-v2 menjadi `null`. Klien yang masih memegang bundel lama
(cache service worker/PWA) karena itu kehilangan pesan grup — sebelumnya **tanpa
gejala apa pun**. Dua sisi memperbaikinya:

- **Sisi klien:** drop itu sekarang terlihat (pesan sistem + toast, kunci i18n
  `common:security_legacy_group_key`) dan service worker baru **memaksa satu kali
  muat ulang** per tab per sesi, jadi bundel lama tidak bertahan diam-diam.
- **Sisi server:** gerbang versi klien. Klien mengirim
  `x-nyx-client-version: <versi build>` di setiap request REST; bila
  `MIN_CLIENT_VERSION` diset dan versi klien lebih kecil, request ditolak
  **`426 CLIENT_TOO_OLD`** dengan pesan "perbarui aplikasi" (metrik
  `nyx_client_version_rejected_total{result="too-old"}`).

Dua kelonggaran yang disengaja — jangan "perbaiki" tanpa alasan kuat:

1. **Kosong = gerbang mati.** Tanpa `MIN_CLIENT_VERSION`, tidak ada yang ditolak.
2. **Tanpa header versi = lolos (fail-open).** Semua klien yang dirilis sebelum
   3.0.0 tidak mengirim header ini; menolaknya berarti mematikan basis pengguna
   yang sudah ada. Konsekuensinya gerbang ini mengikat **mulai 3.0.0**, jadi ia
   bukan pengganti catatan migrasi/pemberitahuan rilis.

**Mode ketat untuk mutasi ([D1] 2026-10-27).** Karena kelonggaran #2 membuat
penyerang bisa lolos hanya dengan tidak mengirim header, gerbang ini **tidak**
bisa dipakai sebagai kontrol keamanan apa adanya. Setel
`CLIENT_VERSION_REQUIRE_MUTATIONS=1` bila gerbang perlu mengikat:

- **Mutasi** (`POST`/`PUT`/`PATCH`/`DELETE`, plus metode tak dikenal) tanpa header
  versi yang bisa diurai → `426 CLIENT_VERSION_REQUIRED`
  (`nyx_client_version_rejected_total{result="strict-no-header"}`).
- **Baca** (`GET`/`HEAD`/`OPTIONS`) tetap lolos: klien lama masih bisa memuat
  data dan melihat pesan "perbarui aplikasi" saat mencoba menulis, alih-alih
  kehilangan akses baca sekaligus. Versi yang **menyatakan diri** dan terlalu tua
  tetap `CLIENT_TOO_OLD` di metode apa pun.

Default kosong = perilaku lama persis (fail-open), jadi menyalakannya adalah
keputusan operator, bukan efek samping upgrade. Urutan yang aman: umumkan rilis →
set `MIN_CLIENT_VERSION` lebih dulu dan pantau `too-old` → setelah metrik itu
datar (klien sudah mengirim header), baru set `CLIENT_VERSION_REQUIRE_MUTATIONS=1`.

`/api/health` tidak pernah digerbang (probe liveness). Endpoint ops seperti
`/api/admin/cleanup` dipanggil `curl` tanpa header versi; dengan mode ketat ia
**ikut ditolak** (POST tanpa header) — setel header versi di perintah ops atau
lakukan pemeliharaan sebelum menyalakan mode ini.

**Yang dilihat pengguna.** Klien web tidak menampilkan 426 sebagai toast: kedua
kode (`CLIENT_TOO_OLD`, `CLIENT_VERSION_REQUIRED`) masuk ke store
`web/src/store/clientVersionGate.ts` dan dirender sebagai layar penuh
(`web/src/pages/ClientVersionRequiredPage.tsx`) yang menyebut build yang dipakai
+ minimum dari server, dengan tombol muat ulang. `too-old` **tidak** bisa
ditutup (semua request gagal); `version-required` bisa ditutup untuk melanjutkan
membaca, dan layar tidak berkedip terbuka lagi pada setiap percobaan kirim.
Konsekuensi operasional: lonjakan `strict-no-header` di metrik akan tampak
sebagai layar pada klien, bukan sekadar toast yang lewat.

**Urutan menaikkan angka ini saat rilis breaking berikutnya:** umumkan dulu →
beri jeda minimal satu siklus rilis (biar PWA pengguna memperbarui diri) → baru
naikkan `MIN_CLIENT_VERSION` ke versi rilis sebelumnya → pantau
`nyx_client_version_rejected_total` (lonjakan = masih ada klien lama); turunkan
kembali ke kosong bila lonjakannya besar dan pesan-pesannya belum sampai.

## 10.15 Layanan Key Transparency v2 (`nyx-kt-query-v2`) — added 2026-10-15, v1 pensiun 2026-10-28

Log KT tidak ada di Postgres dan tidak di R2: ia hidup di LevelDB yang **dimiliki
satu proses** — `server/kt-query/` (Go), dijalankan sebagai `nyx-kt-query-v2`.
Dua alasan bentuknya begitu (layanan query upstream tidak bisa melayani nilai log
NYX; LevelDB menolak dibuka dua proses) ada di `server/kt-query/README.md` —
baca itu sebelum menyentuh service ini.

Sejak 2026-10-28 hanya ada **satu** log (`docs/38`): penulis v1, layanan v1,
auditor v1, `nyx-kt-check`, dan drill v1 dihapus. `deploy.yml` mematikan +
menghapus unit v1 (`nyx-kt-query`, `nyx-kt-auditor`) yang masih `enabled` di VPS
sebelum men-deploy v2; LevelDB v1 dibiarkan di disk untuk arsip operator
(`docs/39`). `KT_SERVER_URL` sisa di `.env` hanya memicu satu peringatan boot dan
diabaikan.

**Bangun** (dari vendor, tanpa jaringan dan tanpa checkout upstream):

```bash
server/kt-query/build.sh          # → nyx-kt-query-v2 + nyx-kt-auditor-v2 + nyx-kt-v2-init + nyx-kt-v2-check
server/kt-query/build.sh test     # go vet + go test
```

`nyx-kt-v2-check` adalah verifier eksternal (pengganti `nyx-kt-check` v1):
`config`/`head`/`verify-search`/`tree-size`/`audit`, dengan berkas **anchor**
klien. Ia dipakai drill pemulihan (`scripts/kt-v2-restore-drill.sh`, 11 langkah,
CI job `kt-recovery-v2`) dan bisa dipakai operator untuk memeriksa instance
yang sedang pulih — prosedur lengkapnya di `docs/39` §39.5.

**Jalankan** (semua listener loopback; config YAML berisi kunci ML-DSA + `db.file`):

```bash
nyx-kt-query-v2 \
  -config /etc/nyx/kt-v2/config.yaml \
  -read-addr 127.0.0.1:8089 \
  -write-addr 127.0.0.1:8088 \
  -auditor-addr 127.0.0.1:8087 \
  -snapshot-dir /var/lib/nyx/kt-v2-snapshots
```

Flag/env lengkap (`-config`/`KT_V2_CONFIG_FILE`, `-read-addr`/`NYX_KT_V2_QUERY_ADDR`,
`-write-addr`/`NYX_KT_V2_WRITE_ADDR`, `-auditor-addr`/`NYX_KT_V2_AUDITOR_ADDR`,
`-snapshot-dir`/`NYX_KT_V2_SNAPSHOT_DIR`, `NYX_KT_V2_SNAPSHOT_INTERVAL`,
`NYX_KT_V2_SNAPSHOT_KEEP`, `-metrics-addr`/`NYX_KT_V2_METRICS_ADDR`, `-check`,
`-expect-size`/`-expect-root` — pasangan terakhir hanya berlaku bersama `-check`:
head hasil ekstrak dibandingkan dengan manifes arsip, karena `-check` exit 0
sendiri tidak membuktikan integritas (`docs/39` §39.5d))
ada di `server/kt-query/README.md`; sisi server NYX memakai `KT_V2_SERVER_URL`
(tulis, `:8088`) dan `KT_QUERY_URL` (baca, `:8089`).

Perannya hari ini:

- **Satu-satunya penulis log** — protokolnya tetap
  `KeyTransparencyTestService.Update`, nilai selalu format v2 (ML-DSA-65).
- **Penyaji bukti** untuk `/api/keys/kt/*` (proxy loopback dari Express) →
  verifikasi di klien WASM (`docs/34`). Config hanya `abiVersion: 2`.
- **Pembuat arsip snapshot terverifikasi** yang diunggah server NYX ke R2 (§10.13).
- **Layanan auditor pihak ketiga** di listener terpisah (`:8087`), dan auditor
  nyatanya `nyx-kt-auditor-v2` (unit `ops/systemd/nyx-kt-auditor-v2.service`).
  Log berjalan **mode 3** begitu `api.auditors` diisi: klien mewajibkan auditor
  head yang segar, dan auditor yang berhenti > 7 hari membuat klien menolak head
  (jadi prosesnya bagian dari ketersediaan verifikasi kunci, bukan hiasan).
  Pemasangan ada di `ops/systemd/README.md`.

**Deploy: otomatis, termasuk bootstrap pertama.** Unit-nya ada di repo
(`ops/systemd/nyx-kt-query-v2.service` + template
`nyx-kt-query-v2.env.example` + `ops/systemd/README.md`):

| Bagian | Siapa yang mengerjakan |
|---|---|
| Build binary dari vendor (`nyx-kt-query-v2`, `nyx-kt-auditor-v2`, `nyx-kt-v2-init`) | `deploy.yml` (CI) |
| Salin binary + `ops/systemd/` ke VPS, segarkan unit, `daemon-reload` | `deploy.yml` |
| Matikan + hapus unit v1 yang masih `enabled` (pensiun, `docs/38`) | `deploy.yml` |
| Bootstrap v2: `nyx-kt-v2-init` (config + kunci ML-DSA di VPS), salin env contoh, `enable` kedua unit, isi `KT_V2_SERVER_URL`, `pm2 restart --update-env` | `deploy.yml` (bila `/etc/nyx/kt-v2/config.yaml` belum ada) |
| Restart + verifikasi (`is-active`, `/healthz`) bila unit `enabled`; gagal ⇒ deploy merah | `deploy.yml` |
| Restart `nyx-kt-auditor-v2` setelah log hidup (bila unit auditor `enabled`) | `deploy.yml` |
| Simpan binary sebelumnya sebagai `nyx-kt-query-v2.prev` | `deploy.yml` |
| Isi `KT_V2_SERVER_URL` / `KT_QUERY_URL` / `KT_SNAPSHOT_DIR` di `/root/nyx-app/.env`, lalu `pm2 restart nyx-api` | **owner ops, sekali** (deploy mengisi `KT_V2_SERVER_URL` sendiri) |

Aturan yang tidak boleh dilanggar:

1. **systemd, bukan pm2, dan hanya satu proses.** Service ini memegang flock
   LevelDB; dua proses (mis. satu di pm2 + satu di systemd) mati dengan
   `resource temporarily unavailable`.
2. Jangan pernah membuka `:8088`/`:8089`/`:8087` ke publik: hanya `nyx-api`
   lewat loopback yang boleh menulis/membaca (§10.9 step 2).
3. Config YAML + kunci log hidup di `/etc/nyx/kt-v2/` (mode `0600`, §10.7) —
   **tidak** di repo dan **tidak** di DB. Jangan regenerate setelah produksi:
   kunci itu identitas log, dan menggantinya membuat semua bukti lama tak bisa
   diverifikasi klien (`nyx-kt-v2-init -force` menghapusnya — jangan).
4. `-check` membuka basis data ⇒ hentikan service dulu (§10.5 butir 8).
5. Kalau `db.file`/`-snapshot-dir` tidak di dalam `ReadWritePaths` unit
   (`/var/lib/nyx/kt-v2`, `/var/lib/nyx/kt-v2-snapshots`), service mati dengan
   "read-only file system" — tambahkan path-nya di unit, jangan melepas
   hardening-nya.
6. Service ini mengekspos `/metrics` di loopback (`NYX_KT_V2_METRICS_ADDR`,
   default `127.0.0.1:9468`, job scrape `nyx-kt-query-v2`). Alamat non-loopback
   ditolak saat start. Tambahkan job scrape **bersamaan** dengan exporter-nya
   hidup, jangan sebelumnya (`up == 0` palsu).
7. Pin upstream naik = `scripts/vendor-signal.sh` + `go mod vendor`
   (`server/kt-query/README.md`); vendor-nya ikut di-commit dan dibuktikan bisa
   dibangun oleh job CI `build`.
8. Rollback ke log v1 **bukan** env flip: klien menolak ABI 1 dan penulis v1
   sudah dihapus — itu butuh redeploy commit sebelumnya (`docs/38` §38.3).

## 10.16 Guard anti-abuse registrasi (WS-H) — menyalakan & memantau (added 2026-10-16)

Pendaftaran massal (sybil) ditahan berlapis **tanpa PII**: tidak ada IP mentah
yang disimpan, tidak ada CAPTCHA baru, tidak ada ML atas data pribadi. Semua
lapisan default **mati**, jadi deployment produksi yang lupa menyalakannya
tampak sehat — karena itu §10.16 ini ada, dan kenapa boot-nya berisik.

**Menyalakan (urutan yang disarankan).**

1. **Ukur dulu, jangan blokir:** `ABUSE_REGISTRATION_GUARD=shadow`. Guard
   menghitung **semua** lapisan persis seperti mode `on`, tetapi tidak menahan
   siapa pun; keputusan hipotetisnya terlihat di
   `nyx_registration_guard_observed_total{action="would_block"|"would_attest"|"allowed"}`
   + log `[RegistrationGuard][shadow]` (hanya angka counter, tanpa identitas).
   Yang diukur: berapa pengguna **sah** yang akan tertahan (mis. kantor ber-NAT
   besar yang ramai dalam 10 menit).
2. **Isi tabel ASN:** `ASN_DB_FILE=/etc/nyx/asn-blocks.csv` (ekspor
   `GeoLite2-ASN-Blocks-IPv4/6.csv`, dua kolom pertama `network,asn_number`).
   Tanpa berkas ini lapisan per-ASN dilewati (fail-open) dan `would_attest`
   tidak pernah bisa menyala — jadi mode shadow tanpa ASN bukan pengukuran penuh.
3. **Nyalakan:** `ABUSE_REGISTRATION_GUARD=on`. Batas: sumber (IP ter-HMAC)
   20/jam, instalasi 10/jam, ASN **100/jam** (akun ke-100 ditahan) → `429
   REGISTRATION_BURST_LIMIT`; burst ASN ≥25/10 menit → **wajib attestation
   perangkat** (`428 ATTESTATION_REQUIRED`), bukan blokir.
4. **Attestation (opsional, paling keras):** `ABUSE_REQUIRE_ATTESTATION=on`
   mewajibkan attestation perangkat untuk **semua** akun baru. Kebijakan
   format/root/AAGUID lewat `ABUSE_ATTESTATION_*` (§10.6).

   Perlu diketahui sebelum menyalakannya: passkey default di Android/iOS adalah
   **kredensial tersinkron** (`fmt: none`, `multiDevice`) — Chrome/Safari sengaja
   tidak melampirkan attestation perangkat, dan desktop Linux tidak punya
   platform authenticator sama sekali. Kebijakan ketat karena itu hanya bisa
   dipenuhi security key FIDO2 atau perangkat berbiometrik yang membuat
   kredensial device-bound. Bila mayoritas pengguna memakai passkey, pilih
   **mode passkey** secara sadar: `ABUSE_ATTESTATION_ALLOW_NONE=on`,
   `ABUSE_ATTESTATION_ALLOW_SYNCED=on`, dan `none` ditambahkan ke
   `ABUSE_ATTESTATION_FORMATS`. Gate lalu = "punya authenticator WebAuthn ber-UV"
   (bukan bukti silikon), sybil resistance bertumpu pada Turnstile +
   `ABUSE_REGISTRATION_GUARD`, dan akun lewat jalur itu dibuat
   `isVerified=false` sehingga fitur ber-verifikasi tetap tertutup. `ALLOW_SELF`
   dan `ALLOW_UNVERIFIED_CHAIN` tetap hanya untuk test.
5. **Root perangkat nyata (wajib untuk `packed`/`tpm`/`android-key`/`apple`):**
   `x5c` dari TPM/Windows Hello, Android Key Attestation, YubiKey, dan Apple
   biasanya berhenti di **intermediate** — root-nya tidak ikut. Dengan
   `ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN=off` (default), rantai seperti itu
   ditolak kecuali root-nya dipin:

   ```bash
   # unduh + VERIFIKASI JWS FIDO MDS, lalu ambil root Android & Apple;
   # filter: hanya CA, hanya yang masih berlaku, entri MDS kompromi dibuang.
   # Metadata nextUpdate ikut ditulis ke <bundle>.meta.json (dipakai peringatan
   # boot + alert). Tanpa restart: bundle dibaca ulang berdasarkan mtime.
   node scripts/attestation-roots.mjs refresh --out /etc/nyx/attestation-roots.pem
   node scripts/attestation-roots.mjs check --bundle /etc/nyx/attestation-roots.pem
   # lalu set ABUSE_ATTESTATION_ROOTS_FILE=/etc/nyx/attestation-roots.pem
   # (fingerprint ABUSE_ATTESTATION_ROOTS hanya cukup untuk root yang ikut di x5c)
   ```

   Rantai JWS MDS diverifikasi terhadap kunci leaf `x5c` (RS256/ES256), dan
   fingerprint rantainya dipin di metadata (TOFU) — perubahan rantai adalah
   error kecuali `--accept-new-mds-chain`; `--mds-root <pem>` menutup celah itu
   dengan anchor GlobalSign yang dipin operator. Sertifikat yang bukan CA dan
   yang kedaluwarsa **dibuang** (tidak bisa memverifikasi tanda tangan baru),
   dan seluruh root milik entri MDS berstatus `REVOKED`/
   `ATTESTATION_KEY_COMPROMISE`/`USER_KEY_*`/`USER_VERIFICATION_BYPASS`
   dibuang. Detail alur, sumber sertifikat, dan rotasinya:
   `ops/attestation/README.md`.

   Jalankan `check` (atau `refresh`) berkala — mis. cron mingguan — karena
   MDS memberi `nextUpdate` yang harus disegarkan sebelum tanggal itu. Boot akan
   memperingatkan bila attestation ketat menyala tanpa root dipin, bila
   `ALLOW_UNVERIFIED_CHAIN=on` (menerima self-signed buatan siapa pun sebagai
   "hardware"), bila metadata bundle tidak ada, bila `nextUpdate` MDS sudah/
   hampir lewat (≤30 hari), bila bundle memuat root kedaluwarsa, atau bila
   sha256 bundle berbeda dari yang dicatat metadata (diganti manual).
6. `TURNSTILE_SECRET_KEY` tetap wajib (pendaftaran menolak tanpa token sah).

**Memantau.** Gauge `nyx_abuse_guard_enabled{guard="registration"|"attestation"}`
(1 = menahan; mode `shadow` dihitung **0** karena ia tidak menahan) + alert
`NyxAbuseGuardDisabled`. Peringatan boot (`utils/startupSignals.ts`) menyebut
lingkungan produksi tanpa guard/attestation. Riwayat keputusan guard:
`nyx_registration_guard_observed_total`; blokirnya: `nyx_security_blocks_total`
+ `nyx_relay_errors_total{result}`.

**Gerbang attestation sendiri** punya empat alert, karena kegagalannya tidak
pernah terlihat sebagai error server — hanya `403 ATTESTATION_REJECTED: <KODE>`
per percobaan, atau bundle root yang diam-diam basi:

| Alert | Menyala saat | Tindakan |
|---|---|---|
| `NyxAttestationRootNotTrusted` | ada penolakan `reason="root_not_trusted"` (1 jam) | segarkan bundle (`refresh`) atau pin fingerprint vendor; jangan longgarkan `ALLOW_UNVERIFIED_CHAIN` |
| `NyxAttestationRejectionRateHigh` | >50% dari (accepted+rejected) ditolak selama 30 menit **dan** ≥3 penolakan/jam | kode alasan di body 403: `format_not_allowed`/`synced_authenticator`/`user_verification` = kebijakan vs perangkat; `root_not_trusted`/`certificate_expired` = bundle |
| `NyxAttestationRootExpired` | `nyx_attestation_roots_expired_certs > 0` selama 1 jam | `refresh` lalu restart `nyx-api` (gauge diisi saat boot) |
| `NyxAttestationRootBundleStale` | `nextUpdate` MDS di metadata sudah lewat | `refresh` sebelum perangkat baru mulai ditolak `root_not_trusted` |

`nyx_attestation_registration_total{result,reason}` adalah sumber utama untuk
diagnosis: `reason` hanya kode enum pendek (`root_not_trusted`,
`certificate_expired`, `synced_authenticator`, …), jadi angka ini aman dipantau
tanpa memuat identitas siapa pun. Alasan yang belum dipetakan masuk `unmapped`.

**Menjaga bucket tetap segar.** `refresh` menulis metadata berisi `nextUpdate`
MDS; `check` memperingatkan bila tanggal itu lewat atau bundle memuat root
kedaluwarsa. Jadwalkan mingguan (contoh):

```bash
0 4 * * 1 cd /opt/nyx && node scripts/attestation-roots.mjs refresh \
  --out /etc/nyx/attestation-roots.pem >> /var/log/nyx-roots-refresh.log 2>&1
```

Bundle dipakai tanpa restart (cache `path + mtime`), tetapi **gauge** dan
peringatan boot hanya diperbarui saat proses start — restart `nyx-api` setelah
refresh bila ingin alert ikut segar.

**Rollback.** Kembalikan env ke `off` lalu restart `nyx-api` — tidak ada state
yang perlu dibersihkan. Counter guard ber-TTL (1 jam / 10 menit) dan key-nya
adalah **HMAC pepper** dari IP/ASN/instalasi, bukan nilai mentah.

**Yang tidak boleh diregresikan.** Semua key Redis yang menyebut klien harus
tetap ter-pepper: `regburst:src|inst|asn|asnfast`, `pow:user|inst|fp|ip`
(`powRateKey`), dan key limiter `express-rate-limit` (`clientIpTag`). Snapshot
Redis karena itu tidak bisa dipakai untuk mengenumerasi alamat pengguna —
mengganti salah satunya kembali ke IP mentah = membatalkan kriteria audit WS-H
(`docs/30` §30.12).

**Sisa yang disadari:** pengukuran false-positive lapangan (langkah 1) butuh
trafik produksi nyata. Attestation browser sudah diuji E2E (2026-10-17) dengan
authenticator platform virtual Chromium pada kebijakan ketat + sertifikat uji
dipin: `428` → upacara WebAuthn → `201` dengan `isVerified` + baris
`Authenticator`. Yang **belum** dibuktikan: kunci privat di dalam silikon
sungguhan (TPM/SE/Titan) dan rantai vendor nyata — keduanya butuh perangkat fisik
+ bundle root dari `ops/attestation/README.md`, bukan kode baru.

## 10.17 Rotasi kunci at-rest (`ENC2` + key ring) — added 2026-10-25, docs/37 P6

Kolom ter-seal (`UserHiddenConversation.userId`, `Story.authorTag`,
`BlockedUser.*Tag`, `Message.senderId|sessionId|repliedToId`, `Device.nameSealed`,
`PushSubscription.endpointSealed`, device id di `content` SYSTEM) disegel dengan
`ENC2:<keyId>:<base64url(nonce‖ct)>` dan AAD `NYX_AT_REST_ENV_V2:<keyId>`.
Hanya ada satu format: baris bare base64url (kunci id `0`) TIDAK dibaca lagi
(docs/43 §43.3.3).

**Format.** AAD mengikat ciphertext ke key id, jadi memindahkan id pada
envelope membuat dekripsi gagal. Key id yang tidak ada di ring → `openAtRest`
mengembalikan `null` (gagal baca terlihat), bukan plaintext/tebakan. Tanpa key
ring, kunci `p1` diturunkan dari `NYX_AT_REST_PEPPER`.

**Konfigurasi.**

```bash
# /root/nyx-app/.env (jangan commit; JANGAN disimpan di DB)
NYX_AT_REST_KEYRING='{"active":"k2026-11","keys":{"k2026-11":"<32+ char>","k2026-10":"<lama>"}}'
# atau custody file (systemd-creds, izin 0400/0600):
# NYX_AT_REST_KEYRING_FILE=/run/credentials/nyx-api.service/at-rest-keyring.json
```

Id `p1` dicadangkan. Key ring yang **ada tetapi tidak valid** (JSON rusak, id
aktif tidak ada, materi <16 char) membuat request gagal — bukan diam-diam
kembali ke kunci pepper. Status aman dilihat di `GET /api/admin/system-status`
→ `atRest: { ok, activeKeyId, keyCount, envelope, custody }`.

**Rotasi (batas pre-launch).** Tidak ada job re-seal lagi. Menambah slot baru
hanya mengubah kunci tulisan baru; baris lama tetap bisa dibuka selama slot
lamanya masih ada, tetapi lookup memakai kunci aktif sehingga baris lama TIDAK
ditemukan. Karena itu jangan merotasi key ring selama database berisi baris
ter-seal; untuk instalasi baru, set key ring sebelum ada data.

**Rollback.** Kembalikan `active` ke slot lama sebelum ada tulisan dengan slot
baru. Jangan mengosongkan key ring setelah ada baris `ENC2`: nilai yang ditulis
dengan slot baru hanya bisa dibuka bila slot itu masih ada di `keys`; tanpa slot
itu `openAtRest` mengembalikan `null` (gagal baca terlihat).

**Yang tidak ikut berubah.** Blind index (`HMAC(pepper, nilai)`), tag instalasi,
tag receipt, dan seed OPRF tetap memakai pepper: HMAC satu arah + plaintext tidak
disimpan server, jadi tidak bisa di-reindex dari sisi server (docs/28 §R4).
Menjadwalkan "rotasi pepper" dengan harapan kolom itu berganti adalah kesalahan.

**Batas jujur.** Ini bukan KMS/HSM: kunci ada di memori `nyx-api` dan root host
bisa membacanya. Custody `file` hanya memindahkan materi dari environment ke file
terbatas izin (`utils/keyCustody.ts`); belum ada Vault/TPM di mesin ini.

## 10.18 Relay OHTTP proses terpisah (`nyx-ohttp-relay`) — added 2026-10-25, docs/37 P7

Sebelumnya `/api/ohttp/relay` dan `/api/ohttp/gateway` berada di proses `nyx-api`
yang sama. Itu membuat klaim "relay melihat IP, gateway melihat isi" hanya
arsitektur di atas kertas: satu proses (dan satu log) bisa mengorelasikan
keduanya. Sekarang relay bisa dijalankan sebagai proses sendiri.

**Komponen.**

| Bagian | Berkas | Catatan |
|---|---|---|
| App relay | `server/src/ohttp/relayApp.ts` | `POST /relay` + `GET /healthz`; meneruskan **byte** amplop, membuang seluruh header klien |
| Unit user (selfhost) | `ops/systemd/user/nyx-ohttp-relay.service` | `systemctl --user`, tanpa root |
| Entrypoint | `server/src/ohttp/relay.ts` | baca env, validasi loopback, listen; tanpa DB/Redis/JWT |
| Script | `pnpm --filter nyx-server run relay` | dev lokal |
| Unit | `ops/systemd/nyx-ohttp-relay.service` + `.env.example` | VPS/pm2 (`/etc/systemd/system`) |

**Menyalakan.**

```bash
# 1. relay (loopback). Hanya host loopback yang diterima untuk gateway target.
install -d -m 0750 /etc/nyx/ohttp
install -m 0600 ops/systemd/nyx-ohttp-relay.env.example /etc/nyx/ohttp/nyx-ohttp-relay.env
#    isi OHTTP_GATEWAY_TARGET=http://127.0.0.1:4000/api/ohttp/gateway
install -m 0644 ops/systemd/nyx-ohttp-relay.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nyx-ohttp-relay
curl -fsS http://127.0.0.1:4100/healthz

# 2. API berhenti memasang /relay sendiri
#    /root/nyx-app/.env: OHTTP_RELAY_EXTERNAL=1  → restart nyx-api

# 3. nginx meneruskan jalur publik ke relay (bukan ke API)
#    location = /api/ohttp/relay { proxy_pass http://127.0.0.1:4100/relay; … }

# 4. klien: default memakai `/api/ohttp/relay` di origin sendiri (nginx → :4100),
#    jadi tidak perlu env apa pun. Set VITE_OHTTP_RELAY_URL hanya bila relay
#    berada di origin/host lain.
```

**Dual-suite X-Wing (`docs/43` §43.12.4).** Collection P-256 tetap di
`GET /api/ohttp/config` untuk klien lama. Klien baru mengirim
`Accept: application/ohttp-keys+xwing` dan menerima collection hybrid (key id
3/4) pada URL yang sama; response memakai `Vary: Accept` dan `Cache-Control:
no-store`. Isi slot dengan:

```bash
pnpm --filter nyx-server run ohttp-key:generate -- --suite=xwing
# salin OHTTP_XWING_PRIVATE_KEY / OHTTP_XWING_PUBLIC_KEY ke /root/nyx-app/.env
pm2 restart nyx-api --update-env
```

Jangan mengisi separuh slot (boot gagal). Menghapus slot hybrid setelah klien
memin-nya membuat klien baru gagal `OHTTP_HYBRID_REMOVED` (anti-downgrade);
rollback memerlukan reset pin klien, jadi rotasi lebih aman daripada pencabutan.

**Batasan yang ditegakkan saat boot.** Target gateway non-loopback ditolak
(relay akan menjadi open proxy) kecuali host itu disebut eksplisit di
`OHTTP_GATEWAY_TRUSTED_HOSTS` (Docker: `server`); `OHTTP_TOKEN_MODE=off` ditolak
(relay tidak punya sesi/DB untuk mencetak token); bind non-loopback ditolak
kecuali `OHTTP_RELAY_ALLOW_PUBLIC_BIND=1` (dipakai compose — bind lebar di
jaringan container, nginx yang mengekspos). Body kosong = 400; upstream
mati/timeout = 502 tanpa detail internal.

**Token internal relay → gateway (`OHTTP_INTERNAL_TOKEN`, audit F-06).** Saat
`OHTTP_TOKEN_MODE=off`, relay menandai panggilannya dengan header
`x-nyx-ohttp-internal` dan gateway membandingkannya timing-safe. Nilainya dulu
`randomBytes(32)` **per proses**, sementara `nyx-api` berjalan `-i max` — relay
di worker A ditolak gateway di worker B (403 acak). Sekarang: (1)
`OHTTP_INTERNAL_TOKEN` bila diset (wajib ≥32 karakter; pakai ini bila relay
adalah proses/systemd sendiri dengan `JWT_SECRET` berbeda), atau (2) HMAC-SHA256
dari `JWT_SECRET` dengan label tetap — deterministik dan sama di semua worker.
Tanpa keduanya **boot gagal** (bukan token acak). Header ini bukan rahasia
klien: ia hanya membedakan "dipanggil relay" dari "dipanggil langsung", dan
klien tidak pernah memegang `JWT_SECRET`.

**[audit N9-01] Tag klien relay.** Alamat klien hanya terlihat oleh relay, jadi
relay menghitung `HMAC(OHTTP_INTERNAL_TOKEN, alamat)` dan mengirimnya sebagai
`x-nyx-ohttp-client-tag` bersama `x-nyx-ohttp-internal`. Gateway **membuang**
klaim kedua header itu dari dalam amplop lalu memasang nilai dari relay, dan API
(`utils/clientIp.ts`) memakai tag itu setelah di-pepper lagi — yang masuk Redis
tetap opaque (bukan IP, bukan id akun). Tanpa tag, jalur OHTTP **tanpa akun**
(bukti KT, N7-01) berbagi satu bucket `127.0.0.1` sebesar 240/menit; dua klien
wajar sudah cukup menghabiskannya. Konsekuensi operasional:
`OHTTP_INTERNAL_TOKEN` harus diset (≥32 karakter, sama persis) di **kedua**
proses meski `OHTTP_TOKEN_MODE=on`. Bila kosong, relay menulis peringatan saat
start dan limiter kembali ke perilaku lama — bukan jalur yang lebih longgar,
karena tag tanpa token yang sah tidak pernah dipercaya.

Status tag terekspos sebagai `nyx_ohttp_client_tag_total{status}` (dihitung per
request gateway): `tagged`, `untagged`, `untrusted`, dan `no-token`. Labelnya
enum saja — tidak ada alamat, nilai tag, atau id akun.

**[audit N10-02/N10-03] Dua limiter lain dan trust proxy.** `ohttpLimiter`
gateway dan limiter relay dulu memakai `req.ip` (loopback/alamat nginx) sehingga
140 klien berbeda kena 429 di request #121; keduanya kini memakai identitas
klien seperti tag di atas. `CF-Connecting-IP` hanya dipercaya bila hop langsung
ada di `OHTTP_TRUSTED_PROXIES` (CSV alamat atau CIDR IPv4/IPv6; kosong = hanya
loopback). **Deployment dengan nginx di jaringan container wajib menyetelnya**
(mis. `172.16.0.0/12`), kalau tidak semua klien kembali berbagi tag alamat
nginx. Deployment selfhost (nginx + relay sama-sama di host, `127.0.0.1:4100`)
**tidak** boleh mengisinya — default loopback sudah benar; `verify-boot.sh`
bagian 9 memeriksa nilai itu dan baris `CF-Connecting-IP $remote_addr` di site
config (`deploy/selfhost/README.md`). nginx menimpa header itu dengan `$remote_addr` (hasil `real_ip` dari
rentang Cloudflare) di blok relay dan `/api`, jadi nilai yang diteruskan bukan
header kiriman klien. Sejak audit N11-04 relay mencetak saran hanya bila target
gateway bukan loopback; untuk selfhost baris log-nya justru menegaskan bahwa
nilai kosong memang benar, sehingga tidak menuntun operator ke nilai yang
ditolak `verify-boot.sh`. Entri `OHTTP_TRUSTED_PROXIES` yang tidak bisa diparse
(CIDR IPv6 salah prefix, nama host) dilaporkan per entri saat start dan entri
itu tidak dipercaya (audit N11-05). Bentuk `10.0.0.0/` (garis miring tanpa
angka) dan `10.0.0.0/8/8` kini ikut ditolak: dulu `Number('')` membuat yang
pertama berlaku sebagai `/0`, yaitu "percaya semua hop", sehingga salah-setel
justru membuka `CF-Connecting-IP` (audit N12-01). Prefix `/0` hanya berlaku bila
ditulis eksplisit (`0.0.0.0/0`), dan entri cacat tidak pernah mencocokkan apa pun.

```promql
# Operasi tanpa OHTTP_INTERNAL_TOKEN (kondisi yang harus ditindak)
sum(rate(nyx_ohttp_client_tag_total{status="no-token"}[15m])) by (job)
# Relay hidup tetapi tidak menandatangani / token beda antar proses
sum(rate(nyx_ohttp_client_tag_total{status=~"untagged|untrusted"}[15m])) by (status)
```

`no-token` muncul saat proses API tidak punya token (set juga di relay);
`untagged` saat API punya token tetapi relay tidak mengirim tag; `untrusted`
saat header tag ada tetapi tokennya tidak cocok (salah konfigurasi atau tag
dikarang lewat gateway langsung).

Alert `NyxOhttpClientTagMissing` (warning, `for: 10m`) menyala bila lebih dari
separuh request gateway berstatus `no-token|untagged|untrusted` selama 10
menit — rasio, bukan satu request, supaya probe/panggilan langsung ke gateway
tidak membunyikan alarm. Aturannya punya satu kasus **firing** dan dua kasus
**tidak menyala** (tag dipakai; hanya sebagian kecil untagged) di
`ops/prometheus/tests.yml`, dijaga `scripts/drill-alerts.sh`. Dashboard
`nyx-overview` memuat baris **OHTTP (relay & gateway)**: panel rasio tanpa tag
(ambang sama dengan alert: kuning 10%, merah 50%) dan laju per status, sehingga
penyebabnya (`no-token` vs `untagged` vs `untrusted`) terlihat sebelum alarm
10 menit berbunyi.

**Selfhost (`~/nyx-selfhost`, systemd user).** `scripts/sync-selfhost.sh`
memasang `ops/nginx/nyx.conf` (setelah transformasi path) dan
`ops/systemd/user/nyx-ohttp-relay.service`; symlink unit ke
`~/.config/systemd/user/`, `systemctl --user daemon-reload`, lalu
`systemctl --user enable --now nyx-ohttp-relay`. Env terpisah:
`~/nyx-selfhost/ohttp/relay.env` (jangan mewarisi `server/.env`). Reload nginx:
`systemctl --user reload nyx-nginx`. Jangan enable selama `OHTTP_ENABLED` belum
diset.

**Docker (`docker-compose.yml`).** Service `ohttp-relay` sudah ada: build dari
`./server`, `command: pnpm run relay`, `OHTTP_GATEWAY_TARGET=http://server:4000/api/ohttp/gateway`,
`OHTTP_GATEWAY_TRUSTED_HOSTS=server`, `OHTTP_RELAY_HOST=0.0.0.0` +
`OHTTP_RELAY_ALLOW_PUBLIC_BIND=1`. nginx meneruskan `location = /api/ohttp/relay`
ke `http://ohttp-relay:4100/relay`. Jangan lupa `OHTTP_RELAY_EXTERNAL=1` pada
service `server`.

**Rollback.** Hapus `OHTTP_RELAY_EXTERNAL` (API memasang `/relay` lagi), hentikan
unit, kembalikan `VITE_OHTTP_RELAY_URL`. Tidak ada state.

**Batas jujur.** Bila relay dan API dijalankan di satu host, operator host masih
bisa mengorelasikan lewat jaringan/waktu; yang hilang hanya korelasi di
log/state aplikasi. Di tier 5-host relay pindah ke `edge` dan API tetap di
`core`: set `OHTTP_GATEWAY_TARGET` + `OHTTP_GATEWAY_TRUSTED_HOSTS=10.44.0.1`
(§10.1.1) — validasinya sudah ada, tidak perlu perubahan kode. Pemisahan fisik
juga menambah pola waktu koneksi sebagai sinyal bagi operator `edge`, jadi
jangan menaruh relay di host yang menyimpan log akses API.

**Bukti round-trip lokal (2026-11-29).** `pnpm --filter nyx-web run test:e2e:ohttp`
menyalakan API + gateway/relay OHTTP sungguhan dengan kunci P-256 dan X-Wing
segar, lalu spec membuktikan: `/api/ohttp/config` tersedia, request pencarian
benar-benar dikirim sebagai amplop (`content-type: message/ohttp-req`) lewat
relay, tidak ada request langsung ke API untuk pencarian, klien memakai pin
hybrid X-Wing setelah pemakaian pertama, dan tidak jatuh ke P-256. Hasil run:
`1 passed (1.8m)`. Ini bukti lokal di DB uji, bukan produksi — aktivasi VPS tetap
butuh kunci relay/gateway nyata dan `OHTTP_RELAY_EXTERNAL=1`.

## 10.19 PIR dua server (`nyx-pir@a`/`nyx-pir@b`) — ditulis ulang 2026-11-09

> **Kontrak: `xor-pir-v1`, dua server + sharding (docs/42).** Endpoint `/params`
> dan payload snapshot PIR satu-server **sudah tidak ada**. Satu instance saja tidak
> cukup: klien menolak berjalan tanpa dua server, dan XOR atas dua share hanya
> menyembunyikan indeks bila share dikirim lewat dua relay berbeda.

Pencarian memakai **PIR XOR dua server**: klien menyusun `q1` acak dan
`q2 = q1 ⊕ e_i`, mengirim masing-masing ke server berbeda lewat relay OHTTP
berbeda, lalu XOR atas kedua jawaban. Tidak ada satu pun server yang melihat
indeks yang dicari. Shard membatasi biaya per query: `shard = sha256(index)
mod shardCount`.

**Komponen.**

| Bagian | Berkas | Catatan |
|---|---|---|
| Sidecar | `server/pir-sidecar` (`pir-service`) | Rust; shard in-memory, satu proses per role |
| Unit user (selfhost) | `ops/systemd/user/nyx-pir@.service` | template `%i` = role; `nyx-pir@a` (:9470), `nyx-pir@b` (:9471) |
| Proxy API | `server/src/routes/pir.ts` | auth + rate limit, verifikasi manifest, byte opaque |
| Builder | `server/src/pir/rebuild.ts` + `shards.ts` | artefak bertanda tangan per shard, `dbRoot` wajib sama A/B |
| Snapshot manual | `pnpm --filter nyx-server run pir:snapshot` | tulis `shard-<n>.bin` + `shard-<n>.json`, lalu kirim |
| Refresh harian | `server/src/jobs/pirSnapshot.ts` | cron `15 4 * * *`, jaring pengaman |
| Refresh perubahan | `server/src/jobs/pirSnapshot.ts` + `server/src/pir/dirty.ts` | cron `*/3 * * * *`, hanya bila generasi naik |
| Klien | `web/src/lib/pirManifest.ts`, `pirClient.ts` | OHTTP wajib; tanpa fallback |

**Endpoint sidecar** (loopback, tidak pernah lewat nginx langsung):

| Endpoint | Isi |
|---|---|
| `GET /manifest` | ringkasan `{suite, shardCount, epoch}` dari shard yang termuat |
| `GET /manifest?shard=N` | manifest bertanda tangan (ML-DSA-65, domain `nyx-pir-manifest-v1`) |
| `POST /query?shard=N` | body = satu share biner; jawaban = share biner |
| `POST /admin/rebuild` | `{manifest, signature, slots}` + header `x-nyx-pir-internal` |
| `GET /health` | role + jumlah shard termuat |

Proxy meneruskan ke `/api/pir/<id>/manifest` dan `/api/pir/<id>/query?shard=N`;
router `/api/pir` **tidak dipasang** tanpa `PIR_ENABLED=1` (404). Manifest
diverifikasi proxy dengan kunci ter-pin sebelum diteruskan (pertahanan
berlapis); klien tetap memverifikasi sendiri.

**Env yang harus cocok.**

- `server/.env`: `PIR_ENABLED=1`, `PIR_SERVERS` (JSON `[{id,url,relay}, …]`, ≥2
  saat aktif — kurang dari 2 = gagal boot), `PIR_MANIFEST_KEYS`
  (`{a,b}` = publik ML-DSA-65 base64url), `PIR_SIGNING_KEYS`
  (`{a,b}` = path berkas kunci, 0600), `PIR_SHARD_DIR` (artefak lokal per
  server), `PIR_ADMIN_TOKEN` (**sama** dengan kedua sidecar),
  `PIR_RECORD_BYTES` (default 2048), `PIR_DIRTY_REFRESH_CRON` (default
  `*/3 * * * *`), `PIR_OPRF_ENABLED=1` (tanpa ini register/
  login tidak mengisi `oprfIndex` dan snapshot kosong).
- Env sidecar `pir-a.env` / `pir-b.env`: `PIR_BIND` (loopback `:9470`/`:9471`),
  `PIR_ADMIN_TOKEN`, `PIR_SHARD_DIR` (direktori berisi shard server itu).
  `PIR_ROLE` diisi unit dari nama instance (`PIR_ROLE=%i`), bukan dari env.
- `web/.env`: `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`,
  `VITE_OHTTP_ENABLED=1`, `VITE_PIR_MANIFEST_KEYS`, `VITE_PIR_RELAYS`
  (dua relay; satu relay ditolak saat build-mode ketat).

**Kesegaran shard.** Shard adalah artefak build, bukan view DB: user yang
mendaftar setelah build terakhir tidak terlihat sampai rebuild berikutnya — dan
klien tidak punya fallback saat miss (`[]`). Setiap penulisan yang bentuknya
masuk snapshot menaikkan generasi di Redis (`pir:snapshot:gen` via
`markPirSnapshotDirty`): registrasi, login yang mengubah `oprfIndex`/kunci
perangkat, `PUT /api/users/me`, verifikasi (PoW & WebAuthn device-bound),
`complete-onboarding`, `POST /api/keys/prekey-bundle`, tautan perangkat QR, dan
`DELETE /api/users/me`. Job interval membaca generasi itu dan membangun ulang
hanya bila `pir:snapshot:built` masih di belakang — satu rebuild per jendela 3
menit. Penanda **tidak pernah** menggagalkan request bila Redis mati; cron 04:15
tetap menutup ketertinggalan.

**Menyalakan (selfhost).**

```bash
cd server/pir-sidecar && cargo build --release --locked
pnpm --filter nyx-server run pir:snapshot          # butuh >=1 user ber-oprfIndex
install -d -m 0750 ~/nyx-selfhost/pir
install -m 0600 <env-a> ~/nyx-selfhost/pir/pir-a.env
install -m 0600 <env-b> ~/nyx-selfhost/pir/pir-b.env
systemctl --user daemon-reload
systemctl --user enable --now nyx-pir@a nyx-pir@b
curl -fsS http://127.0.0.1:9470/health
curl -fsS http://127.0.0.1:9471/health
```

Shard dimuat **saat boot**; penggantian hanya lewat `/admin/rebuild` (hot-swap
per shard, shard lama tetap melayani sampai shard baru tiba). Karena itu user
baru tidak perlu restart sidecar: cron `*/3` mengirim shard yang berubah.

**Metrik dan alert.** Semua metrik PIR berasal dari exporter **`nyx-api`**
(`127.0.0.1:9464`, `server/src/utils/metrics.ts`) — proxy dan job rebuild ada di
proses itu, jadi tidak ada exporter baru dan id server (`a`/`b`) tidak pernah
jadi label.

| Metrik | Arti |
|---|---|
| `nyx_pir_query_total{result}` | `ok|invalid|shard_unknown|unavailable` |
| `nyx_pir_query_seconds` | histogram latensi proxy satu query share |
| `nyx_pir_rebuild_total{result}` | `ok|error|mismatch` (`mismatch` = dbRoot A≠B) |
| `nyx_pir_rebuild_seconds` | histogram durasi rebuild + pengiriman |
| `nyx_pir_last_rebuild_timestamp_seconds` | umur shard (0 = belum pernah) |
| `nyx_pir_entries`, `nyx_pir_shards` | isi rebuild terakhir |
| `nyx_pir_manifest_mismatch_total` | manifest ditolak proxy (tanda tangan/bentuk/shard) |

Alert (`ops/prometheus/alerts.yml`, grup `nyx-pir`, masing-masing punya kasus
menyala/tidak di `tests.yml`): `NyxPirTampered` (setiap kenaikan),
`NyxPirDesync` (`result="mismatch"`), `NyxPirSidecarDown` (query unavailable
10 menit), `NyxPirRebuildStale` (umur > 30 menit, guard `> 0`).

**CSRF pada query PIR.** `POST /api/pir/:server/query` lewat OHTTP tidak membawa
cookie (relay membuang header klien); identitasnya token OHTTP ber-scope di
dalam amplop. Karena itu lapisan CSRF global melewati jalur ini **hanya** bila
request tidak membawa cookie sesi sama sekali (`app.ts`); request berbasis cookie
tetap wajib CSRF. Jangan melonggarkan aturan itu ke path lain tanpa alasan yang
sama.

**Kegagalan yang terlihat, bukan diam.** Klien fail-closed dengan verdict
eksplisit: `PIR_DESYNC` (ringkasan/manifest A-B tidak sepakat), `PIR_TAMPERED`
(panjang jawaban ≠ manifest), `PIR_MANIFEST_INVALID` (tanda tangan), `PIR_ROLLBACK`
(epoch mundur), `PIR_UNAVAILABLE` (satu server mati). Tidak ada satu pun yang
jatuh ke `/api/users/search`.

**Bukti round-trip lokal (2026-11-29), urutan gate dijalankan apa adanya.**
(1) `oprf:readiness --require-ready` pada DB kosong **gagal** (exit 1: "snapshot
PIR menolak indeks kosong") — gerbang tidak bisa dilewati dengan DB kosong.
(2) `pnpm --filter nyx-web run test:e2e:pir` menyalakan dua sidecar Rust
(`pir-service` role a/b), mendaftarkan dua akun lewat UI dengan
`PIR_OPRF_ENABLED=1`, membangun shard dari DB lewat `pir-snapshot.ts`, lalu
mencari satu akun lewat XOR-PIR; spec juga memastikan tidak ada request ke
`/api/users/search`. Hasil: `1 passed (2.2m)`. (3) Setelah itu
`oprf:readiness --require-ready` lulus: `total=2 usable=2 missing=0`.
Catatan harness: bila stack memakai `NYX_E2E_DATABASE_URL`, spec meneruskan
nilai itu sebagai `DATABASE_URL` ke subprocess snapshot — sebelumnya subprocess
membaca `server/.env` (DB dev) dan gagal "snapshot kosong" walau akun uji sudah
ber-oprfIndex.

**Uji UI di dev lokal (2026-11-29).** Setelah sidecar permanen (`nyx-pir@a/b` +
`nyx-ohttp-relay`) dan kunci persisten di `~/nyx-selfhost/pir/keys`, pencarian
dari UI nyata (daftar akun baru → kolom pencarian → hasil tampil) berhasil:
`nyx_pir_query_total{result="ok"} 12` tanpa error, `nyx_ohttp_client_tag_total
{status="tagged"} 36`, **tanpa** satu pun request langsung ke
`/api/users/search` maupun `/api/pir/*` (manifest dan query seluruhnya di dalam
amplop `message/ohttp-req`). Dua jebakan yang ditemukan saat menyiapkan ini:
(1) **setiap role harus memakai kunci manifest sendiri** — klien memverifikasi
tiap manifest dengan kunci yang di-pin per server dan tidak membandingkan
`keyId`; satu kunci untuk dua role membuat satu kunci menandatangani keduanya
(lihat `scripts/pir-e2e-keys.ts`); (2) rebuild terjadwal saat query berjalan bisa
membuat epoch A/B berbeda sesaat — jalankan `pir:snapshot` sebelum menguji, atau
ulangi pencarian (klien fail-closed, bukan hasil salah).

**Rollback.** Hapus `PIR_ENABLED` (router hilang, 404) dan `PIR_OPRF_ENABLED`
(search kembali ke `usernameHash` legacy), lalu restart API. Sidecar boleh
dibiarkan mati.

## 10.20 Cookie sesi lintas subdomain — insiden realtime 2026-10-25

**Gejala.** Setelah login, dasbor `/chat` menampilkan banner kuning
`ESTABLISHING_UPLINK` terus-menerus; konsol mencatat `WebTransport connection
rejected` dua kali, lalu `wss://api.nyx-app.my.id/socket.io` **101 Switching
Protocols** tanpa satu pun error lanjutan. Tidak ada `GET /api/users/me/devices`
maupun `GET /api/conversations` sesudahnya — realtime memang tidak pernah naik.

**Sebab (dua lapis).**

1. **Cookie sesi host-only.** `web/src/lib/api.ts` memakai basis relatif (`/api`),
   jadi `at`/`rt` diterbitkan oleh `app.nyx-app.my.id`. `setAuthCookies` tidak
   pernah menyetel `Domain`, sehingga browser **tidak** mengirimkannya ke
   `api.nyx-app.my.id` — host yang dipakai socket.io (`resolveApiOrigin()`).
   Gateway lalu menjawab `44{"message":"unauthorized"}` dan menutup transport.
   socket.io **tidak** mencoba ulang untuk error middleware, jadi gejalanya
   diam-diam menggantung, bukan gagal-ulang (terverifikasi: `connect_error`
   `unauthorized` tanpa satu pun `reconnect_attempt`).
2. **`NODE_ENV` tidak pernah `production` di VPS.** `deploy.yml` menjalankan
   `pm2 start server/dist/index.js --name nyx-api -i max` **tanpa** NODE_ENV,
   sedangkan `pm2` tidak menebaknya. Akibatnya `env.nodeEnv = 'development'`:
   cookie `at` kehilangan `Secure`/`SameSite=None`, dan `cookieOptions.domain`
   (dulu `isProd ? '.nyx-app.my.id' : undefined`) tidak pernah aktif — terbukti
   dari `Set-Cookie` CSRF produksi yang tidak membawa `Domain`.
   **Diperbaiki 2026-10-26** (audit F-02): `deploy.yml` sekarang menjalankan
   `NODE_ENV=production pm2 start …`, sehingga `Secure`/`SameSite`, CSP/HSTS
   produksi, penolakan `JWT_SECRET` dev, dan matinya access-log morgan (yang
   mencetak URL+query) benar-benar aktif. Sebelum `pm2 delete`, deploy
   memverifikasi `JWT_SECRET` (≥32 karakter, bukan `dev-secret`) dan
   **menghentikan deploy** bila gagal — supaya crash-loop `nyx-api` tidak pernah
   menjadi cara menemukan masalahnya.

**Perbaikan yang sudah masuk repo.**

- `COOKIE_DOMAIN` (`server/src/config.ts`) — satu nilai untuk cookie sesi
  (`authCookieOptions()` di `utils/sessionUtils.ts`, dipakai set **dan** clear)
  dan cookie CSRF. Isi `.nyx-app.my.id` pada deployment yang memisah REST dan
  realtime; kosongkan pada self-host satu domain.
- Jalur WSS kini juga mengirim `handshake.auth.token` (access token di memori),
  jadi handshake tidak lagi bergantung pada cookie lintas-subdomain. Gateway
  sudah menerimanya sebagai cadangan.
- `connect_error` socket.io sekarang dicatat + status koneksi dibuat jujur
  (dulu sunyi total, klien tertinggal di `connecting`).

**Langkah operator (sekali).**

```bash
# 1. /root/nyx-app/.env  (di-overwrite deploy dari sini, jadi aman)
#    COOKIE_DOMAIN=.nyx-app.my.id
#    NODE_ENV=production            # lihat peringatan di bawah
# 2. deploy ulang, lalu verifikasi dari browser:
#    - Set-Cookie `at` membawa Domain=.nyx-app.my.id; Secure
#    - wss://api.nyx-app.my.id/socket.io menerima CONNECT (tidak ada 44 unauthorized)
#    - banner hilang setelah <=2 dtk dan `GET /api/users/me/devices` muncul
```

> ⚠ **`NODE_ENV=production` mengaktifkan guard `config.ts`**: API **menolak
> boot** bila `JWT_SECRET` kosong/`dev-secret`. Sejak 2026-10-26 `deploy.yml`
> memeriksanya **sebelum** `pm2 delete`, jadi guard ini menghentikan deploy
> (proses lama tetap jalan) alih-alih menghasilkan crash-loop. `CSRF_SECRET`
> dan `COOKIE_DOMAIN` hanya **diperingatkan** (CSRF jatuh ke `JWT_SECRET`,
> cookie jadi host-only) — setel keduanya tetap disarankan.
>
> Verifikasi pasca-deploy: `Set-Cookie` `at` membawa `Secure` (+ `Domain` bila
> `COOKIE_DOMAIN` diset), dan tidak ada baris access-log morgan berisi `?…`.

> Catatan WebTransport: dengan `VITE_API_URL` relatif, `VITE_TRANSPORT_URL`
> **harus** absolut (`https://rt.nyx-app.my.id:33333`). Klien sekarang melewati
> percobaan WT bila tidak ada URL absolut (dulu mencoba
> `https://api.nyx-app.my.id/transport` yang tidak menyajikan sidecar, sehingga
> setiap sesi ditolak) dan langsung memakai WSS.

## 10.21 Deteksi server down & halaman fallback — added 2026-10-25

Saat VPS/tunnel/nginx mati, web ikut mati (frontend disajikan nginx di VPS yang
sama). Tiga lapis menangani ini; masing-masing menutup celah yang tidak ditutup
lapis lain.

| Lapis | Berkas | Melayani | Catatan |
|---|---|---|---|
| Worker Cloudflare | `ops/cloudflare/worker/server-down-worker.js` (hasil build) | Pengunjung baru / browser tanpa SW | Berjalan di edge, **di luar VPS** |
| Service worker | `web/src/sw.ts` (`NavigationRoute` → `/index.html`) | Pengguna yang sudah memuat app (PWA) | Shell statis saja; `/api`, `/uploads`, `/.well-known` tidak pernah dibalas shell |
| Overlay in-app | `web/src/pages/ServerDownPage.tsx`, `systemStore.checkStatus` | Pengguna yang sedang membuka app | Dibedakan dari `MaintenancePage` (terencana, flag Redis) |

**Worker.** Route `app.nyx-app.my.id/*` dan `nyx-app.my.id/*` (dua route khusus,
bukan wildcard — wildcard ikut menangkap subdomain lain dan menghabiskan kuota).
Meneruskan semua request; hanya saat `fetch` gagal / 502·503·504 / 520–530 ia
mengganti respons: navigasi HTML → halaman fallback (503, `no-store`,
`Retry-After`), selain itu → JSON 503 `{"error":"server_unreachable"}`. 502/503/504
untuk non-navigasi diteruskan apa adanya; 500/429 dari app tidak pernah diganti.
Halaman fallback satu berkas, tanpa sumber eksternal, CSP berbasis hash.

Mengubah teks/tampilan atau menambah tautan status:

```bash
# edit ops/cloudflare/worker/src/fallback.html, lalu:
STATUS_URL="https://status.example" node ops/cloudflare/worker/build.mjs
node --test ops/cloudflare/worker/server-down-worker.test.mjs
# tempel isi server-down-worker.js ke editor Worker `nyx-server-down` → Deploy
```

**Jangan edit `server-down-worker.js` langsung.** Hash CSP `style-src`/`script-src`
dihitung oleh `build.mjs`; HTML yang berubah tanpa build membuat browser memblokir
skripnya dan halaman tak berfungsi. Test memeriksa kecocokan hash ini.

**Mengetes tanpa mematikan produksi.** Buat record DNS A `down-test` →
`192.0.2.1` (Proxied) dan route sementara `down-test.nyx-app.my.id/*` ke Worker;
Cloudflare mengembalikan 522 dan halaman fallback harus muncul. Hapus keduanya
setelah selesai. Membuka alamat `*.workers.dev` milik Worker menampilkan "There is
nothing here yet" — itu normal (tak ada origin di belakangnya).

**Deteksi di klien.** `systemStore.checkStatus` memanggil `/api/system/status`
(timeout 8 dtk) tiap 60 dtk; kegagalan "server tak terjangkau" (`isServerUnreachable`:
timeout, 502/503/504, 520–530, `TypeError`) dikonfirmasi sekali lagi setelah 2,5 dtk
sebelum `serverUnreachable=true`. 401/403/404/429/500 **bukan** server-down. Overlay
mencoba ulang dengan backoff 15→120 dtk + jitter dan hilang sendiri saat pulih.
Karena `VITE_API_URL` lintas-origin (`api.nyx-app.my.id`), respons error Cloudflare
tanpa header CORS muncul di browser sebagai `TypeError` — itu sebabnya `TypeError`
ikut diklasifikasi.

**Pemantauan eksternal.** Prometheus/Alertmanager hidup di VPS yang sama dan ikut
mati bersamanya, jadi pasang pemantau di luar VPS:

- `GET https://api.nyx-app.my.id/health/ready` — keyword `ready`. Memeriksa Redis
  (`ping`) dan Postgres (`SELECT 1`), timeout 2 dtk per cek; 503 `{"status":"unready"}`
  bila gagal (nama dependensi hanya di log server). `/health` tetap liveness murni
  dan **tidak** mendeteksi Redis/Postgres mati.
- `GET https://app.nyx-app.my.id/` — HTTP 200 (menangkap nginx/tunnel/frontend mati).
- Alarm setelah 2 kegagalan beruntun.

Batas yang disengaja: `/api/system/status` tetap menjawab 200 saat Redis mati
("jangan block user"), sehingga overlay server-down **tidak** muncul bila hanya
Redis yang mati — hanya `/health/ready` yang mendeteksinya. WebTransport sidecar
(UDP :33333) dan `nyx-kt-query-v2` tidak tercakup pemantau HTTP ini.

## 10.22 Privacy Pass: menyalakan gate sync anonim — added 2026-10-27

`PP_SYNC_REQUIRED=1` membuat `POST /api/groups/sync` menolak (403
`PP_PROOF_REQUIRED`) setiap sync anonim tanpa bukti Privacy Pass yang sah. Gate
ini **fail-closed**: kalau klien tidak bisa menerbitkan bukti, discovery grup
mati sementara API tampak sehat. Karena itu urutan menyalakannya penting.

**Prasyarat**

1. `NYX_AT_REST_PEPPER` stabil di `/root/nyx-app/.env`. Nilainya dipakai HMAC
   komitmen token; mengganti pepper membuat semua token terbitan lama tidak sah
   (dan, seperti sebelumnya, membuat kolom ter-seal legacy tak terbaca — lihat
   §10.17). Tidak ada issuer key yang perlu digenerate.
2. Klien yang beredar sudah memakai protokol token acak (`docs/43` §43.4.1)
   dan jalur retry `PP_PROOF_REQUIRED` (`ensurePrivacyPassProof`). Klien lama
   yang masih mengirim Blind RSA akan ditolak; jangan nyalakan gate sebelum
   rollout klien selesai.
3. Semua worker memakai env yang sama (pm2 cluster membaca `server/.env` yang
   sama; tidak ada kunci per-proses).

**Menyalakan**

```bash
# di VPS
sed -i 's/^PP_SYNC_REQUIRED=.*/PP_SYNC_REQUIRED=1/' /root/nyx-app/.env   # atau tambahkan barisnya
pm2 restart nyx-api --update-env
```

**Verifikasi (10–15 menit setelah restart)**

- `curl -s localhost:${METRICS_PORT:-9464}/metrics | grep nyx_privacy_pass_total`
  — `route="issue",result="ok"` harus bertambah (klien mengirim komitmen) dan
  `route="sync",result="ok"` bertambah; `result="denied"` hanya boleh spike
  singkat saat klien lama mencoba pertama kali.
- `POST /api/groups/pp/issue` dengan `{groupToken, memberToken, commitments}`
  menjawab `{accepted, suite:"nyx-pp-token-v1"}`; rute lama
  `GET /api/groups/pp/issuer` sudah tidak ada (404).
- Alert `NyxPrivacyPassDenied` (rasio `denied` > 20% selama 15 menit) **tidak**
  menyala. Kalau menyala: cek versi klien yang beredar, `NYX_AT_REST_PEPPER`
  (berubah antar worker), dan `nyx_privacy_pass_total{route="issue",result=…}`.

**Rotasi**

Tidak ada kunci issuer untuk dirotasi. Mengganti `NYX_AT_REST_PEPPER`
menghanguskan token yang belum dipakai; klien menerbitkan token baru pada sync
berikutnya, jadi gejalanya hanya 403 singkat. Ikuti prosedur reseal §10.17 bila
perubahan pepper memang diperlukan.

**Rollback**

Hapus/`0`-kan `PP_SYNC_REQUIRED` lalu `pm2 restart nyx-api --update-env`. Bukti
yang sudah terbit tetap sah sampai TTL 24 jam; tidak ada data yang perlu
dibersihkan (key `pp:spent:*` ber-TTL).

**Batas yang jujur** (docs/37 §37.9.4): token Privacy Pass adalah komitmen
SHA-256 atas byte acak klien, **bukan** unforgeability pasca-kuantum;
unlinkability issuance↔redemption bergantung pada OHTTP dan ketiadaan log waktu
(metrik hanya enum hasil, tanpa token/commitment).

## 10.23 Tulisan KT yang dilewati (`nyx_kt_writes_total{result="invalid"}`) — added 2026-10-29

`invalid` bukan kegagalan sistem: ia adalah cara server **menolak menulis** entri
yang tidak bisa diverifikasi siapa pun. Sejak 2026-10-28 satu-satunya sebab yang
diharapkan adalah **perangkat tanpa `signingKeyV2`** (ML-DSA-65, kolom nullable
`Device.signingKeyV2`): `buildKtLogEntry` melempar `KT_V2_SIGNING_KEY_INVALID`,
entri dilewati, dan akun itu **tidak punya entri log yang ter-update** sampai
perangkatnya merotasi ke kunci PQ (`docs/38` §38.3). Sebab kedua adalah input
cacat (base64/hash rusak, panjang kunci salah) — bug klien atau percobaan
menyuntikkan entri cacat.

Yang **tidak** tercampur di sini: identifier ter-pepper (64 hex) dihitung
`unsupported_identifier`, bukan `invalid` (`server/src/utils/keyTransparency.ts`).

### 10.23.1 Baseline (diukur 2026-10-29, self-host)

| Ukuran | Nilai | Sumber |
|---|---|---|
| tulisan `ok` | 37 dalam 90 hari (≈0,4/hari) | Prometheus, `sum by (result) (increase(nyx_kt_writes_total[90d]))` |
| tulisan `invalid` | **0 sepanjang riwayat log v2** (seri tidak pernah lahir) | idem |
| perangkat total / tanpa `signingKeyV2` | 4 / **1** (aktif ≤30 hari) | Postgres, `BEGIN READ ONLY` |
| baris `[KT] Entri log dilewati` di journal | 0 (journal sudah terotasi) | `journalctl --user -u nyx-api` |

Angka itu yang menentukan ambang: **volume sangat rendah**, jadi hitungan mentah
tidak berarti apa-apa dan satu kejadian bukan sinyal. Seri `invalid` baru ada
**setelah** kejadian pertama; semua kueri harus menoleransi seri kosong
(`or vector(0)` / `absent_over_time`).

### 10.23.2 Alarm

| Aturan | Menyala bila | Artinya |
|---|---|---|
| `NyxKeyTransparencyInvalidWrites` (warning, `for: 1h`) | ≥3 kejadian dalam 6 jam **dan** >5% dari seluruh tulisan | aliran persisten: perangkat PQ belum bergerak |
| `NyxKeyTransparencyInvalidSpike` (warning, `for: 0m`) | ≥5 kejadian dalam 15 menit | burst: bug klien / input cacat |

Keduanya punya kasus **menyala dan tidak menyala** di `ops/prometheus/tests.yml`,
termasuk kasus "seri `invalid` belum pernah ada" (tidak menyala, tanpa error).
Panel "Pangsa tulisan KT yang dilewati (invalid)" ada di dashboard
`nyx-overview` (ambang warna sama dengan aturan: 1% kuning, 5% merah).

### 10.23.3 Laporan harian (baca-saja, agregat)

```bash
bash scripts/kt-invalid-report.sh
# PROMETHEUS_URL=… NYX_API_JOURNAL_UNIT=nyx-api SKIP_DB=1 SKIP_JOURNAL=1
```

Ia mencetak tiga hal dan tidak satu pun identitas: (1) tulisan per `result` 24
jam/7 hari + pangsa `invalid`, (2) hitungan perangkat total / tanpa
`signingKeyV2` / yang aktif ≤30 dan ≤90 hari (satu transaksi `READ ONLY`), (3)
`<reason>` dari journal dikelompokkan, tanpa identifier. Kalau journal sudah
terotasi, bagian 3 kosong — itu keterbatasan yang dilaporkan apa adanya, bukan
"nol kejadian".

### 10.23.4 Apa yang diamati setelah deploy

| Jendela | Yang dilihat | Sehat | Bermasalah |
|---|---|---|---|
| 24 jam | pangsa `invalid` | 0% (belum ada perangkat lama yang menulis) | >5% sejak jam pertama → input cacat, bukan migrasi |
| 7 hari | tren pangsa | turun/mendatar, perangkat lama aktif ≤ jumlah yang sama | naik atau tetap >5% → rotasi perangkat tidak berjalan |
| 30 hari | perangkat tanpa `signingKeyV2` | angka menurun | angka tidak bergerak **dan** `invalid` tetap → akun tak terlihat di log |

Tanda bermasalah yang lebih tajam dari angka: `NyxKeyTransparencyInvalidSpike`
menyala berulang (bug klien), atau `invalid` muncul dengan `<reason>` selain
`KT_V2_SIGNING_KEY_INVALID` (input cacat/serangan).

### 10.23.5 Opsi keputusan (milik pemilik, bukan operator)

1. **Dorong rotasi perangkat di klien** — paksa pembuatan `signingKeyV2` saat
   login berikutnya (atau gate ringan: fitur yang butuh KT menolak perangkat
   lama). Menutup celah, tetapi menambah friksi dan menuntut rilis klien.
2. **Terima dan dokumentasikan** — akun di perangkat lama memang tidak terlihat
   di log; `invalid` menjadi metrik yang dipantau, bukan diperbaiki. Nol kerja,
   tetapi klaim "setiap perubahan kunci ter-audit" tidak berlaku untuk akun itu.
3. **Pecah label** (`invalid_signing_key` vs `invalid_input`) — membuat alert
   lebih tepat sasaran, tetapi mengubah kontrak metrik yang sengaja dipertahankan
   (`metrics.ts`, `docs/38` §38.2 baris 3) dan menuntut perubahan alert + panel +
   kasus drill sekaligus. Belum dilakukan; butuh persetujuan pemilik.

Apa pun pilihannya, jangan menaikkan `invalid` menjadi `error`: keduanya punya
penyebab dan tindakan yang berbeda, dan `NyxKeyTransparencyWriteFailing` sudah
menjaga jalur `error`.
