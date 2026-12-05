# 12 — API Reference (complete catalog)

Base URL: `https://api.nyx-app.my.id/api`. All request bodies are JSON (limit 1MB; uploads 1MB). Cookies: `at` (access, 15m) and `rt` (refresh, 30d), HttpOnly. CSRF: header `CSRF-Token` for non-GET when cookies are used. Most routes require `requireAuth` (cookie or `Authorization: Bearer`).

Conventions: `:id` = CUID, keys are base64url, ciphertexts are opaque strings. Responses are JSON; errors use `{ "error": "..." }`.

**Client version header (R2, 2026-10-15).** Every REST call from the web app sends `x-nyx-client-version: <build version>`. When the operator sets `MIN_CLIENT_VERSION`, a request from an older client is rejected **before CSRF and before any route** with:

```http
426 Upgrade Required
{ "error": "CLIENT_TOO_OLD", "message": "...", "clientVersion": "3.0.0", "minimumVersion": "3.1.0" }
```

The gate is **off when `MIN_CLIENT_VERSION` is unset**, and a request **without** the header passes (clients shipped before 3.0.0 do not send it) — see `docs/10` §10.14. With `CLIENT_VERSION_REQUIRE_MUTATIONS=1` that leniency applies to reads only: a **mutation** (`POST`/`PUT`/`PATCH`/`DELETE`) with no readable version header is rejected as well:

```http
426 Upgrade Required
{ "error": "CLIENT_VERSION_REQUIRED", "message": "...", "minimumVersion": "3.1.0" }
```

`GET /health` is never gated.

---

## auth — `/api/auth`

