# 11 — Testing

## 11.1 Unit tests

| Package | Runner | Command | Count |
|---|---|---|---|
| server | `node:test` via `tsx` (Jest config is dead — ignore it) | `pnpm --filter nyx-server run test` | 86 files / 693 tests (691 pass + 2 skip) |
| web | Vitest (jsdom) | `pnpm --filter nyx-web run test` | 128 files / 1038 tests |
| kt-query | `go test` lewat `build.sh test` (vendor, tanpa jaringan) | `server/kt-query/build.sh test` | 147 tests (`go test ./...`, semua lulus) |
| sidecar | `cargo test` (Rust, murni tanpa soket); CI juga menjalankan `cargo fmt --all -- --check` + `cargo clippy --all-targets -- -D warnings` (job `sidecar`, sama seperti `pir-sidecar`) | `cd server/transport-sidecar && cargo test` | 2 targets / 25 tests (19 lib + 6 sertifikat) |
| everything | — | `pnpm -r --if-present run test` | 214 files (server 86 + web 128) |
| DR oracle | Go (implementasi kedua, tanpa libsodium) | `cd tools/dr-oracle && go run . -check` | vektor 9 test web + interop 4 test |

Server tests are listed explicitly in `server/package.json` (`tsx --test tests/…`). They must **not** require Postgres/Redis — Prisma clients are faked (see `tests/sessionKeys.test.ts`).

Web test files live in `src/lib/__tests__/` (biometric/auto-unlock, cover traffic, group metadata/roster/pseudonyms, pairwise key delivery, refresh lock/retry, shadow-vault delete, socket sync/listeners, transport mode/queue, burner file data, local at-rest sealing + SQLite storage invariants, backup format/payload/transport/restore/bench, search index/bench, parser fuzz), `src/store/__tests__/` (connection, send watchdog, silent refresh, participant sync, unread count), `src/utils/__tests__/` (date, sanitize, tempId, typeGuards, url), and `src/components/__tests__/passwordPromptBiometric.test.tsx`.

Covered areas: password hashing, `safeEqualStrings`, JWT, `toRawServerMessage` (incl. a regression guard that `ciphertext` is never emitted), session-key blind relay, type guards, sanitize (XSS + secret redaction), URL helpers, date formatting.

```bash
# Single test file
cd server && pnpm exec tsx --test tests/mappers.test.ts
cd web && npx vitest run src/utils/__tests__/sanitize.test.ts
```

### Test penulisan Key Transparency itu opt-in (jangan diubah)

Dua test menulis entri **sungguhan** ke log KT (`keyTransparency.test.ts` dan
`ktIdentityLog.test.ts`). Keduanya sengaja **skip** kecuali diminta eksplisit:

```bash
cd server && NYX_KT_LIVE_WRITE=1 KT_V2_SERVER_URL=http://127.0.0.1:18088 \
  pnpm exec tsx --test tests/ktIdentityLog.test.ts
```

Gate-nya **bukan** keberadaan `KT_V2_SERVER_URL`, dan jangan pernah dikembalikan ke
sana: `server/.env` selalu mengisi variabel itu dan `src/config.ts` memuat dotenv,
jadi gate lama membuat `pnpm test` menulis entri uji ke log yang sedang
dikonfigurasi. Itu terjadi 2026-10-17 (dua entri orphan masuk log self-host
`127.0.0.1:8081`; log KT append-only, jadi tidak bisa dihapus). Guard-nya ada di
`ktIdentityLog.test.ts` (`guard: penulisan live hanya dengan opt-in eksplisit`).
Sejak log v1 pensiun (`docs/38`) satu-satunya penulis adalah log v2 — pakai port
tulis v2 (default `8088`; contoh di atas memakai `18088` agar tidak menyentuh log
yang sedang berjalan).

## 11.1b Backup benchmark harness (WS-C fase 5)

The framed-backup export/import path has a dedicated benchmark harness that reports
**wall time + peak memory** (implementation: `docs/31` §31.6d).

```bash
# Normal suite runs a 200-message sanity bench (always on, fast).
pnpm --filter nyx-web run test

# Full 10k-message benchmark; prints the report (time, peak heap/RSS, integrity).
pnpm --filter nyx-web run bench:backup
```

- Fixture is deterministic (LCG, no `Math.random`) and in-memory, so no IndexedDB
  or browser is required. **IndexedDB I/O time is therefore NOT included** — the numbers
  are a lower bound for crypto + serialization, not a browser profile.
- Peak memory is sampled from `process.memoryUsage()` every 10 ms during each phase.
- Gate thresholds live in `BACKUP_BENCH_BUDGET` and are deliberately loose so they
  do not flake across CI/VPS machines; the real numbers are always printed.
- Reference run (dev, Linux, Node 26, two consecutive runs, ±10 %):
  10 000 messages → 20 272 records, 4.62 MB / 79 frames; export 1.34–1.51 s,
  restore 0.62–0.77 s, peak heap ~147 MB.

## 11.1c Fuzz parsers — input tak terpercaya (WS-G(5))

Dua harness fuzz yang **deterministik** (temuan bisa direproduksi dari seed)
menutup gate `docs/30` §30.11 butir (4) "fuzz jalan ≥1 jam tanpa crash":

