# `deploy/sim` — lingkungan simulasi penuh (staging-like) di satu host

Stack ini menyalakan **semua** layanan NYX dengan topologi yang sama seperti
deployment: web (Vite dev atau bundle produksi, lihat *Mode web* di bawah) di
belakang nginx, API, **relay WSS (`nyx-relay`)
proses terpisah dan tiga relay OHTTP (satu jalur umum + satu per share PIR)**,
sidecar WebTransport (QUIC/UDP), dua sidecar XOR-PIR, log KT v2 + auditor,
Postgres, Redis, dan coturn. API
dijalankan dengan `WSS_GATEWAY=relay`, jadi `/socket.io` benar-benar melewati
container `relay` — bukan kebetulan masih dilayani API. Ini sengaja lebih maju
dari default prod (`WSS_GATEWAY=api`): stack menguji **target cutover**, dan
rollback prod tetap bisa kembali ke gateway in-API tanpa deploy ulang. Tujuannya:
E2E Playwright dan uji manual memakai aplikasi
nyata, bukan dev server dengan separuh layanan dimatikan.

```bash
bash scripts/sim/up.sh        # build + nyalakan, cetak URL
bash scripts/sim/smoke.sh     # cek setiap layanan + isolasi jaringan
bash scripts/sim/down.sh      # hentikan (volume dipertahankan)
bash scripts/sim/e2e.sh       # Playwright penuh terhadap stack
```

Aplikasi: <http://localhost:8080> (API same-origin di `/api`).

Kalau Anda memanggil compose sendiri (bukan lewat skrip), **wajib** menyertakan
`--env-file .sim/env`:

```bash
docker compose -f docker-compose.yml --env-file .sim/env ps
```

Tanpa itu `${SIM_*}` jatuh ke default `not-for-prod` bawaan compose: JWT sidecar
≠ JWT API, cert hash WebTransport kosong, kunci manifest PIR hilang, dan token
admin PIR berbeda. Stack tetap "hidup", tetapi WebTransport/PIR diam-diam mati.

Profil split-origin (meniru `app.*` / `api.*` produksi, docs/10 §10.20):

```bash
SIM_SPLIT_ORIGIN=1 bash scripts/sim/up.sh   # app.localhost:8080, api.localhost:8081
SIM_SPLIT_ORIGIN=1 bash scripts/sim/smoke.sh
```

Di profil itu origin aplikasi **tidak** melayani `/api` (404); API absolut,
CORS, `COOKIE_DOMAIN=localhost`, dan socket.io ke origin API (nginx → `relay`)
ikut diuji. Suite E2E tetap same-origin (`localhost:8080`) karena global setup-nya
memakai port itu.

## Mode web: `dev` vs `prod`

Satu service `web`, dua image, dipilih lewat `SIM_WEB_MODE`:

```bash
bash scripts/sim/up.sh                      # dev (default): Vite dev server
SIM_WEB_MODE=prod bash scripts/sim/up.sh    # prod: vite build + nginx statis
```

| Mode | Image | Isi | Untuk |
|---|---|---|---|
| `dev` (default) | `nyx-sim-web:dev` | Vite dev server, `/src/...` bisa diimpor | `scripts/sim/e2e.sh`, debug cepat |
| `prod` | `nyx-sim-web:prod` | `vite build` (minify/tree-shake), service worker, disajikan nginx | tes manual seperti pengguna sungguhan |

Image `prod` memakai nginx Alpine + `nginx-mod-http-brotli` supaya `.br` yang
di-emit `vite-plugin-compression2` disajikan (`brotli_static`), bukan dikompres
ulang dinamis oleh `edge` — entri JS ~25% lebih kecil. Image resmi
`nginx:alpine` tidak punya modul itu.

Keduanya mendengarkan port `5173` di jaringan Compose, jadi `nginx` `edge`
tetap menembak `web:5173` tanpa tahu mode mana yang aktif. Nama image berbeda
per mode supaya berganti mode tidak menimpa image lain.

Di mode `prod` semua `VITE_*` **dibakar saat build** (build arg dari
`docker-compose.yml`); `SIM_TRANSPORT_CERT_HASH` sudah tersedia karena `up.sh`
menghitung pin sertifikat sebelum `build web`. Konsekuensi yang perlu diingat:

- suite E2E **tidak bisa** memakai mode prod — spec mengimpor `/src/...`;
  `scripts/sim/e2e.sh` selalu memaksa `SIM_WEB_MODE=dev`;
- service worker dari build prod bisa menyajikan aset lama setelah Anda
  berganti mode/kode. Lakukan hard reload atau *Clear site data* di
  DevTools saat berpindah dari prod ke dev (dan sebaliknya);
- **state browser terikat ke akun, bukan ke stack.** Vault SQLite/IndexedDB
  disegel dengan `masterSeed` akun. Kalau stack dibangun ulang (DB kosong)
  atau Anda berganti mode/akun di origin yang sama, baris lama tidak bisa
  didekripsi (`Kunci database SQLite tidak dapat dibuka`, `ciphertext cannot
  be decrypted using that key`) dan pre-key bundle gagal diunggah. Sebelum
  mendaftar akun baru, hapus site data `localhost:8080` (IndexedDB, OPFS,
  localStorage, sessionStorage, service worker, cookie) atau pakai
  profil/incognito bersih.