| Method | Path | Auth | Body / Notes |
|---|---|---|---|
| POST | `/register` | public (authLimiter + Turnstile) | `{usernameHash, password, encryptedProfile?, pqPublicKey, signingKeyV2, encryptedPrivateKeys?, deviceName?, turnstileToken?}` + headers `X-Nyx-Fingerprint`, `X-Nyx-Installation-Id` → `{user, accessToken, deviceId}`. `pqPublicKey` = X-Wing 1.216 B, `signingKeyV2` = ML-DSA-65 1.952 B |
| POST | `/login` | public (authLimiter) | `{usernameHash, password, pqPublicKey?, signingKeyV2?, encryptedPrivateKey?, deviceName?, deviceId?}` + fingerprint/installation headers → `{user, accessToken, deviceId, encryptedPrivateKey?}` |
| POST | `/refresh` | cookie `rt` | Rotates tokens → `{accessToken}`. Replay is classified (dead family → 401 tanpa alarm; retry penerus langsung dalam `REFRESH_REPLAY_GRACE_MS` → dilanjutkan; replay asli → family di-revoke + `force_logout` ber-scope `deviceId`) |
| POST | `/logout` | cookie | Revokes the refresh family, clears cookies |
| POST | `/logout-all` | requireAuth | Revokes all sessions of the user + Redis `active_device` |
| GET | `/recover/challenge` | public | Recovery challenge for an identifier |
| POST | `/recover` | public | Recovery with signature + new password |
| GET | `/webauthn/register/options` / POST `/webauthn/register/verify` | requireAuth | Passkey registration |
| GET | `/webauthn/login/options` / POST `/webauthn/login/verify` | public | Passkey login (returns `encryptedPrivateKey` when the device is recognized) |
| POST | `/link/claim` | public (authLimiter) | Perangkat baru memindai QR: `{token, pqPublicKey, signingKeyV2, encryptedPrivateKey, deviceName?, linkTag}` + header fingerprint/installation **perangkat baru** → `{pendingId}`. Token sekali pakai; `linkTag` = MAC rahasia fragmen QR atas kunci publik (perangkat lama memverifikasinya sebelum approve). Perangkat lama menerima `auth:linking_request` |
| GET | `/link/status/:pendingId` | public (authLimiter) | `{state: 'pending'\|'approved'\|'expired', history: 'none'\|'preparing'\|'ready'}` — perangkat baru melakukan polling; `history` hanya berarti saat `approved` |
| POST | `/link/approve` | requireAuth | `{pendingId, expectHistory?}` → `{ok, deviceId}`. Membuat Device row untuk kunci yang didaftarkan saat claim + entri log KT. Hanya akun pemilik pending. `expectHistory: true` menandai perangkat baru untuk **menunggu** arsip riwayat sebelum `complete` (`docs/40`) |
| POST | `/link/deny` | requireAuth | `{pendingId}` → `{ok}`; state dihapus |
| GET | `/link/history/limits` | requireAuth (perangkat lama) | `{maxBytes, verified}` — kuota efektif yang sama dengan penegakan presign; klien memeriksa ukuran arsip sebelum mengunggah |
| POST | `/link/history/presign` | requireAuth (perangkat lama, ≤30 mnt) | `{deviceId, size}` → `{uploadUrl, size, urlTtl}`. Kuota tier; akun belum terverifikasi dibatasi 25 MB. `404` bila `LINK_HISTORY_ENABLED=off` |
| POST | `/link/history/ready` | requireAuth (perangkat lama) | `{deviceId, size, digest, records, sealedKey, signature, signingKeyV2}` → `{ok}`. `size` wajib sama dengan presign; `sealedKey` = kunci arsip yang diseal ke X-Wing perangkat baru; `signature` = ML-DSA-65 atas manifest, `signingKeyV2` wajib sama dengan kunci device pengunggah |
| POST | `/link/history/abort` | requireAuth (perangkat lama) | `{deviceId}` → `{ok}`; bersihkan intent/presign/state + objek R2 |
| GET | `/link/history` | requireAuth | Perangkat baru: `{state:'none'}` atau `{state:'ready', size, digest}` |
| POST | `/link/history/download` | requireAuth | Perangkat baru: `{downloadUrl, sealedKey, size, digest, urlTtl}`; tidak membakar state (impor bisa dicoba ulang) |
| POST | `/link/history/consume` | requireAuth | `{digest}` → `{deleted, existed}`; menghapus objek R2 + state (sekali pakai). Idempoten |
| POST | `/link/complete` | public (authLimiter) | `{pendingId, password}` → `{deviceId, usernameHash}`. Password diverifikasi **sebelum** state dibakar (salah ketik tidak menghabiskan QR). **Tidak** menerbitkan token: klien melanjutkan `POST /login` (password + kunci lokal) supaya hanya ada satu jalur sesi |
| GET | `/pow/challenge` | requireAuth | PoW challenge for trust verification |
| POST | `/pow/verify` | requireAuth | Submit PoW solution → verified tier |
| GET | `/transport-ticket` | requireAuth | Short-lived ticket for WebTransport connect |
| POST | `/burner` | public | Create a burner guest session (`burnerLimiter`: 30/jam per IP) |
| POST | `/ohttp-token` | requireAuth + CSRF | Token bearer 120 dtk, `scope=ohttp`, hanya sah untuk target allowlist OHTTP; diletakkan **di dalam amplop** (cookie `HttpOnly` tidak bisa dibaca JS). `404` bila `OHTTP_ENABLED` kosong |

## users — `/api/users`