```bash
# Web (TS): parseTransportHello, readBackupHeader, parseBackupArchive,
# readBackupChunk, unpadBackupPayload — default cepat, perpanjang lewat env.
pnpm --filter nyx-web run fuzz:parsers             # 50k iterasi/target
NYX_FUZZ_SECONDS=3600 pnpm --filter nyx-web run fuzz:parsers:hour

# Sidecar (Rust): bingkai `[opcode][len:u32 BE][payload]` + HELLO, termasuk
# differential test melawan implementasi referensi kedua.
cd server/transport-sidecar && cargo test        # 20k iterasi (masuk CI)
NYX_FUZZ_SECONDS=3600 cargo run --release --bin fuzz-framing
```

- Parser yang diuji menerima input dari **peer/berkas pengguna**, jadi
  invariantnya bukan "tidak crash" saja: nilai yang diterima juga diperiksa
  bentuknya (mis. salt header = 16 byte, `frameCount ≥ 1`, `hello.caps` dalam
  batas), dan hanya `BackupFormatError` yang boleh dilempar.
- Harness punya **self-test**: target yang sengaja rusak harus dilaporkan sebagai
  temuan (`fuzzParsers.test.ts`), supaya "0 temuan" tidak berarti "harness mati".
- Angka referensi (dev, Linux, Node 26 / rustc 1.95): web 5 target × 100k iterasi
  = 500k input dalam ~50 s (0 temuan); sidecar 160,9 juta iterasi dalam 300 s
  (536k iterasi/detik, 0 temuan) → gate 1 jam ≈ 1,9 miliar input.
- Yang **belum** di-fuzz: verifier proof key-transparency (kodenya sudah ada dan
  dikunci 86 test KT, tetapi belum punya target fuzz sendiri) dan parser framing
  bidi sisi sidecar yang membaca dari soket (hanya keputusan murninya yang diuji).

## 11.1d Coverage — lantai per modul, bukan target global

Coverage di repo ini **alat diagnosis**. Angka global (web: 30% lines) tidak
pernah dipakai sebagai gerbang: itu bisa naik-turun karena berkas yang sudah
teruji dan justru menutupi modul kritis yang tak diuji. Yang mengikat adalah
lantai per-glob.

```bash
pnpm --filter nyx-web run test:coverage       # v8, laporan di web/coverage/
pnpm --filter nyx-server run test:coverage    # Node native + daftar tes dari package.json
node scripts/check-changed-lines.mjs --lcov web/coverage/lcov.info --base origin/main
```

- **Web** (`web/vite.config.ts` → `test.coverage`): reporter `text`, `json-summary`,
  `html`, `lcov`; `reportOnFailure: true` supaya run merah tetap menghasilkan
  angka (itu justru saat paling dibutuhkan). Lantai 4 Nov 2026 (baseline satu run
  penuh, 137 berkas lulus, margin beberapa poin di bawah angka terukur):

  | Glob | Lantai (lines/branches) | Terukur (agregat / berkas terlemah) |
  |---|---|---|
  | `src/lib/spqr*.ts` | 90 / 66 | 95,8 / 83,6 — 91,8 / 68,2 |
  | `src/lib/kt*.ts` | 58 / 46 | 77,2 / 68,9 — 61,0 / 48,8 |
  | `src/lib/group*.ts` | 45 / 41 | 76,8 / 67,8 — 47,7 / 43,7 |
  | `src/lib/privacy*.ts` | 52 / 56 | 85,3 / 68,3 — 54,5 / 58,8 |
  | `src/lib/keychainDb.ts` | 30 / 21 | 32,5 / 23,1 |
  | `src/lib/messagePipeline.ts` | 2 / 3 | 2,1 / 3,3 |

  Threshold glob di Vitest berlaku **per berkas**, jadi angka di kolom "lantai"
  diturunkan dari berkas terlemah pada glob itu, bukan dari agregatnya. Naikkan
  setiap kali tes ditambah; jangan turunkan tanpa alasan yang dicatat di sini.
- **Celah yang diakui, bukan diklaim tertutup:** `src/utils/crypto.ts` (3.744
  baris) hanya 1,2% lines di unit test — hampir seluruh permukaannya berjalan di
  crypto worker dan diuji lewat E2E; `keychainDb.ts` 32% dan
  `messagePipeline.ts` 2% karena jalurnya menuntut browser/SQLite OPFS sungguhan.
  Karena itu ketiganya TIDAK diberi lantai 80%: lantai palsu hanya akan memaksa
  orang menaikkan angka dengan tes yang tidak membuktikan apa pun.
- **Server** (`server/scripts/test-coverage.mjs`): membaca script `test` (satu-
  satunya daftar berkas tes) lalu menjalankannya dengan flag Node, jadi tidak ada
  daftar kedua yang bisa menyimpang. Baseline 3 Nov 2026 **lines 77,3% · branches
  84,7% · functions 79,4%** → gate 72/78/74. Node native hanya mengeluarkan
  laporan teks (tidak ada lcov), jadi changed-lines server belum mungkin.
- **Changed-lines** (`scripts/check-changed-lines.mjs`): membandingkan baris yang
  diubah terhadap `lcov.info`, tanpa dependensi Python. Di CI jalan di PR saja
  pada job `unit` dan **belum memblokir** (`continue-on-error`) sampai angka
  global stabil 10 run. Uji manual dengan fixture: `--diff-file <patch>`
  menggantikan `git diff`, sehingga skrip ini bisa diuji tanpa repo berubah.

## 11.2 E2E (Playwright)