## Host-group (mirip tier 5-host)

Setiap service diberi label `nyx.host` yang menyatakan host perannya di
`docs/43` §43.6.4. `smoke.sh` memeriksa label itu, jadi batas "auditor bukan di
host log" dan "PIR A ≠ PIR B" tidak bisa hilang diam-diam saat compose diubah.

| `nyx.host` | Service |
|---|---|
| `core` | postgres, redis, migrate, server (API), relay (WSS `:4001`), web, edge (nginx) |
| `edge` | sidecar WebTransport, ohttp-relay, ohttp-relay-a, coturn |
| `kt` | kt-init, kt-query (log KT + snapshot) |
| `pir-a` | pir-a |
| `pir-b-ops` | pir-b, kt-auditor, ohttp-relay-b |

Semua tetap satu mesin Docker; label + asersi yang membuat pemisahannya nyata
untuk keperluan uji. Yang benar-benar dipisah di stack ini: auditor tidak
me-mount `ktdata` (hanya `ktauditor-key` + state), dan PIR A/B memakai volume
shard masing-masing.

## Yang dibuat `up.sh`

| Artefak | Lokasi | Catatan |
|---|---|---|
| Rahasia acak | `.sim/env` (0600, gitignored) | DB, JWT/CSRF/CHAT, pepper, token internal OHTTP/PIR, TURN; kunci yang hilang dari env lama dilengkapi otomatis tanpa mengganti nilai yang sudah dipakai |
| Kunci VAPID | `.sim/env` | dibuat sekali untuk server + `VITE_VAPID_PUBLIC_KEY`; push tetap nonaktif di build dev |
| Kunci gateway OHTTP | `.sim/env` | P-256 **dan** X-Wing (hybrid), dibuat sekali; rotasi = hapus baris `OHTTP_*` lalu `up.sh` |
| Kunci manifest PIR | `.sim/pir-keys/{a,b}.key` + `.sim/env` | ML-DSA-65 deterministik per peran (`a` dan `b` memakai kunci berbeda) |
| Sertifikat WebTransport | volume `sidecar-certs` | Self-signed, hash di-pin ke build web |
| Config + kunci KT v2 | volume `ktdata` | Dibuat `nyx-kt-v2-init`; **tidak** pernah lewat CI |

Build pertama beberapa menit (Rust sidecar + PIR, Go KT, Node, Vite). Berikutnya
memakai cache layer.

Dua hal yang membuat build pertama tahan jaringan buruk (jangan dihapus):

- `pnpm install` di `Dockerfile.node` / `Dockerfile.web.{dev,prod}` memakai
  `--trust-lockfile`. Tanpa itu pnpm memverifikasi ulang kebijakan
  supply-chain untuk ~1400 entri lockfile dengan menembak metadata registry
  satu per satu; di jaringan yang lambat ini berakhir
  `ERR_PNPM_MINIMUM_RELEASEAGE_VIOLATION` setelah belasan menit walau lockfile
  valid. Lockfile sudah diverifikasi `pnpm install` di host/CI.
- Store pnpm ada di BuildKit cache mount (`id=pnpm-store`) yang dibagi keenam
  service Node, jadi tarball diunduh sekali dan bertahan antar build
  (`docker builder prune` menghapusnya).


## Port

| Port | Layanan | Eksposur |
|---|---|---|
| 8080/tcp | nginx: web + `/api` + `/socket.io` + `/uploads` + `/api/ohttp/relay{,a,b}` | host |
| 8081/tcp | nginx API-only (profil `SIM_SPLIT_ORIGIN=1`): `/api`, `/socket.io`, `/uploads`, `/health`, `/api/ohttp/relay{,a,b}` | host (hanya profil split) |
| 33333/udp | sidecar WebTransport | host |
| 3478/udp + 49160–49200/udp | coturn | host (`network_mode: host`) |
| 55432/tcp, 56379/tcp | Postgres/Redis | **hanya** override E2E, loopback |
| 19464/tcp | exporter metrics API (`/metrics`) | **hanya** override E2E, loopback |

Postgres, Redis, PIR, KT, relay WSS, dan ketiga relay OHTTP tidak pernah
dipublikasikan ke host pada `up.sh` biasa. Klien mencapai relay WSS lewat nginx
`/socket.io`; port `4001`/`4100` hanya hidup di jaringan Compose.

## Batas jaringan

- `edge` — web, API, relay WSS, relay OHTTP umum/A/B, sidecar, coturn (ingress nginx).
- `appnet` (internal) — API ↔ relay OHTTP ↔ PIR ↔ KT.
- `data` (internal) — Postgres/Redis; hanya API, relay WSS, dan sidecar.
- `split` (profil `SIM_SPLIT_ORIGIN=1`) — nginx mengekspos dua server blok:
  `app.localhost:8080` (web saja, `/api` 404) dan `api.localhost:8081`
  (`/api`, `/socket.io`, `/uploads`, `/health`, `/api/ohttp/relay{,a,b}`).