| Method | Path | Notes |
|---|---|---|
| GET | `/me` | Own profile (opaque encryptedProfile) |
| PUT | `/me` | Update `{encryptedProfile?, autoDestructDays?}` → returns updated user + emits `user:updated` |
| PUT | `/me/keys` | Update device public keys: `{pqPublicKey, signingKeyV2, encryptedPrivateKeys?, usernameHash?}` (invalidates key caches). `encryptedPrivateKeys?` = salinan bundle kunci privat terenkripsi password; `usernameHash?` = identifier mentah Argon2id untuk entri log KT saat kunci berubah (`docs/32` §32.7) |
| POST | `/me/complete-onboarding` | Set `hasCompletedOnboarding` |
| POST | `/me/logout` | Revoke own refresh token, clear cookies |
| DELETE | `/me` | Delete account (`{password}`) → hapus semua objek R2 lewat ledger `UploadedObject` + backup awan, lalu KICK. Daftar key tidak lagi diterima dari klien |
| GET | `/me/devices` | List own devices |
| DELETE | `/me/devices/:deviceId` | Remove a device |
| GET | `/me/blocked` | List blocked users |
| GET | `/search?q=<hash>` | Search by usernameHash (blind index). Hanya hash yang diterima: 43-char base64url (Argon2id) atau 64-hex (index OPRF/legacy) — nilai mentah ditolak `400 INVALID_IDENTIFIER_HASH` |
| POST | `/search/oprf` | Evaluasi OPRF: `{blinded}` (32 byte base64url) → `{suite, evaluated}`. Publik + CSRF; `503 PIR_OPRF_DISABLED` bila `PIR_OPRF_ENABLED` kosong. Index akhir dihitung klien (`docs/35` Fase 4a) |
| GET | `/:id` | Public profile + latest device public keys (for safety numbers) |
| POST | `/:id/block` / DELETE `/:id/block` | Block / unblock |

## conversations — `/api/conversations`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Create (1:1 or group). Group create **must** carry `adminSecretHash` (SHA-256 hex of the admin capability token) — missing → 400. Sandbox: 3/day for unverified → `SANDBOX_LIMIT` |
| GET | `/sync?ids=…` | Fetch conversations **by id** (Opaque Mailbox), disaring ke percakapan yang user punya bukti peserta — grup hanya lewat baris keanggotaan, 1:1 lewat baris keanggotaan/SessionKey/receipt. Id tanpa bukti tidak dikembalikan. Discovery token-first pindah ke `POST /api/groups/sync` (tanpa cookie/JWT, lihat bagian `groups`) |
| GET | `/:id` | Single conversation — wajib bukti peserta server; non-peserta (atau id tak dikenal) → **404** |
| PUT | `/:id/details` | Update `{encryptedMetadata}` — requires `X-Group-Token` (member blind auth) **and** `X-Admin-Token` (checked against `adminSecretHash` via `requireAdminCapability`; NULL hash = fail-closed) |
| POST | `/:id/participants` | Broadcast participant add intent (blind) |
| DELETE | `/:id/participants/:userId` | **Admin-only** (`X-Admin-Token`): removes member and atomically rotates group auth secret; returns `{ authSecret }` for encrypted metadata redistribution |
| DELETE | `/:id/leave` | Leave group (blind token) |
| POST | `/:id/pin` | Pin/unpin conversation |
| POST | `/:id/key-rotation` | Request sender-key rotation — requires `X-Admin-Token` (fail-closed when `adminSecretHash` is NULL) |
| DELETE | `/:id/group` | **Admin-only purge** (`X-Admin-Token`): deletes the conversation + messages + delivery tokens, emits `conversation:deleted`; 409 `MEMBERS_REMAIN` while non-owner delivery tokens still exist |
| DELETE | `/:id` | Delete/hide conversation |

## groups — `/api/groups` (token-first, tanpa cookie/JWT)

Router dipasang **sebelum** lapisan CSRF (`app.ts`): semua endpoint diautentikasi
possession token di body, atau capability admin (`X-Admin-Token`) di header. Tidak
ada handler yang menulis/membaca `userId` (`docs/37` §37.3).