```bash
cd web
pnpm exec playwright test --project=chromium
pnpm exec playwright test e2e/auth.spec.ts --project=chromium   # single spec
```

**Prerequisites (local):**
- Postgres + Redis running.
- API dev: `pnpm --filter nyx-server dev`.
- Web dev: `pnpm --filter nyx-web dev`.
- `e2e/call.spec.ts` needs a **running coturn** whose static auth secret matches the server (`TURN_URLS` + `TURN_STATIC_AUTH_SECRET`, `docs/30` §30.9 WS-E(1)). Locally (docker, loopback peers → `allow-loopback-peers` is required, coturn refuses loopback peers by default):
  ```bash
  cat > /tmp/coturn.conf <<'EOF'
  listening-ip=127.0.0.1
  relay-ip=127.0.0.1
  listening-port=3478
  min-port=49160
  max-port=49200
  use-auth-secret
  static-auth-secret=<same as server TURN_STATIC_AUTH_SECRET>
  realm=nyx.local
  fingerprint
  no-cli
  no-tls
  no-dtls
  allow-loopback-peers
  log-file=stdout
  EOF
  docker run -d --name nyx-coturn --network host \
    -v /tmp/coturn.conf:/etc/coturn/turnserver.conf:ro coturn/coturn:4.6-alpine
  ```
  CI does the same in the `e2e-chrome` job (apt coturn + `/etc/turnserver.conf` + `ss -lun | grep :3478`). Without coturn the spec **skips with a written reason** — it never passes through Cloudflare TURN instead.
- `call.spec.ts` needs the **chrome** project (`--project=chrome`): it drives `RTCPeerConnection` from the page, which works in any Chromium, but the spec belongs with the full-browser job and only Chrome has WebTransport next to it. It exchanges SDP **without trickle ICE**, so it must wait for `iceGatheringState === 'complete'` before `setRemoteDescription` — handing over candidate-less SDP makes ICE stall in `new` and looks exactly like "coturn is broken".
- WebTransport specs additionally need the Rust sidecar (they **auto-skip** when `WebTransport` is undefined — e.g. headless Chromium without QUIC).
  - Perhatikan: di Chromium yang **punya** `WebTransport` tapi sidecar-nya tidak jalan (mesin dev), spec burner/transport **tidak** skip — mereka gagal di `ESTABLISHING_UPLINK`. Jalankan sidecar (`cargo build --release` + `JWT_SECRET`/`REDIS_URL`/`TRANSPORT_PORT=33333`) atau pakai `--project=chrome` seperti CI.

**Important quirks:**
- `workers: 1` (serial) — the suite is flaky in parallel against one local server.
- **`pnpm --filter nyx-web run test:e2e:ohttp`** (`playwright.ohttp.config.ts`) menyalakan API di **:4100** dan Vite di **:5273**. Di selfhost yang relay OHTTP-nya sudah hidup (`nyx-ohttp-relay` juga memakai :4100), stack uji itu gagal `EADDRINUSE` — hentikan relay dulu (`systemctl --user stop nyx-ohttp-relay`) atau jalankan suite di checkout/mesin terpisah. Port itu hardcoded di config (CI tidak punya relay di host yang sama). Stack yang sama menyalakan `PP_SYNC_REQUIRED=1` dan menjalankan `e2e/privacyPassSync.spec.ts` (sync tanpa cookie: 403 tanpa bukti, 200 dengan token, 403 saat token diulang).
- `e2e/global.setup.ts` wipes the local DB + Redis (`server/scripts/reset-test-env.ts`). Never run against a valuable database. **Failure mode worth knowing (2026-10-17):** if `server/.env` has `NODE_ENV=production`, the reset script refuses (exit 1, `DANGER: Attempted to wipe database in non-local/production environment!`) and Playwright aborts before the first spec — every E2E run on such a machine is impossible, and the message looks like a setup bug. Run E2E with a test env (`NODE_ENV` not `production`), don't edit `.env` around the guard.
- **Selfhost `.env` membuat suite mustahil tanpa override (terukur 2026-11-05, 2 run @37 menit).** Tiga nilai produksi menghalangi, dan gejalanya menyesatkan:
  1. `ABUSE_REGISTRATION_GUARD=on` membatasi 20 registrasi/jam/IP; suite membuat 20+ akun, jadi sisanya berhenti di layar registrasi dengan `REGISTRATION_BURST_LIMIT` (bukan error E2E).
  2. `VITE_PIR_ENABLED=1` + `PIR_ENABLED=0` → klien memanggil `/api/pir/params` yang menjawab 404 (`PirError: params HTTP 404`) dan pencarian menampilkan "No users found" — tidak ada fallback diam-diam, sesuai desain. Bila PIR justru hidup, akun baru belum masuk snapshot sampai 3 menit.
  3. Skema DB selfhost bisa tertinggal dari `prisma/schema.prisma`; `global.setup` hanya menghapus baris, bukan `db push`. Contoh nyata: kolom `SessionKey.issuedByServer` belum ada → `POST /api/conversations` 500 (`P2022`).
  Jalankan API uji dan web dengan override (env proses menang atas `.env`), setelah `cd server && PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=yes pnpm exec prisma db push`:
  `ABUSE_REGISTRATION_GUARD=off PIR_ENABLED=0 NODE_ENV=development pnpm --filter nyx-server dev`
  `VITE_PIR_ENABLED=0 VITE_OHTTP_ENABLED=0 npx playwright test --project=chromium`
  Vite yang sudah berjalan dari run sebelumnya **memoize env lama** (`reuseExistingServer`); hentikan :5173 dulu bila mengubah `VITE_*`, atau override tidak berpengaruh dan hasilnya menyesatkan.