- `e2e-publish` (bridge, non-internal) — **hanya** saat override E2E; dipakai
  Postgres/Redis. Docker tidak mempublikasikan port container yang hanya
  terhubung ke network `internal: true`, jadi tanpa network ini
  `127.0.0.1:55432`/`56379` tidak pernah listening walau config compose benar.

`smoke.sh` memeriksa bahwa container `web` **tidak** bisa me-resolve
`postgres`/`redis`. Itu batas nyata, bukan sekadar nama jaringan.

## Perbedaan yang disengaja dari produksi

- **Default `web` adalah Vite dev server, bukan bundle produksi.** Suite E2E
  mengimpor modul sumber (`await import('/src/lib/…')` di dalam
  `page.evaluate`), jadi mode `dev` menjalankan `vite` dan nginx hanya
  mem-proxy `/` ke `web:5173`. Konsekuensinya `VITE_*` dibaca saat start
  (bukan dibakar), dan minify/tree-shake tidak diuji di stack — itu tugas
  `vite build` + job `build` di CI. Untuk tes manual terhadap bundle
  produksi, jalankan `SIM_WEB_MODE=prod bash scripts/sim/up.sh` (lihat
  *Mode web*); yang tetap diuji stack adalah integrasi layanan nyata: API,
  coturn, WebTransport, OHTTP, PIR, KT, dan isolasi jaringan.
- **Sertifikat WebTransport self-signed dan di-pin.** Mode `dev` membaca
  `VITE_TRANSPORT_CERT_HASH` saat start; mode `prod` membakarnya sebagai build
  arg. Tanpa pin, browser menolak
  QUIC self-signed. Deployment produksi sungguhan membiarkan variabel ini kosong
  dan memakai sertifikat CA publik.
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
  Kedua share memakai relay OHTTP berbeda (`ohttp-relay-a`/`-b`), sesuai
  docs/42 §42.7.
- **Tidak ada R2, Turnstile, atau pembayaran.** Jalur itu membutuhkan
  kredensial pihak ketiga; layanannya tetap boot dengan peringatan. VAPID lokal
  dibuat `up.sh`, tetapi push tetap nonaktif di build dev (`isPushSupported()`),
  jadi fitur push baru teruji di build produksi.
- **Satu mesin, lima label host.** KT auditor, PIR B, dan relay OHTTP share B
  berbagi label `pir-b-ops`; PIR A dan relay OHTTP share A terpisah. Itu
  membuktikan batas volume/mount dan jaringan, bukan independensi organisasi —
  operator yang sama tetap memegang semua host.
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
  di `127.0.0.1:19464` supaya counter tag klien bisa dibaca. Karena klien PIR
  aktif, pencarian memakai dua relay share (`relay-a`/`relay-b`); relay umum
  (`/api/ohttp/relay`) tetap dipakai jalur OHTTP lain. Kalau OHTTP mati di stack
  ini, spec gagal (bukan skip) karena `NYX_STACK_BASE_URL` diset.
- `PP_SYNC_REQUIRED=1` hanya di override E2E: gate Privacy Pass adalah
  konfigurasi produk yang lebih ketat dari default build ini (docs/43 §43.14),
  dan `up.sh` biasa membiarkannya kosong supaya perilaku manual = perilaku
  produk. Di harness, `privacyPassSync.spec.ts` membuktikan sync tanpa bukti
  ditolak 403 `PP_PROOF_REQUIRED` dan token sekali pakai diterima.
- `OHTTP_TRUSTED_PROXIES` diisi rentang jaringan Docker (`172.16.0.0/12`) di
  stack ini: nginx berada di jaringan container, bukan loopback, jadi tanpa itu
  relay mengabaikan `CF-Connecting-IP` dan semua klien berbagi satu tag limiter.
  Jangan pakai rentang selebar ini di host tanpa isolasi jaringan.
- **`up.sh` menunggu setiap service siap**, bukan hanya `/health` API: server,
  relay WSS, ketiga relay OHTTP, KT query/auditor, PIR A/B, sidecar, web, dan
  edge. Kalau satu gagal, skrip mencetak log service itu dan keluar non-zero,
  sehingga stack setengah hidup tidak lagi terlihat seperti sukses.

Spec PIR tetap diuji job terpisah (`test:e2e:pir`) karena membutuhkan snapshot
yang dibangun di tengah spec. Stack ini memverifikasi PIR di level layanan
(`smoke.sh` + job cron internal), bukan lewat UI.

## CI

Job `e2e-stack` di `.github/workflows/ci.yml` menjalankan `scripts/sim/e2e.sh`
di runner Linux: Docker Compose membangun seluruh image, menyalakan stack, lalu
Playwright berjalan di host terhadap `http://localhost:8080`.
