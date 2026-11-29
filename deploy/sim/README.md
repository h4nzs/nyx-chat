# `deploy/sim` — lingkungan simulasi penuh (staging-like) di satu host

Stack ini menyalakan **semua** layanan NYX dengan topologi yang sama seperti
deployment: web (Vite dev) di belakang nginx, API, sidecar WebTransport (QUIC/UDP), relay
OHTTP proses terpisah, dua sidecar XOR-PIR, log KT v2 + auditor, Postgres,
Redis, dan coturn. Tujuannya: E2E Playwright dan uji manual memakai aplikasi
nyata, bukan dev server dengan separuh layanan dimatikan.

```bash
bash scripts/sim/up.sh        # build + nyalakan, cetak URL
bash scripts/sim/smoke.sh     # cek setiap layanan + isolasi jaringan
bash scripts/sim/down.sh      # hentikan (volume dipertahankan)
bash scripts/sim/e2e.sh       # Playwright penuh terhadap stack
```

Aplikasi: <http://localhost:8080> (API same-origin di `/api`).

Profil split-origin (meniru `app.*` / `api.*` produksi, docs/10 §10.20):

```bash
SIM_SPLIT_ORIGIN=1 bash scripts/sim/up.sh   # app.localhost:8080, api.localhost:8081
SIM_SPLIT_ORIGIN=1 bash scripts/sim/smoke.sh
```

Di profil itu origin aplikasi **tidak** melayani `/api` (404); API absolut,
CORS, `COOKIE_DOMAIN=localhost`, dan socket.io ke origin API ikut diuji. Suite
E2E tetap same-origin (`localhost:8080`) karena global setup-nya memakai port
itu.

## Host-group (mirip tier 5-host)

Setiap service diberi label `nyx.host` yang menyatakan host perannya di
`docs/43` §43.6.4. `smoke.sh` memeriksa label itu, jadi batas "auditor bukan di
host log" dan "PIR A ≠ PIR B" tidak bisa hilang diam-diam saat compose diubah.

| `nyx.host` | Service |
|---|---|
| `core` | postgres, redis, migrate, server (API + WSS), web, edge (nginx) |
| `edge` | sidecar WebTransport, ohttp-relay, coturn |
| `kt` | kt-init, kt-query (log KT + snapshot) |
| `pir-a` | pir-a |
| `pir-b-ops` | pir-b, kt-auditor |

Semua tetap satu mesin Docker; label + asersi yang membuat pemisahannya nyata
untuk keperluan uji. Yang benar-benar dipisah di stack ini: auditor tidak
me-mount `ktdata` (hanya `ktauditor-key` + state), dan PIR A/B memakai volume
shard masing-masing.

## Yang dibuat `up.sh`

| Artefak | Lokasi | Catatan |
|---|---|---|
| Rahasia acak | `.sim/env` (0600, gitignored) | DB, JWT/CSRF/CHAT, pepper, token internal OHTTP/PIR, TURN |
| Kunci gateway OHTTP | `.sim/env` | P-256 **dan** X-Wing (hybrid), dibuat sekali; rotasi = hapus baris `OHTTP_*` lalu `up.sh` |
| Kunci manifest PIR | `.sim/pir-keys/{a,b}.key` + `.sim/env` | ML-DSA-65 deterministik untuk simulasi |
| Sertifikat WebTransport | volume `sidecar-certs` | Self-signed, hash di-pin ke build web |
| Config + kunci KT v2 | volume `ktdata` | Dibuat `nyx-kt-v2-init`; **tidak** pernah lewat CI |

Build pertama beberapa menit (Rust sidecar + PIR, Go KT, Node, Vite). Berikutnya
memakai cache layer.

## Port

| Port | Layanan | Eksposur |
|---|---|---|
| 8080/tcp | nginx: web + `/api` + `/socket.io` + `/uploads` + `/api/ohttp/relay` | host |
| 8081/tcp | nginx API-only (profil `SIM_SPLIT_ORIGIN=1`): `/api`, `/socket.io`, `/uploads`, `/health`, `/api/ohttp/relay` | host (hanya profil split) |
| 33333/udp | sidecar WebTransport | host |
| 3478/udp + 49160–49200/udp | coturn | host (`network_mode: host`) |
| 55432/tcp, 56379/tcp | Postgres/Redis | **hanya** override E2E, loopback |
| 19464/tcp | exporter metrics API (`/metrics`) | **hanya** override E2E, loopback |

Postgres, Redis, PIR, KT, dan relay tidak pernah dipublikasikan ke host pada
`up.sh` biasa.

## Batas jaringan

- `edge` — web, API, relay, sidecar, coturn.
- `appnet` (internal) — API ↔ relay ↔ PIR ↔ KT.
- `data` (internal) — Postgres/Redis; hanya API dan sidecar.
- `split` (profil `SIM_SPLIT_ORIGIN=1`) — nginx mengekspos dua server blok:
  `app.localhost:8080` (web saja, `/api` 404) dan `api.localhost:8081`
  (`/api`, `/socket.io`, `/uploads`, `/health`, `/api/ohttp/relay`).
- `e2e-publish` (bridge, non-internal) — **hanya** saat override E2E; dipakai
  Postgres/Redis. Docker tidak mempublikasikan port container yang hanya
  terhubung ke network `internal: true`, jadi tanpa network ini
  `127.0.0.1:55432`/`56379` tidak pernah listening walau config compose benar.

`smoke.sh` memeriksa bahwa container `web` **tidak** bisa me-resolve
`postgres`/`redis`. Itu batas nyata, bukan sekadar nama jaringan.