- **Suite E2E selalu memakai API lokal, bukan `VITE_API_URL` di `web/.env`.** Bila berkas itu berisi URL absolut (mis. `https://api.<domain>`), tanpa paksaan seluruh suite menulis ke **API produksi**: registrasi akun uji, pesan, dan unggahan sungguhan masuk ke sana — sementara spec-nya mengira sedang menguji stack lokal, dan endpoint baru selalu `404` di sana (gejalanya "fitur belum ada", bukan "salah target"). `playwright.config.ts` karena itu memaksa `VITE_API_URL=/api` untuk dev server web (env proses menang atas berkas `.env` di Vite), sehingga request lewat proxy dev server → API lokal (`NYX_E2E_API_PROXY_TARGET`, default `http://localhost:4000`). Kalau butuh stack terisolasi, jalankan API di port lain (mis. `PORT=4001 pnpm --filter nyx-server dev`) lalu set `NYX_E2E_API_PROXY_TARGET=http://localhost:4001`.
- Registration helpers walk the full onboarding modal chain (Proof of Trust → Recovery → Secure Phrase → Verify Sequence ×2 close → System Init). They live in `e2e/helpers/registration.ts` (WS-G(7)) — import `registerUser` (or `registerUserViaBiometric` for the Settings spec); do not copy them back into specs.
- **Quick Tour hanya ter-mount SETELAH bootstrap selesai** (`Chat.tsx` mensyaratkan `!isBootstrapping && user.hasCompletedOnboarding === false`), dan setelah registrasi `isBootstrapping` masih `true` sampai ada reload halaman. Artinya `dismissOnboardingTour(page)` di `registerUser` tidak menemukan apa pun untuk spec yang tidak pernah reload — dan sebaliknya spec yang **melakukan reload** (`page.goto`, `page.reload`) melihat tour muncul lalu: overlay `fixed inset-0`-nya menolak klik berikutnya (`subtree intercepts pointer events`). Jadi: panggil `dismissOnboardingTour(page)` SETELAH setiap navigasi penuh, bukan hanya sekali setelah registrasi. Klik `×` menandai onboarding selesai di server, jadi tour tidak kembali setelah reload berikutnya.
- **State burner host hidup HANYA di RAM** (`useBurnerStore.activeSessions`). `page.goto('/chat/<roomId>')` me-reload halaman → DR host hilang → komposer host terkunci di "Waiting for guest to establish secure connection..." (lampiran tak bisa dikirim), dan baris conversation-nya bisa belum terbaca lagi karena persistensi ke IndexedDB bersifat fire-and-forget. Buka room burner lewat **baris sidebar (navigasi in-app)**, tunggu preview pesan guest muncul (bukti `burner:receive` sudah menginisialisasi DR host), baru berinteraksi — lihat `e2e/regression.spec.ts` (`openBurnerChatOnHost`).
- **Halaman guest `/drop` tidak boleh melewati bootstrap sesi aplikasi**: guest bukan akun server (`GET /api/users/me` → 401) dan fallback 401 bootstrap **menghapus cookie `at`** milik sesi ephemeral yang baru diterbitkan `POST /api/auth/burner`. Akibatnya identitas guest berganti dan `burner:reply` (relay ke anggota `burner:room:<roomId>`) tidak pernah sampai — gejala: guest hanya melihat pesannya sendiri. Guard ada di `App.tsx` (bootstrap dilewati di `/drop`) dan `BurnerChat.tsx` (join ulang tiap transport `connect`).
- **Destroy burner asinkron, dan barrier-nya harus di penyimpanan persisten** bukan di UI: `deleteConversation` menghapus baris dari state UI **sinkron** lalu menunggu hapus SQLite, sementara handler klik `ChatWindow` tidak menunggu rantai itu. Menunggu baris sidebar hilang saja TIDAK cukup (terbukti flaky 2026-10-15: lulus 2 dari 4 run suite, dengan snapshot kegagalan memperlihatkan baris burner `Unknown / No messages yet` kembali setelah reload). Pola yang dipakai `regression.spec`: `expect.poll` atas `getAppRow('conversations', roomId)` + `readSqliteConversationRows(roomId)` harus `0/0` sebelum reload — gagal di barrier itu berarti penghapusan memang tidak pernah tertulis.
- Slow assertions use `expect.poll` / generous timeouts. Registration is **15–20 s on an idle box but 40–70 s measured while busy** (Argon2 in the worker competes with everything else on one core), so `helpers/registration.ts` waits **90 s** for the Proof-of-Trust modal and specs that register **must** raise the global timeout (`test.setTimeout(180000)`; `chat.spec` uses 480 s because it also mines PoW). The default 60 s timeout is eaten by registration alone: specs then die mid-flow and the failure message points at whatever line happened to be running — that is how `settings.spec` looked like a broken eject flow, and how the 60 s claim in this file went unnoticed.
- **Latency assertions must exclude the sender's local crypto.** `transport.spec` measures the *relay leg* (optimistic bubble visible → peer bubble readable, budget 8 s) and only logs the raw end-to-end number, because Argon2 + DR session setup on the sender measured 1.8–4.5 s on the same machine and made the total swing 7.4–17.2 s with identical code.
- **PoW waits must be as wide as the client's own PoW timeout, not wider.** `minePoW` is **Argon2id at 16 MB per attempt** (`crypto.worker.ts`) hunting a hex prefix of `floor(difficulty/2)` zeros; `chat.spec`'s verify flow reaches difficulty 6 (registration already burnt one challenge, the upgrade takes a second → `min(4 + count, 8)`), i.e. ~16³ ≈ 4096 Argon2id evaluations. A 60 s badge wait failed ~1 run in 5 with the modal still showing “Mining hash collision…” — a crypto-budget failure that reads like a broken locator. The wait is now the client's own 300 s (`crypto-worker-proxy.minePoW`) and the spec's global timeout sits **above** it (480 s), so a genuine mine failure surfaces as the badge assertion instead of a global timeout that hides the cause.
- **`e2e/spqr.spec.ts` (ratchet v2 / braid SPQR)** membuktikan jalur versi paralel dari amplop yang tersimpan **di server** (`dr.v === 2`, ada `b`, tanpa `kemPk`) sambil memastikan peer benar-benar membaca plaintext. Ia butuh jalur v2 aktif: di CI sidecar mengiklankan `spqr-ratchet`; di mesin dev tanpa sidecar jalankan `VITE_SPQR_FORCE_V2=1 pnpm --filter nyx-web dev` (override hanya dihormati di build DEV). Bila keduanya tidak ada, spec **skip dengan alasan tertulis** — bukan lulus palsu.
  - Test kedua menutup **rollback operator** dengan dua klien: satu klien dipaksa kembali ke v1 lewat kill switch runtime DEV (`localStorage['nyx_spqr_force_v1']`, konstanta `SPQR_RUNTIME_KILL_SWITCH_KEY`) karena `VITE_SPQR_FORCE_V1` bersifat build-time (= sama untuk semua klien, jadi rollback satu klien tidak bisa diuji). Yang diasersikan: klien yang di-rollback **mengirim v1 lagi di wire**, peer tetap bisa membacanya (state v1 tidak pernah ditimpa), pesan v2 dari peer **tetap terbaca** di klien yang di-rollback, dan baris state braid-nya masih ada.
  - Pembacaan amplop WAJIB menunggu pesan benar-benar tersimpan di server (`expect.poll` atas jumlah item) — pesan muncul di UI secara optimistis, jadi membaca "pesan terbaru" tanpa poll akan mengambil pesan sebelumnya.