| Method | Path | Notes |
|---|---|---|
| POST | `/sync` | Discovery anonim: `{tokens[], ids?, proofs?}` → `{conversations, memberships, unknown}`. `proofs` = token Privacy Pass (satu token = satu sync, terikat `conversationId`). `PP_SYNC_REQUIRED=1` → 403 `PP_PROOF_REQUIRED` tanpa bukti sah. Allowlist OHTTP: `POST` (body ≤ 64 KB) |
| POST | `/token/refresh` | `{token}` (member token) → `{expiresAt, epoch}`; 410 `TOKEN_STALE` bila era sudah lewat |
| POST | `/:id/mailbox` | `{token, items[{kind,tag?,payload}]}` — ≤32 item, payload base64url ≤8 KB, kind ∈ `KEY_REQUEST\|KEY_ENVELOPE\|META\|COVER` → 201 `{written, epoch}` |
| POST | `/:id/mailbox/pull` | `{token, cursor?, limit?}` → `{epoch, items, nextCursor, truncated}` (filter era + TTL 7 hari, ≤200 item) |
| GET | `/:id/epoch` | Admin capability → `{epoch, rotatedAt, createdAt, messageSeq}` — dasar keputusan rotasi PCS di klien (`docs/37` §37.3.6) |
| POST | `/:id/epoch` | Admin capability → rotasi group token `{token, epoch, expiresAt}`; token mentah hanya dikembalikan ke pemegang capability |
| DELETE | `/:id/membership` | Revoke oleh pemegang token: hapus barisnya sendiri (epoch **tidak** naik) |
| POST | `/pp/issue` | `{groupToken, memberToken, commitments[]}` → `{accepted, suite}`; klien mengirim `SHA-256(token)`, server menyimpan HMAC komitmen (tanpa token mentah) |
| POST | `/pp/redeem` | `{conversationId, tokens[]}` → `{accepted, spent, invalid}`; 403 bila tidak ada yang diterima |