## Perbedaan yang disengaja dari produksi

- **Aplikasi dilayani Vite dev server, bukan bundle produksi.** Suite E2E
  mengimpor modul sumber (`await import('/src/lib/…')` di dalam
  `page.evaluate`), jadi container `web` menjalankan `vite` dan nginx hanya
  mem-proxy `/` ke `web:5173`. Konsekuensinya `VITE_*` dibaca saat start
  (bukan dibakar), dan minify/tree-shake tidak diuji di stack — itu tugas
  `vite build` + job `build` di CI. Yang diuji stack adalah integrasi layanan
  nyata: API, coturn, WebTransport, OHTTP, PIR, KT, dan isolasi jaringan.
- **Sertifikat WebTransport self-signed dan di-pin.** Stack memakai Vite dev,
  jadi `VITE_TRANSPORT_CERT_HASH` dibaca saat start. Tanpa pin, browser menolak
  QUIC self-signed. Build produksi mengabaikan pin ini dan memakai sertifikat
  CA publik.
- **nginx me-resolve upstream lewat DNS Docker** (`resolver 127.0.0.11` +
  `proxy_pass` variabel). `docker compose up -d` yang hanya membuat ulang
  `server`/`web` memberi IP baru; tanpa ini edge yang tidak ikut dibuat ulang
  menembak IP lama dan seluruh stack tampak "API tidak siap" (502).
- **`NODE_ENV=development` di API.** Halaman disajikan `http://localhost`;
  cookie `secure` tidak akan terkirim. Selfhost produksi memakai TLS di edge.
- **PIR klien hidup di E2E** (`SIM_PIR_CLIENT=1`). Override E2E mengubah cron
  dirty dari 3 menit menjadi 5 detik (`PIR_DIRTY_REFRESH_CRON` di
  `docker-compose.e2e.yml`), dan helper pencarian menunggu satu tick sebelum
  mencari user baru. Uji manual memakai default 3 menit — tunggu ≤3 menit atau
  jalankan `docker compose exec server pnpm exec tsx scripts/pir-snapshot.ts`.
- **Tidak ada R2, push notification, Turnstile, pembayaran.** Jalur itu
  membutuhkan kredensial pihak ketiga; layanannya tetap boot dengan peringatan.
- **Satu mesin, lima label host.** KT auditor dan PIR B berbagi label
  `pir-b-ops`; PIR A terpisah. Itu membuktikan batas volume/mount dan jaringan,
  bukan independensi organisasi — operator yang sama tetap memegang semua host.
- **Split-origin manual, bukan gate CI.** Profil `SIM_SPLIT_ORIGIN=1` menguji
  CORS/cookie/absolute API URL dengan Chromium; ia tidak dijalankan suite E2E
  (yang butuh one-origin untuk `global.setup.ts`). `*.localhost` dipetakan
  Chromium, bukan semua resolver sistem — curl di `smoke.sh` memakai header
  `Host` agar tidak bergantung pada DNS.

## E2E

`scripts/sim/e2e.sh` memakai `web/playwright.stack.config.ts`:

- project `chrome` (WebTransport/QUIC nyata), `workers: 1`;
- tidak ada `webServer` — halaman dilayani Vite dev di container `web`
  (nginx stack mem-proxy `/`); API, coturn, WebTransport, OHTTP, PIR, dan KT
  adalah layanan nyata di jaringan Compose;
- global setup tetap `web/e2e/global.setup.ts`; Postgres/Redis dipublikasikan
  loopback lewat `deploy/sim/docker-compose.e2e.yml` karena
  `reset-test-env.ts` sengaja menolak host non-loopback;
- himpunan spec sama dengan snapshot gate `chrome` (a11y/PIR/storage/opfsApp
  punya stack sendiri), lalu `verify-required-tests.mjs --project chrome`
  dijalankan.
- `ohttp.spec.ts` **benar-benar berjalan** di sini, bukan skip: relay proses
  terpisah, kunci P-256 + X-Wing, token internal relay → gateway yang sama di
  kedua proses (`OHTTP_INTERNAL_TOKEN`), dan exporter metrics API dipublikasikan
  di `127.0.0.1:19464` supaya counter tag klien bisa dibaca. Kalau OHTTP mati di
  stack ini, spec gagal (bukan skip) karena `NYX_STACK_BASE_URL` diset.
- `PP_SYNC_REQUIRED=1` hanya di override E2E: gate Privacy Pass adalah
  konfigurasi produk yang lebih ketat dari default build ini (docs/43 §43.14),
  dan `up.sh` biasa membiarkannya kosong supaya perilaku manual = perilaku
  produk. Di harness, `privacyPassSync.spec.ts` membuktikan sync tanpa bukti
  ditolak 403 `PP_PROOF_REQUIRED` dan token sekali pakai diterima.
- `OHTTP_TRUSTED_PROXIES` sengaja kosong: hop nginx → relay di sini lewat
  jaringan container, jadi semua klien berbagi tag alamat nginx (limiter tetap
  per-tag, hanya tidak per-klien). Di selfhost hop itu loopback, yang sudah
  dipercaya default.

Spec PIR tetap diuji job terpisah (`test:e2e:pir`) karena membutuhkan snapshot
yang dibangun di tengah spec. Stack ini memverifikasi PIR di level layanan
(`smoke.sh` + job cron internal), bukan lewat UI.

## CI

Job `e2e-stack` di `.github/workflows/ci.yml` menjalankan `scripts/sim/e2e.sh`
di runner Linux: Docker Compose membangun seluruh image, menyalakan stack, lalu
Playwright berjalan di host terhadap `http://localhost:8080`.