- Tombol tutup `×` modal onboarding **jangan** diklik lewat `locator(...).first().click()`: saat berpindah langkah, modal lama masih ber-animasi keluar sehingga Playwright menunggu "stabil" sampai timeout. Pakai `dismissModalCloseButton` dari `helpers/registration.ts` (resolve ulang + `force`).
- Kalau registrasi "berhasil" (201) tapi onboarding tak lanjut, cek apakah muncul `PasswordPromptModal`: jalur at-rest tidak boleh memanggil `getMasterSeed()` (yang memunculkan prompt) — pakai `getMasterSeedIfUnlocked()` (lihat `CHANGELOG` 2026-10-13).

### 11.2a Stack simulasi penuh (semua layanan)

Suite dev di atas hanya menyalakan API + Vite; WebTransport, OHTTP, PIR, dan KT
punya job/stack terpisah. Untuk menguji aplikasi **nyata** dengan semua layanan
hidup sekaligus ada stack Docker Compose di `deploy/sim`:

```bash
bash scripts/sim/up.sh      # build + nyalakan; app di http://localhost:8080
bash scripts/sim/smoke.sh   # tiap layanan + isolasi jaringan
bash scripts/sim/e2e.sh     # Playwright penuh (project chrome) terhadap stack
bash scripts/sim/down.sh    # hentikan
```

Yang berjalan: nginx (Vite dev + `/api` + `/socket.io` → relay WSS +
`/api/ohttp/relay{,a,b}`), API, relay WSS proses terpisah (`WSS_GATEWAY=relay`),
sidecar WebTransport (UDP 33333, cert self-signed di-pin), **tiga relay OHTTP**
(satu jalur umum + satu per share PIR), dua sidecar XOR-PIR, log KT v2 +
auditor, Postgres, Redis, dan coturn. Jaringan dipisah `edge`/`appnet`/`data`,
dan `smoke.sh` membuktikan `web` tidak bisa menjangkau Postgres/Redis. `up.sh`
melengkapi rahasia yang hilang dari `.sim/env` lama (tanpa mengganti nilai yang
sudah dipakai) dan menunggu setiap service sehat, bukan hanya `/health` API.
Detail, port, serta perbedaan yang disengaja (`NODE_ENV`, R2/Turnstile tidak
aktif, push hanya di build produksi): `deploy/sim/README.md`. PIR ikut diuji:
kedua share memakai relay OHTTP berbeda, override E2E memakai cron dirty 5 detik
agar pendaftar baru masuk snapshot sebelum pencarian, dan helper menunggu tick
itu alih-alih mematikan klien PIR.

E2E memakai `web/playwright.stack.config.ts` (tanpa `webServer`, base URL
`http://localhost:8080`), lalu tetap menjalankan gate
`verify-required-tests.mjs --project chrome`. Di CI ini job `e2e-stack`.