## messages — `/api/messages`

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId?limit=250` | Pending store-and-forward messages (last 14 days). Auth (`requireAuth`) **plus server participant proof** (UHC row / SessionKey / receipt); non-peserta → **404**, bukan 403, agar tidak menjadi oracle keberadaan. Lihat `docs/03` §3.7.1 (D2) |
| POST | `/` | Send (blind relay): `{conversationId, content, sessionId?, tempId?, expiresIn?, isViewOnce?, targetRecipients? (≤500; ≤2 untuk GUEST)}`. Conversation tak dikenal → **404** (dulu 500) |
| DELETE | `/:id` | Blind delete — header `X-Delete-Token` must match `deleteSecret` (constant-time); `?r2Key=` cleans the R2 blob |

## keys — `/api/keys`

| Method | Path | Notes |
|---|---|---|
| POST | `/prekey-bundle` | Upload own v2 bundle: `{pqIdentityKey, signedPreKey:{pqKey}, signingKeyV2, signatureV2, encryptedPrivateKeys?, usernameHash?}` — `pqIdentityKey`/`pqKey` = X-Wing 1.216 B, `signatureV2` = ML-DSA-65 atas transkrip bundle; also keeps the server's device copy in sync and, with `usernameHash?` (identifier mentah), writes a key rotation to the KT log (`docs/30` §30.5 WS-A) |
| GET | `/prekey-bundle/:userId` | Fetch a user's bundle (Redis-cached 1h). Default consumes one OTPK atomik; `?otpk=read` returns identity + signed pre-key only (PIR/preview) |
| POST | `/prekey-bundles` | Batch fetch (≤50 users); consumes one OTPK per device |
| POST | `/public-keys` | Batch public keys (≤50 users) → `{pqPublicKey, signingKeyV2}` per device |
| POST | `/upload-otpk` | Refill one-time prekeys: `{keys:[{keyId, pqPublicKey}]}` (≤100; `pqPublicKey` = X-Wing) |
| GET | `/count-otpk` | Remaining OTPK count |
| DELETE | `/otpk` | Reset OTPKs |
| GET | `/initial-session/:conversationId/:sessionId` | Initial session key for a conversation → `{initiatorSigningKeyV2}` |
| GET | `/turn` | Cloudflare TURN credentials (WebRTC) |

## sessionKeys — `/api/session-keys`

| Method | Path | Notes |
|---|---|---|
| GET | `/:conversationId/devices/:deviceId` | Fetch relayed session keys |
| POST | `/:conversationId/ratchet` | Distribute ratchet key material (blind) |

## sessions — `/api/sessions`

| Method | Path | Notes |
|---|---|---|
| GET | `/` | List active sessions (UA-parsed) |
| DELETE | `/:jti` | Revoke a session — revokes the whole token family + Redis blacklist |

## stories — `/api/stories`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Create story. Body `{encryptedPayload (≤256 KB), mediaObjectKey?}`; `mediaObjectKey` harus dimiliki user (ledger R2). Kuota 20 story/24 jam per akun |
| GET | `/:id` | Fetch story |
| GET | `/user/:userId` | List a user's active stories |
| DELETE | `/:id` | Delete story + objek R2 medianya |

## uploads — `/api/uploads`

| Method | Path | Notes |
|---|---|---|
| POST | `/presigned` | R2 presigned upload URL (`uploadLimiter`). Body: `fileType: application/octet-stream`, `folder`, `fileSize` (byte) — **`fileName` tidak dipakai/diminta**. `fileSize` **wajib**: angka itu dipakai sebagai `ContentLength` yang ikut ditandatangani (`X-Amz-SignedHeaders`), jadi R2 menolak body yang lebih besar/kecil — batas 5 MB avatar/grup, 100/500 MB lampiran (FREE/SUBSCRIBER) |
| POST | `/burner-presigned` | Presigned upload untuk guest burner (tanpa akun); batas 50 MB, `fileSize` juga dikunci di tanda tangan |

## backup — `/api/backup`

Backup ber-frame terenkripsi (`.nyxbak`) — lihat `docs/31`. Server hanya melihat blob opaque; kunci objek diturunkan HMAC dari `(BACKUP_KEY_SECRET, userId)` tanpa userId di kunci, dan tidak ada tabel DB baru (satu objek per akun, unggah menimpa).

| Method | Path | Notes |
|---|---|---|
| POST | `/presign` | Presigned PUT URL (`uploadLimiter`); body `{ size, urlTtl? }`; kuota FREE 100 MB / SUBSCRIBER 500 MB; butuh akun terverifikasi |
| POST | `/download-url` | Presigned GET URL (`generalLimiter`); body `{ urlTtl? }` — dipakai tombol "Ambil dari awan" di modal restore (404 = belum ada backup) |
| DELETE | `/` | Hapus objek backup akun (`generalLimiter`) — dipanggil `executeLocalWipe` SEBELUM `/api/auth/logout-all`, karena endpoint ini butuh sesi hidup |

Objek backup juga dihapus saat akun dihapus (`DELETE /api/users/me`, langkah 1b): kuncinya tidak memuat userId, sehingga filter lampiran berbasis prefix `${userId}-` tidak pernah mencakupnya.

Batasan yang jujur: `size` yang dikirim klien dipakai sebagai `ContentLength` yang **ikut ditandatangani**, sehingga satu PUT tidak bisa melebihi ukuran yang disetujui (R2 menolak body dengan panjang berbeda) — sama seperti `/api/uploads/presigned`. Pemakaian kumulatif per akun tetap tidak dihitung server (unggahan berikutnya menimpa objek yang sama); kuota total tetap urusan kebijakan bucket/lifecycle R2. Rotasi `BACKUP_KEY_SECRET`/`JWT_SECRET` membuat backup awan lama tidak bisa ditemukan lagi.

## burner — `/api/burner`

Status room Burner Chat (`/drop`). Hanya berisi satu bit informasi per room — tidak ada isi pesan, kunci, atau daftar anggota.

| Method | Path | Notes |
|---|---|---|
| POST | `/rooms` | requireAuth (`generalLimiter`), body `{ deviceId, pqPk }` → `201 { roomId }`. Room id dibuat **server** (128-bit); perangkat harus milik akun pemanggil (403 bila bukan). Server menyimpan bundle host `{ userId, deviceId, pqPk }` **ter-seal** di `burner:host:<roomId>` (TTL 7 hari) — `userId` dari sesi, tidak pernah dari body. Satu-satunya cara sah membuat room |
| GET | `/:roomId/status` | requireAuth (`generalLimiter`) → `{ roomId, terminated, host }`. `host` = `{ userId, deviceId, pqPk }` (nilai yang sama dengan yang sudah ada di link, jadi tidak ada data baru terbuka) atau `null` bila baris host hilang/kedaluwarsa. `:roomId` wajib berbentuk `burner_[A-Za-z0-9]{1,64}` (400 bila tidak) supaya endpoint ini tidak bisa dipakai membaca key Redis lain |

Kenapa ada: destroy hanya disiarkan sebagai event realtime `burner:terminated` ke anggota room yang sedang terhubung. Guest yang offline, belum sempat `burner:join`, atau sudah berganti identitas setelah reload tidak akan pernah menerimanya — dulu halaman `/drop` bahkan tidak punya cara bertanya, sehingga room yang sudah mati tetap bisa dibuka (bahkan setelah refresh). Klien memanggil endpoint ini di `initializeFromHash` dan menolak render bila `terminated: true` (plus menulis penanda lokal `burned_<roomId>`), atau bila `host.userId`/`deviceId`/`pqPk` tidak cocok dengan link (gerbang ikatan host, `AUDIT PASS 16`; link wajib tepat 4 bagian).

Event realtime terkait (KEY_SYNC): `burner:join` (ACK `{ok, terminated}`), `burner:send` (ACK `{ok}` / `{ok:false, error:'ROOM_TERMINATED'|'ROOM_UNKNOWN'}`), `burner:reply` (ACK `{ok, notified}`), `burner:destroy` (ACK `{ok, notified}` / `{ok:false, error:'NOT_HOST'}`). Tujuan `burner:send` (userId + deviceId host) dibaca dari bundle host di server; `hostUserId`/`targetDeviceId` yang dikirim guest **diabaikan**, dan room tanpa bundle dijawab `ROOM_UNKNOWN` alih-alih diteruskan ke sembarang akun. `burner:destroy` hanya menerima pemanggil yang `userId`-nya sama dengan bundle — semua guest memegang roomId dari link, jadi roomId saja bukan bukti host. Destroy menyimpan `burner:terminated:<roomId>` TTL 24 jam sebelum menyiarkan `burner:terminated` ke anggota, menghapus set room, lalu menghapus baris host. Ketiga event kirim dibatasi 30/menit per pengirim, dan guest hanya boleh menyebut ≤2 `targetRecipients` (identitas guest bisa dibuat berulang — lihat `utils/guestPolicy.ts`).

## previews — `/api/previews`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Link preview metadata |
| POST | `/image` | Proxied image preview (URL di body; respons `private, no-store`) |

## push — `/api/push`

| Method | Path | Notes |
|---|---|---|
| POST | `/link` | Tukar token opaque dari notifikasi (`pushToken`) menjadi `{ conversationId }` milik user yang sama. Token acak per pengiriman per subscription, TTL 24 jam di Redis; 404 `PUSH_LINK_INVALID` bila kedaluwarsa/asing. |

## subscriptions — `/api/subscriptions`

| Method | Path | Notes |
|---|---|---|
| POST | `/create-crypto-transaction` | NOWPayments transaction (requireAuth) |
| POST | `/nowpayments-webhook` | NOWPayments IPN (HMAC, constant-time). Idempoten per `payment_id`; 503 `WEBHOOK_NOT_CONFIGURED` bila `NOWPAYMENTS_IPN_SECRET` kosong |

## admin — `/api/admin`

| Method | Path | Notes |
|---|---|---|
| GET | `/system-status` | VPS metrics (RAM/CPU/uptime) — `requireAuth` + `requireAdmin` |
| GET | `/banned-users` | List banned users |
| GET | `/reports?limit=` | Operator report console: membuka detail laporan ter-seal (pelapor/terlapor/judul/isi), max 100 |
| POST | `/ban` | Ban user (invalidates ban cache, KICKs) |
| POST | `/unban` | Unban (invalidates ban cache) |

## reports — `/api/reports`

| Method | Path | Notes |
|---|---|---|
| POST | `/` | Report a bug `{title, description}`. Detail disimpan ter-seal; Discord menerima reportId opaque saja |
| POST | `/user` | Report a user `{reportedUserId, reason?}`. Detail disimpan ter-seal; Discord menerima reportId opaque saja |

## system — `/api/system`

| Method | Path | Notes |
|---|---|---|
| GET | `/status` | System status + banner (public; reads Redis `nyx:system:status`) |

## wellKnown — `/.well-known`

| Method | Path | Notes |
|---|---|---|
| GET | `/api-catalog` | RFC 9727 linkset (API discovery) |
| GET | `/openid-configuration` | OIDC discovery doc |
| GET | `/oauth-authorization-server` | OAuth server metadata |
| GET | `/oauth-protected-resource` | Protected-resource metadata |
| GET | `/mcp/server-card.json` | MCP server card |
| GET | `/agent-skills/index.json` | AI-agent skill index |

## ohttp — `/api/ohttp` (docs/35 Fase 3, docs/10 §10.18)

Router hanya dipasang bila `OHTTP_ENABLED=1` (tanpa itu semuanya 404). Body adalah biner opaque (`message/ohttp-req`), maksimal 8 MB; tidak pernah di-parse JSON.

| Method | Path | Notes |
|---|---|---|
| GET | `/config` | `application/ohttp-keys`: seluruh slot rotasi (key id 1 aktif, id 2 bila `OHTTP_NEXT_*` diisi). Publik |
| POST | `/relay` | Amplop → gateway. **404 `OHTTP_RELAY_EXTERNAL`** bila relay dijalankan proses terpisah (`OHTTP_RELAY_EXTERNAL=1`, nginx → `:4100/relay`) |
| POST | `/gateway` | Buka amplop, tolak target di luar allowlist (`403 OHTTP_TARGET_NOT_ALLOWED` di dalam amplop), sanitasi header jaringan, teruskan ke loopback. Key id tak dikenal / amplop rusak → `400 OHTTP_INVALID_REQUEST` |

Rate limit 120/menit per IP. Allowlist default: `GET /api/users/search`, `GET /api/keys/prekey-bundle/:id`, `GET /api/pir/:server/manifest`, `POST /api/pir/:server/query`, `POST /api/groups/sync`, `POST /api/keys/kt/search` (batas body 64 KB).

## pir — `/api/pir` (docs/42, docs/10 §10.19)

Router hanya dipasang bila `PIR_ENABLED=1`. Server hanya mem-proxy byte ke dua sidecar XOR-PIR loopback (`PIR_SERVERS`, minimal 2 — kurang dari itu boot gagal) dan memverifikasi tanda tangan ML-DSA-65 manifest; tidak ada kripto PIR di Node.

| Method | Path | Notes |
|---|---|---|
| GET | `/:server/manifest` | requireAuth. Tanpa `?shard=` → ringkasan (`shardCount`, `epoch`); dengan `?shard=` → manifest shard + tanda tangan. `404 PIR_SERVER_UNKNOWN`/`PIR_SHARD_UNKNOWN`, `502 PIR_MANIFEST_INVALID`, `503 PIR_UNAVAILABLE` |
| POST | `/:server/query?shard=` | requireAuth + biner opaque (`application/octet-stream`, sepanjang `pirShareLen`). Dikirim **lewat OHTTP** dengan token ber-scope; CSRF dilewati hanya bila request tidak membawa cookie sesi |

Suite `xor-pir-v1` (record v2 ber-`ix`, 3 kandidat slot per indeks). Shard dibangun `pir:snapshot` dan di-hot-swap lewat `/admin/rebuild` tanpa restart.

## Misc

| Method | Path | Notes |
|---|---|---|
| GET | `/api/csrf-token` | Returns CSRF token (public) |
| GET | `/health` | `{"status":"ok bang"}` — no DB dependency |