`e2e/privacyPassSync.spec.ts` juga berjalan nyata: override E2E menyalakan
`PP_SYNC_REQUIRED=1` (default produk masih menerima sync tanpa bukti, docs/43
§43.14), lalu spec membuktikan sync tanpa bukti 403 `PP_PROOF_REQUIRED`, token
hasil komitmen diterima, dan token yang sama ditolak pada sync kedua.

`e2e/ohttp.spec.ts` **berjalan** di stack ini (bukan skip seperti di suite dev):
gateway menyajikan slot P-256 + X-Wing, relay proses terpisah menandatangani tag
klien dengan `OHTTP_INTERNAL_TOKEN` yang sama di kedua proses, dan exporter
metrics API dipublikasikan di `127.0.0.1:19464` sehingga counter
`nyx_ohttp_client_tag_total{status="tagged"}` bisa dibaca. Karena
`NYX_STACK_BASE_URL` diset, OHTTP yang mati di stack membuat spec **gagal**, bukan
skip. Ketiga asersi intinya: pencarian lewat amplop OHTTP
(`message/ohttp-req`) di `POST /api/ohttp/relay` — atau `relay-a`/`relay-b` saat
klien PIR aktif di stack —, tidak ada `GET /api/users/search` langsung dari
halaman, dan klien memilih suite hybrid (Accept X-Wing + pin hybrid, tanpa pin
P-256). Request OHTTP dikirim dari Web Worker, jadi spec mendengarkan
`page.context().on('request')`, bukan `page.on('request')`.

### 11.2b Manifest tes wajib (docs/41 §6.5)

Exit code Playwright tidak membedakan "4 skip yang sah" dari "suite tidak menguji
apa pun": tes yang ter-skip tetap menghasilkan baris hijau (dengan reporter dot
bahkan tanpa nama). Karena itu tes wajib didaftarkan di
`web/e2e/required-tests.json` dan diperiksa dari **report JSON**, bukan output
teks.

```bash
cd web
pnpm exec playwright test --project=chromium   # menulis playwright-report/results.json
node e2e/verify-required-tests.mjs --project chromium
node e2e/verify-required-tests.mjs --self-test  # buktikan gate ini bisa gagal

# Suite inti PR (15 berkas/18 tes) — daftar satu sumber di e2e/core-specs.json
pnpm run test:e2e:core
node e2e/verify-required-tests.mjs --project chromium --core
```

Tiga pemeriksaan per project:

- `minTotal` — jumlah tes yang terkumpul tidak menyusut (spec hilang, `testIgnore`
  baru, atau config yang mempersempit suite).
- `mustPass` — tes wajib **ada** dan benar-benar dijalankan; skip pada tes ini
  selalu pelanggaran, sekalipun alasannya masuk akal.
- `allowedSkipReasons` — setiap skip wajib punya alasan tertulis **dan** alasannya
  cocok dengan daftar. Skip tanpa alasan atau dengan alasan baru = pelanggaran,
  jadi menambah skip harus lewat PR yang mengubah manifest: terlihat saat review,
  bukan hilang di log.

Job `e2e` memeriksa project `chromium` (spec WebTransport/coturn/R2 boleh skip
dengan alasan tertulis). Job `e2e-stack` memeriksa **suite lengkap** project
`chrome` dan mewajibkan transport + chat benar-benar jalan — di situlah skip
senyap pernah membuat suite tampak hijau (`docs/11` §11.5: probe `WebTransport`
di `about:blank`). Job `e2e-chrome` menjalankan subset yang butuh Chrome penuh
(`e2e/wt-specs.json`: transport, chat, call, regression, spqr, pqV2) dan
memeriksanya dengan gate yang sama dalam mode inti (`--core --core-specs
e2e/wt-specs.json`), jadi spec yang hilang dari run tetap gagal walau suite
lengkapnya bukan lagi milik job itu.

Kedua project mewajibkan alur inti akun untuk selalu dijalankan: auth (login,
registrasi, login gagal), profile, security (sesi aktif), settings (emergency
eject), recovery v2 (frasa pemulihan + tanda tangan ML-DSA), dan deviceLinking
(tautan QR). Spec-spec itu tidak butuh WebTransport/coturn/R2, jadi skip di
salah satunya berarti lingkungannya rusak — bukan alasan yang sah.

`--self-test` menjalankan 18 skenario sintetis (8 gate: lulus; skip beralasan;
tes wajib di-skip; skip tanpa alasan; alasan belum diizinkan; tes hilang; jumlah
menyusut — plus 4 karantina: entri sah; kedaluwarsa; tes tidak ada; tes masih
dijalankan; 6 snapshot: cocok, tes hilang, tes baru, `minTotal` tidak sinkron,
dan dua kasus mode inti) dan ikut jalan di CI. Tanpa itu, gate hijau tidak
membedakan gate yang bekerja dari gate yang tidak memeriksa apa pun.

Menambah spec baru tidak menuntut perubahan manifest (`minTotal` hanya menjaga
suite tidak menyusut); masukkan ke `mustPass` bila spec itu tidak boleh pernah
skip di project tersebut.

## 11.3 CI matrix

| Job | Browser | Transport |
|---|---|---|
| `e2e-shards` | Playwright chromium (headless shell), matrix 2 shard | **suite inti** per shard (`playwright.core.config.ts`, `--shard=n/2`), DB sendiri per shard (`NYX_E2E_DATABASE_URL`); report blob di-upload |
| `e2e-extras` | Playwright chromium + Firefox + WebKit | step yang butuh stack lain: SQLite OPFS (dua tab), app di bawah COOP/COEP, PQ v2, OHTTP, smoke Firefox/WebKit pada **build produksi** (`playwright.browsers.config.ts`, dijalankan sebelum step drill karena global setup-nya me-reset DB), dan **drill alert terhadap exporter nyata** (`scripts/drill-alerts.sh`, metrik dari API yang baru dinyalakan) |
| `e2e` | — (penggabung) | nama job ini context wajib: menggabungkan blob shard (`playwright merge-reports`), menjalankan `e2e/verify-required-tests.mjs --project chromium --core` pada report gabungan, dan meng-upload ringkasan flake (`scripts/e2e-flake-summary.mjs`) |
| `e2e-stack` | Google Chrome via apt | **pemilik suite lengkap `chrome`** (32 tes): Docker Compose menyalakan nginx + Vite dev, API, sidecar WebTransport, OHTTP, dua PIR, KT v2 + auditor, Postgres/Redis, coturn; `scripts/sim/e2e.sh` menjalankan `--project=chrome` lalu gate `--project chrome` |
| `unit` | — | `pnpm run test` lalu `test:coverage` di web (v8) dan server (Node native); lantai per-glob di §11.1d. Pada PR: `scripts/check-changed-lines.mjs` melaporkan baris baru yang belum teruji (non-blocking) |
| `e2e-chrome` | Google Chrome via apt (`channel: 'chrome'`) | subset WebTransport (`e2e/wt-specs.json`, 6 berkas): `cargo test` (protokol murni + fuzz 20k) → **sidecar built + running**, cert hash parsed from its banner → transport/chat/regression/spqr/pqV2 run fully; **coturn diinstal + dijalankan** (`TURN_URLS`/`TURN_STATIC_AUTH_SECRET` di env job) → `call.spec` run fully; gate subset `--core --core-specs e2e/wt-specs.json` |
| `alerts` | — | `promtool check config`/`check rules`/`test rules` atas 49 aturan (`SKIP_LIVE=1`) |
| `drills` (**terjadwal**, `.github/workflows/drills.yml`) | — | Senin 04:00 UTC + `workflow_dispatch`: ketiga drill dalam satu tempat — promtool (`SKIP_LIVE=1`), pemulihan KT v2 11 langkah, dan **restore klien** (`.nyxbak` di atas dump Postgres nyata: seed → `pg_dump` → klaster `initdb` sementara → `pg_restore` → store SQLite produksi via driver `node:sqlite`). Alasan dijadwalkan: kemampuan memulihkan bergantung pada skrip/kunci/konfigurasi yang berubah tanpa PR yang menyebutnya, dan `client-restore` tidak pernah jalan per-PR |
| `nightly` (**terjadwal**, `.github/workflows/nightly.yml`) | Firefox + WebKit (smoke build produksi), Chromium (a11y) | 02:00 UTC harian: fuzz web 1 jam (`fuzz:parsers:hour`), fuzz framing sidecar 1 jam (`NYX_FUZZ_SECONDS=3600`), k6 100 VU di stack ephemeral (Postgres+Redis service; **menulis pesan**), smoke `auth`+`settings` di Firefox/WebKit lewat `playwright.browsers.config.ts` (`vite build` + `vite preview`; menghindari bug COEP Worker ESM dev WebKit), `a11y.spec.ts`, dan contract test HTTP (`httpContract.test.ts`) |
| `dr-oracle` | — | oracle Go: `build`/`vet`/`test` + gate drift vektor (`go run . -check`) + `x3dhOracleVectors.test.ts` + `x3dhOracleInterop.test.ts` |

Fuzz panjang (≥1 jam) dan k6 **tidak** jalan per-PR; keduanya dijalankan
**nightly** (`.github/workflows/nightly.yml`, 02:00 UTC) dan masih bisa manual
sebelum rilis besar (`docs/30` §30.20 sisa WS-G). Drill berjalan terjadwal Senin
04:00 UTC (`.github/workflows/drills.yml`). Terakhir dijalankan manual
(2026-10-14): fuzz sidecar 160,9 juta iterasi/300 s (0 temuan) dan k6 beban penuh
(`scripts/load/run-relay-load.sh`, 500 VU — send p95 74,4 ms / fetch p95 68,8 ms,
0% error). Drill alert + vektor oracle **sudah** jalan per-PR (tabel di atas).

**Branch protection — 15 required check (2026-11-26; sebelumnya 14 sejak
2026-11-05).** `main` sekarang meminta status check berikut sebelum PR bisa
merge: 13 job `ci.yml` (Build, WASM reproducible, Unit Tests, PIR sidecar,
Transport sidecar, Lint, Alerts, DR oracle, KT v2 recovery drill, Dependency
Audit, E2E Chromium, E2E Chrome, E2E stack) plus kedua job CodeQL
(`Analyze (actions)`, `Analyze (javascript-typescript)`).
Namanya harus **persis** nama check-run (bukan id job di YAML) — ganti nama job
berarti proteksi berhenti mencocokkan, jadi periksa ulang dengan
`gh api repos/h4nzs/nyx-chat/commits/main/check-runs --jq '.check_runs[].name'`
setiap kali nama job diubah. Kebijakan yang **tidak** dinyalakan: wajib-PR,
review wajib, dan `enforce_admins` — bypass admin masih mungkin, jadi proteksi
ini menahan merge biasa, bukan penyalahgunaan akses admin (`docs/30` §9.1).

**Test internal crate `spqr` (gate `docs/30` §30.8 poin 1) — manual, bukan per-PR:**
butuh toolchain nightly + dev-dependency besar (proptest, criterion, libcrux).
Jalankan pada sumber ter-vendor (pin `06959b4708f9`, v1.6.0) — tidak perlu
checkout di luar repo:

```bash
cd vendor/signal/spqr
cargo +nightly test --release --lib   # 57 passed; exit 0 (~12 s saat target/ hangat)
```

`cargo test` di toolchain **stable** tidak bisa: test crate memakai `std::assert_matches`
yang masih unstable (`error[E0658]`).

## 11.4 What is NOT covered (known gaps)

- WebRTC calls have a browser-level relay test (`e2e/call.spec.ts`, coturn, chrome project) but **no full in-app call flow** (UI `call:*` signaling → `webrtc.ts` → relay): the spec drives `RTCPeerConnection` directly with the server-issued credentials. Two-browser call setup still has no E2E.
- DR/sender-key vectors are **partial** (`docs/30` WS-G(6)): primitif di bawah
  ratchet (X25519, Ed25519→X25519, X-Wing, BLAKE2b keyed, XChaCha20-Poly1305,
  urutan/panjang rahasia X3DH) dibandingkan dua arah dengan oracle **Go tanpa
  libsodium** (`tools/dr-oracle`, job CI `dr-oracle`), tapi **bukan** terhadap
  libsignal: sender-key chain, skipped key, dan `SessionRecord` tidak punya
  oracle eksternal — hanya diuji internal (`spqrRatchet.test.ts`, crate SPQR).
- No fuzz target for the KT proof verifier. WS-A **sudah ada** (verifier + penulis +
  jalur baca `server/kt-query`), jadi blokirnya bukan lagi "belum diimplementasikan"
  melainkan bentuk masukannya: `verify_search`/`verify_monitor` menerima protobuf
  dari jaringan dan hash input (byte bukti) tidak bisa dibuat bermakna dengan
  mutasi acak — yang dibutuhkan vektor bukti nyata yang dimutasi terarah
  (`vrf_proof`/`opening`/`tree_size` diubah). Sebagian sudah ada sebagai test
  penolakan di `keyTransparency.test.ts`; fuzzing proporsional masih TODO.
- Key Transparency: penulis log **diverifikasi** (11 test di
  `server/tests/keyTransparency.test.ts` + **8 test** di
  `server/tests/ktIdentityLog.test.ts` untuk jalur rotasi, plus satu penulisan
  nyata ke layanan log v2 (`KT_V2_SERVER_URL` → `nyx-kt-query-v2`; log v1
  pensiun, `docs/38`). Yang **belum** ada test perilaku
  end-to-end: handler route rotasi (`/keys/prekey-bundle`, `/users/me/keys`,
  `/login`) tidak dijalankan dengan Prisma/Redis — yang diuji adalah modul penulis
  + guard sumber bahwa ketiga jalur memanggilnya (`docs/32` §32.7 poin 2), dan
  sisi klien (penyimpanan identifier ter-seal + pelampirannya di body bundle)
  lewat `web/src/lib/__tests__/ktIdentifierStorage.test.ts`.
- No test for the biometric (WebAuthn) login path (needs a real authenticator).
- Payment webhooks are only unit-tested indirectly (HMAC compare helper).
- Crypto worker internals are exercised through E2E flows, not unit tests (worker is monolithic by design).
- **Status pekerjaan gap dilacak di `docs/41` §41.4–41.5**, bukan di sini:
group lifecycle E2E, PIR/KT live E2E, backup/restore E2E,
WebKit/Firefox, contract test HTTP, nightly fuzz/k6, karantina flake, a11y.
Bagian ini menjawab *mengapa* sebuah jalur belum diuji; `docs/41` menjawab
*sudah dikerjakan atau belum*. Jangan menduplikasi status di kedua tempat.

## 11.5 Writing new E2E specs

1. Import the shared helpers from `./helpers/registration` instead of copying the
   onboarding chain (`registerUser`, `registerUserViaBiometric`).
2. Add the `WebTransport` guard at test start if the flow needs realtime — dan
   SELALU pakai `navigateToAppOrigin: true`:

```ts
import { supportsWebTransport } from './helpers/registration';

test.skip(
  !(await supportsWebTransport(page, { navigateToAppOrigin: true })),
  'WebTransport tidak tersedia di environment ini'
);
```

   Di `about:blank` (halaman awal Playwright) `window.isSecureContext` bisa
   `false`, sehingga `WebTransport` terlihat tidak didukung padahal Chrome penuh
   mendukungnya → spec skip SENYAP, termasuk di CI `e2e-chrome` yang justru
   dibangun untuk menjalankannya. Probe tanpa navigasi hanya untuk pemanggil yang
   sudah berada di origin app.

3. For the "search peer → open chat → send → peer receives" flow, use
   `openDirectChatWith`, `sendChatMessage`, and `expectPeerReceivesMessage`
   instead of copying the locator blocks.

3. Keep selectors role/text-based (repo convention) and avoid `waitForTimeout` except where unavoidable.
