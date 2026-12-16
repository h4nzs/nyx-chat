# Changelog

All notable changes to this project will be documented in this file.

> **Archive note.** The Archive section at the end of this file covers versions
> released before the open-source cleanup. It is kept for history only. Paid
> tiers, subscriptions, crypto payment rails and the hosted AI agent named
> there were removed before launch. Messaging, groups and verification are free.

## 🔐 Device classic identity removed: one PQ identity (2026-12-04)

**One device now has one identity: X-Wing for KEM and ML-DSA-65
for signature.** `Device.publicKey`/`signingKey`/`cryptoVersion`,
`PreKeyBundle.identityKey`/`key`/`signature`, and
`OneTimePreKey.publicKey` is missing from Prisma schema, contract `@nyx/shared`,
workers, clients, and servers; bundle becomes
`{pqIdentityKey, signingKeyV2, signedPreKey:{pqKey}}` + OTPK `{keyId,pqKey}`.
Also cleared: classic key accessory in auth store, `sealForDevice` (now
Pure X-Wing, no classic parameters), root vault key (from private key
X-Wing), signature ratchet group (ML-DSA-65 only), safety number (canonical
1.216 B + 1.952 B), 4-section burner link without `burnerVersion`, and
`classicalPk` in the host burner bundle. Gate `check-pq-only` now has 0 files
with baseline and exceptions `{}`; tier `hybrid-v2-identity` removed.

## 🪶 Smaller pre-key bundle: `pqSignature` removed (2026-12-03)

**Never read signature fields v2 path removed from DB, contract
`@nyx/shared`, server, and client.** `PreKeyBundle.pqSignature` (top Ed25519
`pqKey`) is not verified anywhere since X3DH v2: bundle authentication
move to `signatureV2` (ML-DSA-65 over all key material) and
handshake authentication to transcript signature. The effect is that one bundle goes down
±4.4 KB base64url (±30%), and one `crypto_sign_detached` call missing from
`web/src/store/auth.ts`. The rest of the classic identity of the device (X25519/Ed25519) is not yet
deleted; plans, file maps, and work sequences are in `docs/43` §43.4.2.

## 🧭 PIR two servers: proof of WP8 and closure of WP9 (2026-11-10)

**PIR claims now have proof, not promises.** XOR-PIR vectors are shared
by Node (`server/tests/pirVectors.test.ts`) and Rust
(`cross_impl_vectors_match_fixture`) from one fixture, and `web/e2e/pir.spec.ts`
running two real sidecars via two OHTTP relays — hit, miss, and zero
request to `/api/users/search` — in job `pir-e2e` (`drills.yml`). `STATUS.md`
now records suite `xor-pir-v1` and route `/api/pir/:server/{manifest,query}`,
and `scripts/check-status.mjs` verifies both against the code. Documents that
still depicts single-server PIR marked superseded; the feature remains default off.

## 🔐 KT live, backup/restore, and a11y session proven on real track (2026-11-08)

**Three proof holes closed without loosening the gate.** `web/e2e/ktLive.spec.ts`
test the KT path used by the client — config ABI 2 + ML-DSA-65 key, tree head,
anchor `distinguished`, and public proof `POST /search` — **1.4 minute pass**
against `nyx-kt-query-v2`. `web/e2e/backupRestore.spec.ts` makes `.nyxbak`
via Settings (magic `NYXB`, real download) then restore the file with
recovery phrase read from onboarding — **pass 2.1 minutes** and log in
`mustPass`. `a11y.spec.ts` now also scans Session Settings; that violation
found (select/input label, swatch button name, Register button contrast and
`DefaultAvatar`) is fixed in the UI, not by turning off the rule. Contract test
HTTP becomes **8/8** with case 429. Nightly fix comes in: job contract
build `@nyx/shared/dist`, k6 ephemeral uses `GENERAL_RATE_LIMIT_MAX`
(production default remains 300) so that 100 VU one IP is not measured as a limiter,
and CSRF cookies follow the session cookie option so WebKit in the http stack doesn't
again refused double-submit.

## 🛡️ CI signals can be trusted: multi-story coverage, mandatory test gates, scheduled drills, protected play (2026-11-05)

**Nightly and a11y fill in gaps that didn't fit in PR.**
`.github/workflows/nightly.yml` runs web fuzz + sidecar framing 1 hour,
k6 100 VU on ephemeral stack, smoke Firefox/WebKit, a11y, and contract test HTTP
(7 tests: helmet, JSON 400, CSRF 403, body 413, csrf-token, CORS) — contract tests
it's opt-in because it requires Redis/Postgres, so the unit suite remains infra-free.
`web/e2e/quarantine.json` + `evaluateQuarantine` gives flake quarantine
expired (owner/reason/expiry; self-test 12/12). Ax scan found
contrast failed at Login/Register; **the color is fixed**, not the rules
turned off. Seam `R2_ENDPOINT` sets up the object storage success path for MinIO; path
presign → PUT → HEAD → GET → DELETE is now actually executed (opt-in
`NYX_R2_SMOKE=1`, pass 5/5 against `rclone serve s3`), and job `unit` at CI
run the terpin version of `rclone serve s3` to repeat the same path in
every PR (image/binary MinIO is no longer distributed free).

**Coverage finally has meaning.** Web uses `@vitest/coverage-v8` with
**per-glob floor** (SPQR 90/66, KT 58/46, group 45/41, privacy 52/56,
`keychainDb` 30/21, `messagePipeline` 2/3 lines/branches) and global number 0
so that global increases do not cover critical modules; the server uses a reporter
native Node via `server/scripts/test-coverage.mjs` (floor 72/78/74 of
baseline 77.34/84.65/79.44). `scripts/check-changed-lines.mjs` reports row
new untested on PR (web only — Node doesn't output lcov) and
deliberately still `continue-on-error` until the global number stabilizes at 10 runs.

**The E2E suite can no longer be green because the test is not running.**
`web/e2e/required-tests.json` + `web/e2e/verify-required-tests.mjs` reading
report JSON Playwright: `minTotal` (non-shrinking suite), `mustPass` (test that
must actually work on the project) and `allowedSkipReasons` (skip is only valid
if the reason is listed). `--self-test` 12 scenarios (8 gates + 4 quarantines) prove gates can fail.
The manifest covers auth, profile, security, settings, recovery, deviceLinking,
transport, chat, groups — 9 required tests in chromium, 12 in chrome, `minTotal` 22.

**E2E flakes are resolved at the root, not by retry.** Log out now
proving the session was revoked before re-logging in, and cleaning up local state
move to stable page so navigation is hard `window.location.replace`
no longer cancels `goto()` (`Execution context was destroyed`).

**Dependabot PR stops dead on lockfile.** `dependabot-lockfile.yml`
regenerate the root `pnpm-lock.yaml` (`--lockfile-only`) and push it to the branch
PR via GitHub App, because pushing `GITHUB_TOKEN` doesn't trigger re-CI; Fixed CI
using `--frozen-lockfile`.

**Three recovery drills scheduled** (`drills.yml`, Monday 04:00 UTC): alert
promtool, KT v2 11 step recovery, and client restore (`.nyxbak` above dump
Postgres is real, its only automatic path).

**CI hygiene + `main` protected.** 12 jobs `ci.yml` have `timeout-minutes`
(5–45) and `concurrency` which cancels the overtaken PR run (push to `main`
never cancelled). Branch protection is active with **14 required contexts**
— 12 jobs `ci.yml` + both jobs CodeQL — `enforce_admins: false`, without
mandatory PR/review, force-push and deletion of blocked branches.

**Audit pass 12:** N12-01/N12-02 closed and F-13 verified.

## 🧪 Green CI: deterministic privacyPass, pinned PIR WASM, link-history without R2 (2026-11-03)

**`Unit Tests` — privacyPass test fails occasionally (1 in 1136 on CI).** Mock
The issuer signs the blinded representative with ANOTHER key pair. RFC 9474
sign representative as is (`rsasp1(sk, m)`), and representative
blinding results are guaranteed < *issuer* modulus — not necessarily < other key modulus.
If greater, the library throws `signature representative out of range` from
IN mock; the error passes through `api()` (not the client verification path) so
red test with library message. Mock now corrupts one honest signature byte:
neither can be verified by the client, without relying on luck
modulus.

**`WASM reproducible` — `pir-client.wasm` is not reproducible.**
`packages/pir-wasm` is the only package without `rust-toolchain.toml`, so
`build.sh` uses the caller's ACTIVE toolchain. `stable` and `1.95.0`
both report `rustc 1.95.0` but carry different wasm32 std builds
(hash `b7379440…` vs `f3a3bd7d…`). Pin added (parity with `spqr-wasm` and
`keytrans-wasm-v2`), artifact + manifest rebuilt from pinned recipe, and
`--verify` green from the canonical root.

**`E2E` — deviceLinking failed because R2 is not configured.** Presign without
R2 credentials returns 500 from SDK ("No value provided for HTTP input label:
Bucket"), which reads like a client bug. `POST /history/presign` now answered
**503 `LINK_HISTORY_UNAVAILABLE`**, `GET /history/limits` includes
`available`, client stops **before** exporting archive, and spec flags file
assertions as skipped (with written reasons) during QR link flow remains fully
tested.

## 🛡️ Sidecar WebTransport: single-active-device atomik (2026-11-03)

**Old race (noted pass 4, never closed).** `main.rs` looking for session
user with `sessions.iter()`, delete it, then insert a new session as
three separate steps. Two AUTHs that complete at the same time may not be the same
look at the opponent's session (not yet inserted) so that both pass — policy
one-active-device perforates precisely on the fastest path.

**Fix.** Session registry moved to `src/sessions.rs` (`SessionTable`) with
lock per shard user: find+remove+insert becomes one critical block, so AUTH user
the same one is always serial and the last session is the only one alive.
The downstream fan-out uses `matching_prefix()` which copies the connection first,
so no DashMap lock is held when sending frames. Concurrent test
16 AUTH × 50 spins require exactly one remaining session and exactly 15 disconnections.

## 🛠️ Audit pass 12: validator trust proxy fail-closed, fix 426 committed (2026-11-03)

**N12-01 — `OHTTP_TRUSTED_PROXIES` received CIDR without prefix as `/0`.**
`Number('')` is `0`, so an entry like `10.0.0.0/` or `fd00::/` is expressed
valid and acts as a "trust all hop": `CF-Connecting-IP` client submission
used for any address, exactly the hole that is closed N10-02/N10-03. Validator
now rejects empty prefixes and double slashes (`10.0.0.0/8/8` used to be executed
as `/8`), and `proxyMatches` fail-closed for entries that cannot be
parsed. `/0` only applies when written explicitly (`0.0.0.0/0`). Two new assertions
locks the rejection reason and socket address used.

**N12-02 — fix `clientVersion` in working tree only.** `getCsrfToken`
now reports body `426` to `clientVersionGate` before throwing, so that
the client is too old to see the update screen despite its own CSRF token request
the rejected; the test differentiates CSRF pathways from mutations. Both files are committed
so that CI on commits (not just maintainer machines) is green.

## 🛠️ Audit pass 11: default-secure braid archive, IPv6 CIDR, message relay, oracle timeout (2026-11-02)

**N11-01/N11-02 — misdirected red and default web suite `advanced`.**
Two braid era archive tests write state without markers, so `expected [] to have a length of 1`. The root goes deeper: the default `advanced: false` create
new summoners who forgot to tag silently dumped the old era (bug class N5-01).
Now the state is considered advanced **unless** the caller writes
`advanced: false` explicit; only the initial state of the era without traffic is allowed
wear it, and there is no author of such production. Back archive fixture
green without relaxing the assertion, plus the case of the no-traffic era.

**N11-03 — `docs/33` claims red test results.** Figures corrected: era
no traffic results in zero slots (instead of one); the advanced era shifts to
`[new, old]`. Paragraphs refer to files and test cases, not loose summaries.

**N11-04 — relay start warning conflicting with selfhost.** Relay prints
suggestion to set `OHTTP_TRUSTED_PROXIES` every boot, even though selfhost profile is mandatory
empty it. Now selfhost gets one line of information that value
true empty; CIDR suggestions only for non-loopback gateway targets (Docker).

**N11-05 — IPv6 CIDR is silently ignored.** `proxyMatches` supports only
IPv4, so `OHTTP_TRUSTED_PROXIES=fd00::/8` makes the nginx hop untrusted and
all clients share one tag without errors. IPv6 CIDR is now supported (compare
128-bit), and unparsable entries are reported per entry at start
relays. `.env.example`, unit env example, and `docs/10` §10.18 updated;
`verify-boot.sh` §9 keeps rejecting any CIDR for selfhost.

**N11-06 — oracle interop timeout when Go cache is cold.** Two tests
`x3dhOracleInterop` uses a limit of 180 seconds (previously the default was 60 seconds) so that `go run .`
that compiling oracle doesn't make the suite appear red on a clean machine.



**N10-02 — two other OHTTP limiters still in one bucket.** `ohttpLimiter` gateway
and the limiter relay both use `req.ip` (loopback for gateway, address
nginx for relay), so 140 different clients still get 429 on request #121.
Both now use the client identity: gateway `clientRateLimitTag(req)`, relay
`HMAC(OHTTP_INTERNAL_TOKEN, client address)` — not even a key in the relay memory
raw address. The 120/minute limit and per-client controls remain in effect.

**N10-03 — `CF-Connecting-IP` unconditionally trusted.** The relay now takes the
**socket** address first and only reads that header when the immediate hop is in
`OHTTP_TRUSTED_PROXIES` (CSV of IPv4 addresses/CIDRs; default loopback). nginx
overwrites the header with `$remote_addr` (the result of `real_ip`) in the relay
block and `/api`, so clients that reach the origin directly cannot pick their own
tags/buckets.
The nginx-in-container deployment must fill in `OHTTP_TRUSTED_PROXIES`.

**N10-04 — braid era archive only recognizes byte-identical states.** Session start state
The new X3DH is always different, so two eras without messages still take up two slots.
The state line now stores an `advanced` marker that is set only by a real ratchet
step; rotation archives **only** eras that ever advanced. An old line without the
marker is treated as advanced.

**N10-01 — KT monitor throws before knowing there is work.** Regression from pin
fail-closed N9-02: `monitorKeyTransparency` resolves config before checking
state leaf, so ticks when the account has not been hydrated always have an error. Now
planning (`planKtMonitor`) is executed first and without a ready state
result is `{checked:0}` without reading config; fail-closed on the verification path
unchanged.

**N10-05 — red server suite.** Test wiring `ipKey` again confirmed the name
correct keyGenerator (`clientRateLimitTag`), without relaxing other assertions.

## 🚦 Three audit closings from pass 9: anonymous OHTTP bucket, fail-closed KT pin, braid archive (2026-11-02)

**N9-01 — anonymous KT proof shares one bucket.** Path `POST /api/keys/kt/search`
accidentally without a token (N7-01), so the limiter falls to `req.ip` = `127.0.0.1` for
all OHTTP users: two reasonable clients is enough to spend 240/minute, and
the effect (backoff + `unavailable`) stops verification for everyone.
Now the relay — the only party that sees the client's address — sends
`HMAC(OHTTP_INTERNAL_TOKEN, address)` in internal header; the gateway discards the claim
header it from inside the envelope and set the relay value; The API uses that tag after
peppered again. Tags without a valid internal token are not trusted, so they can't
made up. The status is exposed as `nyx_ohttp_client_tag_total{status}`
(`tagged`/`untagged`/`untrusted`/`no-token`), so that operation without
`OHTTP_INTERNAL_TOKEN` is visible in Prometheus — not just as `unavailable`
+ backoff in the client. Alert `NyxOhttpClientTagMissing` lights up if more than
half of the gateway requests were tagged for 10 minutes, with cases of firing and
two no-light cases in drill `ops/prometheus/tests.yml`. `OHTTP_INTERNAL_TOKEN` now also means on
`OHTTP_TOKEN_MODE=on` (must be the same in API and relay).

**N9-02 — KT pin "none" vs "unknown account".** `resolveKtConfigPin`
differentiate `pin`/`empty`/`unknown-account`/`unreadable`; the last two
**fail-closed** (`unavailable`), not accepted as TOFU. Window
logout/hydration no longer turns off TOFU for a single verification session.

**N9-03 — braid era archive churn.** Session rotation that does not produce v2 messages
no longer shifts archives three slots; the era that is still needed is not wasted
by repeated handshake, so the "last three eras" are really three eras.

Documentation: `docs/10` §10.18, `docs/33` §33.8, `docs/34` §34.7.

## 🕵️ Proof of Key Transparency taken without account (2026-11-02, audit N7-01)

Pass 7 moves the contact hash from the URL to the body, but the server still accepts
pair "account X requested Y hash" because the route is still reading the session cookie. During
If that happens, the reconstruction of the social graph by the server cannot be interrupted
any transport changes.

Now `POST /api/keys/kt/search` **no longer requires authentication**, and
client fetches proof with `credentials: 'omit'` (no cookie, no header
Authorization, no CSRF) — also no token in the OHTTP envelope
(`withToken: false`). KT log evidence is public data; what is protected is
the account's interest in a particular hash, and the server no longer accepts the account
that's totally it. Route monitor/config/head/distinguished remains authenticated
because it's not a contact search, and the old GET search (hash in URL) remains for
old client.

Abuse is limited by a special limiter `ktProofLimiter` (240/minute per IP, store
`rl:ktproof:` separate from bucket group sync/PIR) plus limiter relay. That's the limit
persists and is documented in `docs/34` §34.7: without OHTTP the server still viewing
the requester's IP, and anonymous requests via OHTTP share one loopback bucket.

## 🔁 SPQR braid era archive: cross-session v2 messages can still be opened (2026-11-02, audit N5-01)

The v1 line saves messages from old session times via three archive slots; line v2
has no equivalent. `spqrState` only stores one line per conversation
and that line is removed when a new X3DH session is born, resulting in pending v2 messages
(peer offline, transport disconnected) then going through session rotation becomes unreadable
permanently.

Now rotate the **archive** state braid sessions first
(`rotateSpqrStateForNewSession`): active row is shifted to `#era_0..2` (FIFO three
slot, sealed `ENC1:`), just removed. Readers try the current era first, then
every archival era; Archives are never promoted and are not kept in order
Braids in today's era are not reversed. Two new session points (sender and
recipient) uses rotate, not delete. Locked `spqrState.test.ts` and
`spqrEraArchive.test.ts` with real WASM module (two X3DH era, key must
matches, active row does not change). Details: `docs/33` §33.8.

## 🔑 State KT recovers after his KDF throw; OHTTP has buckets per account; TOFU pins persist across sessions (2026-11-02, audit pass 8)

Pass 8 verifies pass 7's fix by **executing** the library call, not just
reading the type — and discovered that the security fix had actually broken
Key Transparency in clients:

- **N8-01 (High) — `deriveKtSearchIndexKey` always throws.** It calls
`crypto_kdf_derive_from_key` with API C form (writing to output buffer), even
though the JS binding returns `Uint8Array` and its first argument is too long →
`TypeError: subkey_len must be an unsigned integer`. As a result `saveKtState`
rejected before `put`: no anchor monitoring, no rotation detection, and each contact
verification became `unavailable`. The test stayed green because the broken function was
mocked. Now using the correct JS form; the new test calls libsodium **original**.
- **N8-02 (Medium) — all OHTTP traffic shares one 300/15 minute bucket.**
  The gateway continues via loopback so that `req.ip` = `127.0.0.1` for all
  user; one client verifying many contacts could block a user
  Other OHTTP (including group sync). General limiters now use OHTTP token subjects
  those who have signed → one account one bucket, while non-OHTTP traffic
  fixed per IP and fixed HMAC pepper tags (no raw userId/IP in Redis).
- **N8-03 (Low) — logout clears KT configuration pins.** TOFU protection is down
  so per-session: the server can swap `signatureKey` between logout→login without
  detected. Pins are now PKed per account and **not** deleted when logged out, so
  cross-account isolation is maintained without loss of continuity.
- **N8-04 (Low) — OHTTP fallback resends all non-2xx.** `404 KT_NOT_FOUND` (valid answer) is treated as a failure, so it is hashed
  Unregistered contacts still reach the server via cookies. Fallback now
  only for transport/5xx disruptions; 4xx fail-closed + structure log
  `kt.ohttp-degraded`.

N7-01 fixed **PARTIAL**: contact hash is no longer in the URL/log, but the server still is
view account→hash in body.

## 🔐 Logging out the device now disconnects its socket; Burner guest id expanded (2026-11-01, audit pass 6)

Pass 6 reads full `server/src/routes/auth.ts` — the only auth file that
the previous five passes were just grep — and didn't find the Critical/High gap:
refresh rotation + replay classification, ML-DSA recovery with single use nonce,
QR linking, UV-required WebAuthn, and PoW identity are all properly gated. Two
Low defects were fixed:

- **`POST /api/auth/logout` does not disconnect the socket.** It disconnects the refresh family,
but it doesn't send `force_logout`/`KICK` like `logout-all` and
`DELETE /api/sessions/:jti`, while the relay does not check the JTI blacklist per
frame — the "logged out" device continues to receive messages through its own socket
separated. Now kick is sent **device-scoped**; planner
(`utils/logoutKick.ts`) returns `null` if `deviceId` is unknown,
so the lost id never changes to "logout all devices".
- **Burner guest ID is 32 bit only** (`randomUUID().substring(0, 8)`). The ID is `sub`
The JWT is also the relay routing key, and the guest does not have a User/Device line
(no uniqueness check) — at ~10,000 guests collision chance is ~1.2%, and
two guests with the same ID share a relay channel. Now UUID is full; the contents of the message remain
E2EE, so what is covered is metadata/address leaks.

Logged as Info, not fixed: `isVerified` raised by PoW without
looking at tier attestation, so it's **not** device proof — comments on
`/pow/verify` now states that. The regression is keyed by
`tests/logoutKick.test.ts` and `tests/guestIdEntropy.test.ts`.

## 🔭 Ratchet path v2 audited: docs corrected, silent skip closed (2026-11-01, audit pass 5)

Pass 5 reads the SPQR braid path that the previous three passes passed. The crypto doesn't
found defect: v2 transcript remains the same X3DH, version declaration is read only
from the payload that passes AEAD (`ackV`), the v2 header is never read as v1,
parser header fail-closed, and kill switch just stops send/ad without
never stopped reading. What is corrected are things that are misleading
reviewers and CI:

- `spqrRatchet.ts` still says the module "has not used a message path
  production" even though worker uses it in every v2 message — docs corrected
  along with three gates that surround it.
- Crypto suite v2 used to use `describe.skip` when it was `packages/spqr-wasm/dist/spqr.wasm`
  none, so CI can be **green without running a single handshake test
  v2**. Now the absence of artifacts becomes a **failed** test (same pattern
  with `transport.spec` before pass 1).
- Comments fixed 32 KB limit in sidecar no longer promise rejection
  which is missing: the parser only reads the first frame, the remaining bytes are ignored.

One decision that is noted, not patched: the **v2 line has no era archive
session** like v1 (`previous_session_states`). Pending v2 messages pass through
session rotation therefore failed to open; v1 message at the same position remains
saved archive. This behavior is now explicit in `docs/33` §33.8 — memory
braid per-`sessionId` will be a separate protocol change (needs two tests
era + E2E), not a patch.

## 🧱 Participant proof anchor validated, sidecar stops reading indefinitely (2026-11-01, audit pass 4)

Pass 3 closes membership printing via the ratchet endpoint, then introduces
new anchor: line `SessionKey.issuedByServer` that the server only writes when
conversation is made. Pass 4 finds the anchor writer's path —
`POST /api/conversations` — accept any `deviceId`: no owner check,
no stamp, no base64 validation. As a result anyone can register
someone else's real device to conversations he or she creates without notification, and
the victim becomes a "proven participant" (appears in presence, can be sent `typing`,
can be written as ratchet line). `authorizeInitialSessionKeys` now enforces
guard ratchet rules on that line: cap 500, base64 ≤8 KB, and owner every
the device must be a participant in the conversation.

`buildInitialSessionForConversation` also seals for manufacturing devices
(`includeSelf`), so the 1:1 creator has his own proof of participant — beforehand
only the receiver has, and the manufacturer's ratchet will be rejected 403 by the gate
made by himself. In the sidecar, the uni line stops reading at the limit
`header + 32 KB + 1` and parse with the same limits (used to read the entire
uncapped stream and forwards a large payload to `nyx:upstream:*`).

## 🔒 Session key writing, OTPK accounting, and peer identity gateway (2026-11-01, audit pass 3)

Pass 3 finds that `POST /api/session-keys/:conversationId/ratchet` only
checks for conversation **exists**, then writes line `SessionKey` to `deviceId`
whatever. Because pass 2 uses `SessionKey` as proof of membership, anyone
Those who have an account can print "I am a participant" then use the gate to
delete someone else's 1:1 view-once, send `typing` to an arbitrary id, and
subscribe presence to the victim. The endpoint is now **fail-closed**
(`utils/sessionKeyRelayGuard.ts`): the payload is validated and limited to 500 keys,
The summoner must be proven by evidence that he did not write himself
(token membership or tagged receipt — not `SessionKey`), and each
`deviceId` must be a real device that is **already registered** in that conversation, and
other people's devices are allowed only if the participant's owner is proven. As
second layer, view-once messages that have a list of recipients can only be opened by
people on that list.

The gate does not turn off the feature: `SessionKey.issuedByServer` marks the row
that the server writes when the conversation is created, and that's what the participant is proof of
first contact who doesn't have a roster. `startConversation` re-sent
`initialSession` (initial session key sealed to peer device, best-effort), and
`ensureAndRatchetSession` comes back to life using the same seal — holding the key
local only after the server receives, as well as forwards `status` 403 order
"have no proof of participant" is not confused with a local bug. Two path latent bugs
creation also fixed: column `initiatorCiphertext` which does not exist in the schema,
and the obligation of the X3DH ciphertext to regular session key distribution.

On the client: the OTPK regenerate path now completely removes local prekeys after
derivation (was `return` before `deleteOneTimePreKey`), derivation `keyId` OTPK
uses explicit little-endian (no longer depends on host endianness), and
session establishment **stops** when peer identity keys change or conflict
with KT logs — previously only `console.warn` then messages remained encrypted to
keys that have not been received by the user. Verdict `unavailable` (dead log) still doesn't work
blocking, as per audit F-09.

## ⏱️ Group view-once deleted once all recipients open (2026-11-01)

`Message` does not keep a list of recipients, so "all already opened" does not
can be calculated and view-once rows in the group last until `expiresAt` (14 days)
even though all members have opened it. Additive table
`MessageViewOnceRecipient` (column `recipientTag` = `conversationScopedTag`, HMAC
ber-pepper per conversation — not userId) is now populated on send, only from id
which passes proof of server participants and without a sender. `message:view_once_opened`
deletes the message line at the **last** preamble, so the ciphertext no longer exists
idle after consumption; 1:1 unchanged. The list of recipients is not
new knowledge for the server (he already uses it for relay) and can't
reversed into an account without pepper, so the dump threat model (`docs/28`) only
increases retention of metadata, not identity. Receiver that never opens
does not add a waiting mechanism; the final limit remains `expiresAt`.

## 🔐 New device key authenticated before history archive is sealed (2026-10-30)

The history archive is sealed to the X-Wing public key of new devices received
old devices **via server** (`auth:linking_request`), while QR only
carries the token belonging to the old device. Malicious/compromised servers because of it
could exchange that key for his own, receiving the archive key `K` sealed to
fake key, then read the entire history — without any tags on the device
old (import on a new device will indeed fail, but the data will already be leaked).

Paired devices now display a **6 digit verification code** which
derived from `pqPublicKey` new device (`web/src/lib/deviceLinkSas.ts`):
the new device calculates it from the key it just created, the old device from
server sent key. Users are required to match the two; agree button
on old devices **locked** until code is confirmed, and
`sendHistoryArchive` recalculates the code for the key that will be used to seal
`K` — different code means stop before `presign`/`ready` (no upload,
no `abort` needs to be sent). The server that exchanged the key generates
two different codes; the chance of a coincidental code matching is 1/10^6 per try.

QR cannot carry the new device's key hash (QR displayed on old device,
a new device key is generated after the token is scanned), so a comparison is selected
code — SSP pattern/safety number. The residuals are documented in `docs/40`
§40.10.1: SAS binds the archive recipient key, not the password path `/login`.

## 🩹 Chat history no longer disappears the day after reading (2026-10-30)

At 1:1, `expiresAt` on the wire is **always** occupied: the server uses it for retention
store-and-forward 14 days, then narrows it down to `now + 24 jam` once ordered
read. The Shadow Vault reader treats those deadlines as expiry UI, so
`getMessagesByConversation` filter — and its background cleaner `bulkDelete` —
each regular message more than a day after being read: regular messages (without
disappearing message) disappears from the UI **and** from IndexedDB, permanently.

The second path that deletes the bubble: `messageSweeper` deletes the server copy
expired (including those whose deadline was only narrowed to +24 hours after
READ) then broadcasts `message:deleted_batch`; the client handler blanks the row
local for **every** id in that batch, so the bubble is gone from the UI though
a local copy stays intact.

Now the only source of truth of "this message deleted itself" is
marker `autoDelete` (follows AEAD, only written when sender selects timer):
`isExpiredMessageRow` filters/removes only when `autoDelete` is true and
the deadline has passed, `upsertMessages` no longer saves the deadline wire for
normal messages, and `message:deleted_batch` only marks the IDs that are indeed messages
timers. The old line that already stores the server deadline
ignored by the filter (no migration required). Archive of results device history
the link uses the same predicate, so it's a normal message that has been read >24 hours
keep moving.

Audit other paths (groups, stories, attachments): no fourth path. Media gallery
and chat list preview reading via the same vault reader (so join in
best); `fileRetention` R2 is only sent for timer and view-once messages
(regular attachments never have delete-at); story uses `expiresAt`
itself 24 hours as a feature and never deletes local content. Rules
details are now listed as tables in `docs/15` §15.5.1, and two new tests
lock group behavior + attachments.

Data that has been deleted in older builds cannot be recovered on that device;
the server has indeed discarded the copy after READ.

## 📊 Link history archive: metrics, alarms, group participant cache, and measured numbers (2026-10-30)

History archive operations are now scalable: `nyx_link_history_ops_total{op,result}`
(`presign|ready|abort|download|consume` × `ok|denied|missing|error`, label no
identity). `denied` = 4xx policy rejection, `missing` = TTL expired / already
consumed, `error` = infrastructure failure. Alarms `NyxLinkHistoryConsumeFailing`
lights up if `consume` fails (archive has been imported but the object is left on R2 —
the client only prints `console.warn`), complete with the case of the drill turning on
**and** not turning on.

The archive also carries `groupCachedParticipants` (group member id, not secret):
without that the imported group appears without a member list until the server sends
its cache again.

Benchmark 10k messages (fixture identical to `backupBench`, harness
`linkHistoryBench`): archive **3.46 MB / 17 frames**, export 932 ms, import 240 ms,
peak heap 106 MB. IndexedDB reseal + write not included (author
injected), so that number is the lower limit.

Pagination `seq` after import is locked `olderPageCursor` + paginate test
real archive: next page continues without duplicates and without skips.

E2E Suite now **forces** `VITE_API_URL=/api`: when `web/.env` contains an API URL
absolute (e.g. production), the entire suite previously wrote to it — registration
test account and real messages — while spec thinks it's testing the local stack.

## 🔗 History archive for linked devices — contacts, conversations, and messages (2026-10-29)

The device link (`/link`) creates a **new identity**, so copies the Dexie row
as is produces empty history: `content`, `senderName`, `fileMeta`
sealed vault key = derivative of the **old** identity private key. Now
legacy devices export history as **decrypted domain objects**, sealing
32 byte random archive key to the new X-Wing device public key (`pq_box_seal_v2`,
envelope `NYS2`), then upload it to R2; the server only stores pointers
(`size`, `digest`, `sealedKey`) and never see the content or key.

Fixed container `NYXB` v1 (no format/version/AAD changes), but every
chunk carries marker `k:"history"` **inside plaintext AEAD** — so this archive
rejected by "Restore from .nyxbak" and vice versa. Lock the object
`link-history/<HMAC(deviceId)>.nyxhist`; state in Redis (`link_history:<deviceId>`)
has a TTL of 30 minutes and is deleted after import (`consume`), with lifecycle rules
as a net.

Export using existing reader (`getAllContacts`,
`shadowVault.getAllConversations`, and `decodeMessageRecord` extracted from
`parseRecordsToMessages`); import using existing authors
(`saveContactRecord`, `saveConversation`, `upsertMessages` in batches of 250)
so that the data is resealed with a new identity. Those who didn't participate (on purpose):
expired message, view-once, `waiting_for_key`, read tick, and whole state
crypto (ratchet/sender-key/prekey) tied to an old identity. `seq`
maintained so that "load old messages" on new devices still has a cursor.

Complementing findings of §40.2: after import, `pushContactBundle()` writes a contact blob
new identity to the server and `loadConversations()` merges the resulting conversation
import to sidebar. Failed `consume` (network disconnect right after import)
does not fail import — orphaned objects are removed TTL/lifecycle.

Before uploading, the old device reads its effective quota from
`GET /link/history/limits` (same number as presign enforcement; 25 MB
for unverified accounts) and cancel the export if the archive exceeds
quota — with both numbers in the order, not 400 of the presign after tens of MB
sent. `abort` is still called so the new device doesn't wait 60 seconds.

Failed imports (network, tab closed, browser quota) do not dump the archive:
boolean marker `nyx_link_history_pending` in `kvStore` (no timestamp: time
precision per event is activity metadata) creates the next app start
try **once** again (`autoRetryLinkedHistory`, only after the vault is open and
guarded single-flight so that the 10 MB file is not downloaded twice), and Settings →
Active Sessions displays a "Retrieve history from previous devices" button
as long as the archive still exists. Bookmarks are cleared on success as well as on server time
answered `{state:'none'}` (TTL timed out) — does not hang forever.

Test: `web/src/lib/__tests__/linkHistoryMessages.test.ts` (message projection) +
batch/progress cases on `linkHistory.test.ts`, 13 server cases on
`server/tests/linkHistory.test.ts`, and `web/e2e/deviceLinking.spec.ts`
seed three messages on the old device then read them back with the vault key
new identity after link (real run, pass). Complete design:
`docs/40`.

## 🔗 Server contact blob rewritten after link — new devices no longer fail to restore contacts (2026-10-29)

`users.encryptedContactBundle` sealed vault key = BLAKE2b-256(identity
private key) (`shadowVaultDb.getVaultKey`), not `masterSeed`. Device link
creates a **new identity**, so the blob uploaded by the old identity cannot
opened again by the device results link: every `loadConversations` prints
"Corrupt/unknown bundle", restore contacts stops as silent failure,
and the dead ciphertext remains stored on the server forever.

Two part repair. **(1)** `pushContactBundle({ force })` may write
contact list is **empty** — the link's device doesn't have any contacts yet, and
the empty list is the correct content for the new identity; regular push remains
skips an empty list so that seeding doesn't PUT empty blobs over and over again.
`replaceContactBundleWithLocal()` (name indicating why) is called
`LinkDevicePage.finishLink` after `login()` and **before** navigation to
`/chat`, so `loadConversations` on the next page has read that blob
can be opened. **(2)** `restoreContactsFromBundle` intentionally **did not** overwrite the blob
when decryption fails: `decryptVaultText` returns `null` good for "key
other identity" or "vault locked / worker failed", and write a list
Unread local files can wipe out good server copies. He
only warn with just cause; the replacement remains deterministic
(next contact link or upsert).

What's not back is the **content** of old contacts — that's the history archive's job
(`docs/40`), which lands in the entry above.

Test: 4 new cases in `web/src/lib/__tests__/contactStore.test.ts` (empty push
without `force` does not send; `replace` wrote a valid empty bundle;
`replace` voids if the vault cannot seal; blob other identity → restore
fail-open without PUT) and `web/e2e/deviceLinking.spec.ts` seeds the blob
the old identity before the link then ensures `version` changes (123 → hash
client) and the old bytes are gone — real run, pass.

## 🔗 Vault transfer via QR removed — link device becomes only new device path (2026-10-29)

Two features in Settings look equivalent even though they are different: **Transfer to New Device
(QR)** moves the entire vault (20 tables) to the new device, while **Link a
Device** simply creates a new device identity with no history. Transfer deleted
because three things cannot be defended: (1) `MigrationReceivePage` obliges
the new device is **already logged in** — so it's not a path for devices that aren't already
can enter; (2) zero e2e/unit tests for the flow, and after import that page
deletes `deviceId` without ever recreating the Device row, so L1 relays
refuse the device; (3) `migration:prepare` turns on `is_migrating`
has a 15 minute TTL that disables single-device checks for the entire account — window two
expensive device if the sending app crashes before `migration:cancel`.

Deleted: `MigrationSendPage`/`MigrationReceivePage`, route
`/settings/migrate-send` + `/migrate-receive`, the Settings button, handler
`migration:prepare|cancel|join|start|chunk|ack` plus the WSS gateway allowlist,
kind room `migration`, and gate `is_migrating` at `issueTokens` +
`isActiveDeviceAllowed`/L1. Leftover old Redis (`migration:room:*`,
`is_migrating:*`, `migration_owner:*`) self-expire; no migration
data.

Replacement: **(a)** modal recovery in `/login` now offers **Link a Device**
(`/link`), and that page receives a URL/token patch when not scanned from
QR — previously this entry could only be achieved by scanning; **(b)** history
keep moving via `.nyxbak` (file or R2 copy) with recovery phrase,
which already includes 20/20 tables. Test server locking `migration:*` behavior
customized (`redisIdentity`, `roomMembership`, `gatewayParity`); web suite does not
never had a test for this flow.

## 📱 `/bench/pq` also measures real paths: pipeline worker + IndexedDB (2026-10-29)

The device harness only measures ML-DSA-65/X-Wing primitives on the main thread, so
the p95 number doesn't answer the actual question when used on a cellphone:
how much does one message and one write IndexedDB cost. Page `/bench/pq` now
also running `web/src/lib/devicePipelineBench.ts`: seal/open
XChaCha20-Poly1305 via the same crypto worker as the app (4 requests
in-flight; payload 256 B and 8152 B = plaintext after traffic-cover padding
8 KB), then put/get/delete `messageKeys` and update the ratchet state 2 KB in
separate database `nyx-device-bench` which is deleted after measurement (`deleted`
honestly reported, `null` if the browser does not have `indexedDB.databases()`).
No account data is read; modules are imported dynamically so that the build
disabled does not create a crypto worker. What remains NOT measured is written in
page: ratchet step/`kdfChain`, header serialization, and network RTT.

## 🔐 Export/import JSON vault (`.nyxvault`) removed (2026-10-29)

Settings has two backup paths that look equivalent: "Vault Export/Import"
(JSON `.nyxvault`) and "Encrypted Backup (.nyxbak)". The first one turned out
dangerous: `exportDatabaseToJson` writes **readable JSON** containing the entire key
store, including `sessionKeys.key` and `groupKeys.key` which are stored raw without
envelope `ENC1:` — clicking the button is equivalent to moving the session key to
disk. Envelope `{encrypted, salt, data}` which is read `importDatabaseFromJson`
never generated any code (grep `encrypted: true` = 0 results), so
The password prompt during import only applies to old files. That route is also more
narrow (16 tables, without `conversations`/`contacts`/`profileCache`/
`groupCachedParticipants`), lose `Date` to string, does not execute
`normalizeOrderIndex()` (messages can be saved but never displayed), and
deletes `identityKeys` — not just `deviceId`.

Therefore export **and** import `.nyxvault` are removed: two functions in
`web/src/lib/keychainDb.ts`, button in Settings, "Import Vault File" option in
recovery modal `/login`, help text `ChatInfoModal`, as well as help copy
on the marketing site (4 languages). A replacement already exists and includes 20/20 tables:
`.nyxbak` (key of recovery phrase) — and recovery capital in `/login` now
open the restore path `.nyxbak`, so that the new device without the old device
still have a file entrance. Received consequence: file `.nyxvault`
what is in circulation cannot be recovered; the format is never a backup
which is safe.

## 🧯 KT log recovery drill v2 replaces drill v1 (2026-10-29)

Since drill v1 was removed (2026-10-28), there is not a single automated test
proves KT snapshot archive can be **recovered** — verified snapshot
when created it only proves the past, not restoration. Now
`scripts/kt-v2-restore-drill.sh` performs 11 steps with production code
real: writing via `publishKeyTransparencyEntry`, waiting for snapshot
verified, delete DB, restore **only** from archive, verify proof
via `transparency.VerifySearch` (independent Go implementation; same proof —
proof format v2, AAD, root — which the client's Rust→WASM verifier checks, with
client anchors stored in the file. Direct cross-check against WASM yet
executed, so byte-per-byte agreement of both implementations has not been proven),
then prove the log grows without breaking the pre-disaster anchor. Four negative controls (false root, value
false, wrong log key, archive tampered with by one) keeps "pass" meaningful
something; deliberately tampered scripts are shown to be red. Running on CI (job
`kt-recovery-v2`) without external services, and `--bundle <file.tar.gz.age>` mode
provided to the operator (never executed).

New tool: `server/kt-query/cmd/nyx-kt-v2-check` (replacement for `nyx-kt-check` v1:
`config`/`head`/`verify-search`/`tree-size`/`audit`) and
`server/scripts/kt-v2-drill-entries.ts`. Drill found two things that weren't
visible from the code: records created before the auditor signs head **no
contains** head auditor (recovery is obliged to run the auditor before evidence can be
verified), and `-check` exit 0 is not proof of integrity because LevelDB can
recover from a partial copy. Rollback policy details + options:
`docs/39` §39.5d.

## 🔔 The skipped KT text is finally visible (2026-10-29)

`nyx_kt_writes_total{result="invalid"}` has been around since the retirement of log v1, however
has no alerts or panels: devices without `signingKeyV2` lose entries
log without a single mark on the dashboard. Two new rules separate the two things
different — persistent flow (≥3 events/6 hours and >5% of all writing) =
migration debt, versus burst ≥5 in 15 minutes = client bug/input defect — so
one login from an old device doesn't wake anyone up. Plus panels
share `invalid` in the dashboard `nyx-overview`, and `scripts/kt-invalid-report.sh`
which breaks down why just from the aggregate (Prometheus + device count in
Postgres `READ ONLY` + `<reason>` from journal, no identifier). Baselines and
decision options: `docs/10` §10.23.

## 🗑️ KT v1 completely retired: writer, binary, and drill v1 removed (2026-10-28)

Clients have long accepted only ABI 2, but servers **still have v1 write paths**
(`KT_SERVER_URL`, classical tree) and still building three Go v1 binaries. Effect
its deployment during the transition is simply achieved by clearing the env — path
still there means one day it turns on again without a proper alarm.

Now `server/src/utils/keyTransparency.ts` has only one writer: log
ML-DSA-65 v2 (`KT_V2_SERVER_URL`). `KT_SERVER_URL` which is still in `.env` is not
interpreted — it triggers a boot warning so it doesn't become a zombie configuration.
The metric is not given a new suffix: `nyx_kt_writes_total`+
`nyx_kt_last_success_timestamp_seconds` now belongs to log v2 and `nyx_kt_v2_*`
removed, so alerts, Grafana dashboard, and case `promtool test rules` use
old name without blind window and without double `sum()`.

Deleted along with the path: `server/kt-query/{main,query,write,audit,snapshot,store, metrics,config}.go` + its tests, `cmd/nyx-kt-auditor`, `cmd/nyx-kt-check`,
`cmd/nyx-kt-query` (v1), unit `ops/systemd/nyx-kt-query.service` /
`nyx-kt-auditor.service`, `scripts/kt-restore-drill.sh`, `server/scripts/kt-{drill- entries,fixtures,query-fixtures}.ts`, job CI `kt-recovery`, as well as client verifier v1
(`web/src/lib/keyTransparency.ts` + `packages/keytrans-wasm`, now only
`keytrans-wasm-v2`) and the protobuf v1 fixture in `web/src/lib/__tests__/fixtures/kt/`.

What is **missing and not yet replaced** (noted, not hidden): recovery drill
automatic KT. The old script depends on the v1 writer and `nyx-kt-check`; step
recovery is now manual and documented in docs/10 §10.13. `deploy.yml`
shutdown + delete v1 unit which is still `enabled` on VPS, but delete
`/var/lib/nyx/kt` and key v1 are operator actions (cannot be cancelled).

## 🧾 Error 4xx no longer displays as engine code (2026-10-28)

The server replies 4xx with **machine code** (`RATE_LIMITED`, `TOKEN_STALE`,
`ADMIN_AUTH_REQUIRED: Invalid or missing X-Admin-Token`, `SANDBOX_LIMIT_REACHED`,
`MEMBERS_REMAIN: …`). `handleApiError` returns `e.message` as is and
dozens of components use `error.message` directly, so user toasts can be content
that code — or untranslatable hardcoded English text — without
instructions on what to do.

Now all paths pass `web/src/lib/apiErrorText.ts`: known code → sentence
actionable (key `api_*` in all four languages), human sentences from
server is used if available, the rest is fallback per status (401/403/404/409/413/429),
and the raw code is never rendered. The caller has a context sentence
(`formatApiErrorOr`) maintains it when the server does not provide details, whereas
Device errors (crypto/rotation/storage) remain as they are so they can be diagnosed.

Unverified account limit (`SANDBOX_LIMIT*`) is not a failure at a glance:
`sandboxLimitNotice.ts` displays it as `SystemBanner` with action to
verification page (persisted past poll `systemStore`), and
`startConversation` no longer repackages `ApiError` into regular `Error`
so that `status`/`details` reaches the caller.

## 🚨 Realtime shutdown after login: host-only session cookies + `NODE_ENV` VPS (2026-10-25)

After registration, the `/chat` dashboard is stuck on the `ESTABLISHING_UPLINK` banner.
From user network log: `WebTransport connection rejected` 2× → fallback
`wss://api.nyx.example/socket.io` was answered **101**, then nothing more
(no `users/me/devices`, no `conversations`). Verified with
probe socket.io-client: gateway rejected with `connect_error: unauthorized` and
**doesn't** do `reconnect_attempt` — middleware failures are not
retried, so the symptom hangs instead of retrying.

There are two reasons:

- `at`/`rt` published `app.nyx.example` (REST relative `/api`) **without**
  `Domain`, so the browser doesn't send it to `api.nyx.example` — the host
  used `resolveApiOrigin()`. The CSRF cookie has `domain`, the session cookie does not.
- `deploy.yml` runs `pm2 start …` without `NODE_ENV`, so
  `env.nodeEnv = 'development'` on VPS: cookies lost `Secure`/`SameSite=None`
  and branch `domain: isProd ? …` is never active (evident from `Set-Cookie`
  CSRF production without `Domain`).

Fix: new env **`COOKIE_DOMAIN`** used one source by set **and** clear
session cookie (`authCookieOptions()`), plus CSRF cookie; WSS line now transmits
`handshake.auth.token` so it no longer relies on cross-subdomain cookies;
`connect_error` socket.io is logged and the connection status is made honest; client passes through
WebTransport attempts when there is no absolute URL (hardcoded fallback
`api…/transport` is always rejected). Operator steps + warning `NODE_ENV`:
`docs/10` §10.20.

## 🔎 Private search turned on: OHTTP + PIR + OPRF (selfhost, 2026-10-25)

On selfhost `~/nyx-selfhost` all three gateways are now **active** (default repo remains
off): OHTTP gateway with new P-256 keypair, OHTTP relay as process separate (`:4100`),
ChalametPIR sidecar (`:9470`), and `PIR_OPRF_ENABLED=1` so that register/login fills in
`User.oprfIndex`. The client was rebuilt with `VITE_OHTTP_ENABLED=1`,
`VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`.

**Wiring fix found when powering on:** `POST /api/pir/query` passed
OHTTP is always `403 Invalid CSRF token` because the envelope does not carry cookies. Layers
Global CSRF now passes that path **only if the request does not carry a session cookie
at all** — cookie-based requests still require CSRF (token in an envelope
already scoped and `requireAuth` rejects it outside the OHTTP allowlist).

**Other changes:** `web/.env` uses `VITE_API_URL=` (relative) — absolute value
`http://localhost:4000` blocked CSP `connect-src 'self'` nginx and broke cookies
between `127.0.0.1` and `localhost`; `vite.config.ts` proxies
`/api/ohttp/relay` → `:4100/relay` (dev + preview) above `/api`; new units
`ops/systemd/user/nyx-pir-sidecar.service`; docs/10 §10.19, docs/12 (endpoint
`/api/ohttp/*`, `/api/pir/*`, `/api/auth/ohttp-token`, `/api/users/search/oprf`),
docs/13 (CSRF/404/503/stale-snapshot symptoms), docs/37 (PIR port 9470). Verified
end-to-end: login → OPRF → OHTTP token → envelope → relay → gateway → search, and
params → WASM query → OHTTP → PIR record (not just unit tests).

## 🛰️ Split process OHTTP Relay + PIR numbers updated (2026-10-25)

**OHTTP relays no longer have to be in the same process as the API.** `server/src/ohttp/relay.ts`
(+`relayApp.ts`) runs `POST /relay` without DB/Redis/Prisma: it just
forwards the envelope bytes to the loopback gateway and **discards the entire client header**
(cookie, authorization, x-forwarded-for, user-agent). Boot rejects a gateway
non-loopback (unless host is called explicitly in `OHTTP_GATEWAY_TRUSTED_HOSTS`,
for Docker), reject `OHTTP_TOKEN_MODE=off` (sessionless relay), and reject
bind non-loopback without `OHTTP_RELAY_ALLOW_PUBLIC_BIND=1`. `OHTTP_RELAY_EXTERNAL=1`
make API stop installing `/relay`; nginx passes `location= /api/ohttp/relay` to `ohttp-relay:4100`. Unit: `ops/systemd/nyx-ohttp-relay.service`,
compose service `ohttp-relay`. Test `tests/ohttpRelay.test.ts` (7) + relay process
real run (healthz, 502 upstream dead, 400 body empty). Honest limit: still
one host on default — what's missing is correlation in application logs/state.

PIR numbers remeasured on this machine: N=1000 (query 138 ms/5.5 KB, startup 20.6 s)
and N=10,000 (startup **886 s**, query 1.92 s/50 KB, RSS 128 MB) — consistent
with record 2026-10-24, and confirms superlinear startup as the reason for PIR
needs sharding before widespread use. Not production figures, not audited.

## ⏱️ Group release jitter + nginx ops/repo incoming units (2026-10-25)

**Group message receive time is no longer the same as send time.** With
`GROUP_RELEASE_JITTER_MS` (default off, clip 2000 ms), group message relay pending
random 0..N ms **after ACK** — sender does not wait, 8 KB content/padding does not
changed, and 1:1 is untouched. The delays actually used are recorded in
histogram `nyx_group_release_delay_ms` (no labels), so it's a live feature
seen in scrape and dead features do not produce false series. Valid in
both send paths (WT + REST). This is **not batching**: the volume remains visible.

The nginx config and systemd units are now sourced from the repo: `ops/nginx/nyx.conf`
(+`README.md`, including `location = /api/ohttp/relay`; master `nginx.conf` remains
local), `ops/systemd/*`, `ops/systemd/user/*`, and `scripts/sync-selfhost.sh`
(profile `selfhost`/`docker`, default dry-run, `--apply`, `--check` exit 1 second
different). `deploy.yml` installs the relay unit when it is `enabled` and records the drift
selfhost as a warning without failing the deploy.

## 🔑 At-rest `ENC2` + key ring seal + job re-seal (2026-10-25)

**At-rest keys can now be rotated without downtime, and the format is versionable.**
The sealed value is written as `ENC2:<keyId>:<b64url(nonce||ct)>` with a key
from the key ring (`NYX_AT_REST_KEYRING` or custody file `NYX_AT_REST_KEYRING_FILE`);
the old format (no prefix) still reads as a child id key `0`
`NYX_AT_REST_PEPPER`, so deploying this build alone doesn't change a single byte
too. Without a key ring, all writing remains legacy. Key id
nothing in the ring produces `null` (visible read failure), not plaintext;
the broken key ring throws, does not quietly fall into the legacy.

Because one plaintext produces a different ciphertext per key, all lookups
equality move to `sealedLookupCandidates` (active key + legacy): routing
membership, `Story.authorTag`, partner `BlockedUser`, and
`PushSubscription.endpointSealed` (subscribe now check-then-update, not upsert
which will duplicate the old row). `scripts/reseal-at-rest.ts` move
old rows to batch and idempotent active keys (default dry-run, `--apply`,
exit 2 if there are unreadable values); runbook in `docs/10` §10.17. Custody provider
`env`/`file` + no-secret state is at `/api/admin/system-status` (`atRest`).
Blind index HMAC **is not** rotated — HMAC is one way, plaintext is not
server saved (noted in `docs/28` §R4). Verification: 21 at-rest/custody tests
new, 638 green server tests.

## 🔬 Spike BRaccoon closed without implementation (2026-10-25)

**Credential PQ is not turned on, and the reason is now measurable.** Spike
BRaccoon (ePrint 2026/1084) finished with one decision: signature Raccoon
level 1 is 11.5 KB, while `CREDENTIAL_MAX_BYTES` is 8 KiB — before
one byte of proof was entered. Total communication issuance is estimated by the author to be ≈862 KB
(requires ≥14 bodies OHTTP 64 KB), and there is no public implementation, test vector,
or audit. Verifier remains fail-closed with empty suite allowlist; wire
The credential format does not change, so the PQ suite can later be logged in without migration
if the signature fits. Gate to reopen (reference implementation,
≤8 KiB, ≤64 KB, proving WASM p95 ≤2 s, audit, dual-verify + kill switch) is in
`docs/37` §37.9.5.

## 🔄 Scheduled group epoch rotation (rough PCS) + manual rotation that increments the epoch (2026-10-24)

**Era rotation is no longer just manual and no longer just replacing the sender chain
key.** `maybeRotateGroupEpoch` (`web/src/lib/groupEpochRotation.ts`, loop every 15 minutes
in `App.tsx`) read `GET /api/groups/:id/epoch` (admin capability), decide
via pure policy `groupEpochPolicy.ts` — **24 hours** since last rotation
or **500 messages** since local baseline — then `POST /api/groups/:id/epoch`
(epoch += 1, new group token) and rewrite v3 metadata with that token
(`rotateGroupKey(..., 'periodic_rotation', true, token)`), so the key era
just distributed via mailbox. The new token is saved as `pendingToken`
**before** metadata is written: if PUT metadata fails, retry use
the same token instead of rotating twice and leaving members with
token basi.

The **Rotate keys** button in Group Info now uses the same path, so it rotates
manual also raises the epoch and turns off the old group token (previously only
changing key sender chain). Header `GET /:id/epoch` returns
`{epoch, rotatedAt, createdAt, messageSeq}`; `GroupTokenConversationRow`
expanded for that column. Verification: 15 new tests (`groupEpochPolicy` 8,
`groupEpochRotation` 7 — including PUT failure + token recovery scenarios) and
628 test servers remain green.

## 📬 Group mailbox + Privacy Pass client + OHTTP POST for anonymous sync (2026-10-24)

**Group key distribution no longer forms a graph.** Envelope sender-key now
written to the conversation mailbox (`web/src/lib/groupMailbox.ts`) with the address tag
`HMAC(memberTokenPenerima, "nyx-mailbox-v1")` — server only sees “group G
received item”, not the requester→fulfiller edge. Envelopes are processed via line
Existing decryption (`storeReceivedSessionKey`), with device hint in order
One multi-device user does not try to open the envelope of another device. Poll loop
(10 seconds, one tick at a time) is on during the session at `App.tsx`. Old line
`group:fulfilled_key` is only used if group metadata/token is not yet available
(e.g. first distribution during createGroup) so that the key is not lost.

**Client-side Privacy Pass** (`web/src/lib/privacyPass.ts`): Blind RSA issuance
(RFC 9474) uses the same `@cloudflare/blindrsa-ts` as the server, token
reverified locally before being saved (unverified token =
not stored), stored sealed in `kvStore` with a TTL of 24 hours, and
spent exactly one per sync. Issuance when stock is empty running in the background —
sync does not wait for blind RSA.

**Anonymous sync via OHTTP POST** (`web/src/lib/groupSync.ts`): allowlist gateway
incremented `POST /api/groups/sync` (body ≤ 64 KB rejected 413 in envelope) and
OHTTP tokens follow method+path pairs, not just GET. Client wears
envelope if `VITE_OHTTP_ENABLED=1`, then falls to the direct path if it fails.

Server: `POST /api/groups/sync` receives `proofs` (one token = one sync,
bound `conversationId`); `PP_SYNC_REQUIRED=1` created a sync without valid proof
answered `403 PP_PROOF_REQUIRED` (default: proof spent when sent, no
mandatory). `PP_ISSUER_PRIVATE_JWK` is documented in `.env.example` along with flags
that. Verification: server **628 tests / 0 fails** (+5 `syncProofs`), web **965 tests /
0 files** on `lib`/`store`/`utils` (15 mailboxes, Privacy Pass 8 with native RSA,
group sync 4), plus smoke live `post→pull→403→400` against the selfhost API.

## 🧪 E2E residual Phase 8: recovery, device-linking, group credentials, OHTTP + RSA blind fix (2026-10-23)

> **Correction (2026-10-23):** PQ-only cutover removes entire credential feature
> (`groupCredential.spec.ts`, `/api/credentials/*`, suite RSA, client
> `groupCredentials`). Spec credentials and results of "3 passed" below are
> historical before deletion; Remaining E2E: recovery, deviceLinking,
> OHTTP. Don't assume group credentials are available in this build.

Four browser flows that were previously only maintained by unit tests now have specs
Playwright: account recovery (`recovery.spec.ts`) retrieves phrases from vault,
restore via `/restore`, and require request `POST /api/auth/recover`
carries `signatureV2`/`signingKeyV2` (ML-DSA-65) received by server 200;
device link (`deviceLinking.spec.ts`) runs legacy device QR →
claim → approve → login new device in two contexts; group credentials
(`groupCredential.spec.ts`) proves real, persistent issuance of `ENC1:` in
IndexedDB, and presentation `X-Group-Credentials` when syncing after reload;
OHTTP (`ohttp.spec.ts`) proves the search exited late
`POST /api/ohttp/relay` contains envelope `message/ohttp-req`, gateway key is pinned,
and **nothing** `GET /api/users/search` directly from the page.

OHTTP cannot use a regular dev server (the gateway is only installed when
`OHTTP_ENABLED=1`), so `playwright.ohttp.config.ts` turns on the stack itself
on API 4100 + Vite 5273 with P-256 key created when config is loaded (not
there is a committed private key) and `NYX_E2E_API_PROXY_TARGET` for the proxy.
Run `pnpm --filter nyx-web run test:e2e:ohttp`; in that spec's master suite
skip with the written reason because the production default turns off OHTTP.

For legacy denylist gateway, `server/scripts/audit-v1-residuals.ts`
(`pnpm --filter nyx-server run audit:v1`) computes the v1 artifact aggregate
observable on the server — Devices without `signingKeyV2`, PreKeyBundles without
`signatureV2`, classic OneTimePreKeys, NULL-suite GroupCredentials, and v1
X3DH/group message envelopes — so that "waiting for v1 to run out" can be measured. The script is read-only,
`--json` for machines, `--check` exits 1 while any residue is left.

For measurements on a real cellphone there is a harness `/bench/pq`
(`web/src/pages/PqDeviceBenchPage.tsx`, build `build:pq-bench`): running
`runPqBenchmark`, showing p95 vs budget, output size, and battery context
(level/charging; rough proxy, not mWh). Disabled page on default build.
The four E2E specs above were run on selfhost 2026-10-23: recovery +
deviceLinking + groupCredential **3 passed (6,7 m)**, OHTTP **1 passed (2,7 m)**.

Low device benchmarks now have repeatable proxies:
`bench:pq:throttle` running ML-DSA-65 + X-Wing on Chromium with CPU
CDP throttling 1x/4x/6x. At 6x (p95): keygen 79.1 ms, sign 186.5 ms, verify
71.3ms; X-Wing keypair/encaps/decaps 10.8/8.1/10.3 ms — fixed desktop budget
is met, so the decision remains in noble (liboqs is not triggered). This isn't it
physical battery/device measurements.

The v1 path that leaves no trace in the DB (ed25519 recovery only, pre-key
bundle v1, ML-DSA keyless device link) is now counted via counter
event-only `nyx_legacy_v1_usage_total{path=…}`; the label is short enum and value
shaped identity is rejected like other metrics.

The external cryptography review package is structured at `docs/36` (Tier A+ scope
KT v2, claims, evidence, residuals, reviewer questions). Review status remains
**not done yet**.

The credential spec immediately found a real regression from a dependency bump:
`@cloudflare/blindrsa-ts` 0.4.6 exports keys to JWK inside
`blind()`/`blindSign()`, so the imported key is non-extractable making
issuance failed with `key is not extractable`. Client (`credential_blind`,
`credential_finalize`) and the server (issuer's private key) now imports
with `extractable: true`; Without this fix, group credentials cannot be issued
at all.

## 🔏 Phase 7 landed: log Key Transparency v2 (ML-DSA) + dual-write, read cutover not yet (2026-10-21)

KT v2 logs run side by side with v1: local crate fork
(`packages/keytrans-v2`) uses ML-DSA-65 and index SHA--256 instead of
Ed25519/EC-VRF, with separate WASM verifier (`keytrans-v2.wasm`, ABI 2) which
cross-language verified via the Go → Rust → vitest fixture. Services, auditors,
Separate LevelDB, ports, metrics, and v2 snapshots; `deploy.yml` bootstraps
config + key on the VPS via `nyx-kt-v2-init` then enable the v2 unit.

The server writes identical entries to v1 and v2 when `KT_V2_SERVER_URL` is populated
(`nyx_kt_v2_writes_total`, dedupe per log), and the client selects the ABI from
`/config` then pins ABI 2 only after the proof is verified. **Reading
fixed v1**: KT search key derived from unsaved raw Argon2id
server, so old accounts cannot be backfilled to the v2 log. Cutover `KT_QUERY_URL`
and v1 read-only is still manual after sufficient population.

## 🧭 Remaining Phase 4: per-account search limiter, padded queries, OTPK no longer burns in preview (2026-10-21)

User search now has two layered limiters: **30/minute per account** and
**90/minute per IP**. Previous common limiters only calculated per IP, so
one account behind NAT can buy shares together while many accounts from
one office/VPN blocks each other. The limiter key uses `identityTag`/
`clientIpTag` (HMAC), so the Redis snapshot does not contain userIds or raw addresses.

Search query is padded: `q` can be 43 characters (client hash) or 64 hex
(old hash-ID), and that long difference was previously read from the URL. Now
the remaining slots are filled with random `&pad=` up to 64 characters so that the path length is uniform.
The server only reads `q`.

Pre-key bundle reading is separated from OTPK consumption. Previously **every** GET
`/api/keys/prekey-bundle/:userId` deletes one OTPK peer — meaning preview
profiles, failed attempts, or network retries also drain the victim's pre-keys.
Now `?otpk=read` returns identity + signed pre-key without touching
pool and without `oneTimePreKey` (OTPK sent without deletion can be used
two initiators at once). Default remains `consume` for existing X3DH clients not to change.

PIR is still research: requires library/service decisions (§35.11 #3), benchmarks, and
audit before being allowed to enter default.

## 🔒 R5 closed: user search only accepts hashes, not raw values ​​(2026-10-21)

`identifierLookupCandidates()` used to return `[HMAC_pepper(q), q]`. Candidate
secondly, it makes the server want to look for the **sent value as is** in the column
`usernameHash` — means the DB dump holder can send a guessed username/email
to the live API and the server that computes its hash, making the endpoint
search as a membership oracle. Now the function just returns
hash form: 43-char (Argon2id client) → one peppered candidate; 64-hex (blind
index that is echoed by the server for sharing links) → used as is.

`GET /api/users/search` rejects non-hash values with 400
`INVALID_IDENTIFIER_HASH` before hitting the DB, for all accounts. Gate
The old sandbox (`SANDBOX_SEARCH_RESTRICTION`) became irrelevant and was replaced
stricter validation. WebMCP tool `search_users` now hashes arbitrary input
in the client, and the conversation store forwards 64-hex as is so the profile link
long time to still find the user (migration path, not raw compatibility value).

## 🕶️ Phase 3 finished coding: OHTTP used search path, adaptive cover, jitter, visibility-aware chaff (2026-10-21)

docs/35 Phase 3 previously just "scaffold": relay/gateway is there but not
probably used because the session cookie `HttpOnly` cannot enter the OHTTP envelope.
Now there is a **carriage token**: `POST /api/auth/ohttp-token` (cookie + CSRF)
issued a 120 second JWT with scope `ohttp` placed in an envelope
as `authorization: Bearer …`. `requireAuth` rejects the token outside
allowlist OHTTP and only for GET, so leaked tokens are not the same as
full session. `GET /api/users/search` now passes relay → gateway passes
`web/src/lib/userSearch.ts` (one stop for search hooks, chat lists, and
conversation store) without a silent fallback to plain HTTP.

Two slot key rotation: `/api/ohttp/config` publishes key id 1 and 2,
the gateway selects a slot from the first byte of the envelope, and the client pin is stored **per key
id** — keys that have been pinned cannot be changed (fail-closed), new keys are new
adopted after the old key was retired. Metric `nyx_ohttp_ops_total{route,result}`
distinguish `unknown_key` from a damaged envelope.

Cover traffic becomes adaptive: λ follows the actual send rate per conversation
(0.2–2.0/min) with a reset ceiling of 25 MB/conversation/day per UTC day,
so that "Maximum" can no longer be an invisible quota drain. Fashion
Maximum adds jitter/batching 200–800 ms for user messages (fixed order,
silent/receipt skipped). Chaff transport stops when tab background and
the profile can be changed runtime.

Gateway: server remains default off (`OHTTP_ENABLED` blank → router 404) and
client `VITE_OHTTP_ENABLED=1`. The relay→gateway→dispatch path is tested via HTTP
real (14 tests), and that test found a real bug: identity header sanitization
previously it was only in the default dispatcher, not in the gateway — now the gateway is
cleaning, so any dispatcher is safe.

## 🕶️ OHTTP has relay, gateway, and client worker — default is off, not yet used by application flow (2026-10-20)

docs/35 Phase 3 requests "OHTTP client worker + relay/gateway for REST".
The service catalog does not provide OHTTP relay, so the relay is **self-hosted**:
`POST /api/ohttp/relay` only forwards opaque bytes to the gateway whose URL it is
comes from the env (not client input, so not an open proxy), and
`POST /api/ohttp/gateway` opens HPKE, enforces allowlist, then commits
dispatch to API via loopback with network header removed. Wire follows
RFC 9458 §4.1–4.4: DHKEM(P-256, HKDF-SHA256) + HKDF-SHA256 + AES-256-GCM
(all WebCrypto native), fill in Binary HTTP RFC 9292 known-length. Nothing
homemade primitive; additional dependency is only `@hpke/core` in
`packages/shared`.

Client side: `web/src/workers/ohttp.worker.ts` (HPKE + Binary HTTP in worker,
not the main thread) and `web/src/lib/ohttpClient.ts` took it
`application/ohttp-keys`, pins its SHA-256 by TOFU, then sends via
relays. Allowlist is limited to `GET /api/users/search` and
`GET /api/keys/prekey-bundle/<id>`; body 128 KiB; relay/gateway 120 req/min.

Honestly written limits: relay and gateway are on the same VPS, so that
protected is the path/header/content of the Cloudflare edge and nginx access logs,
**not** from a VPS operator. And OHTTP **not yet used application flow**: cookies
session `HttpOnly` cannot be read by JS, so there are no credentials that can yet
put in an envelope. The gateway already forwards `authorization` if it exists, so
the next step is a carriage token decision, not a transport change.

Locked by tests: `server/tests/ohttp.test.ts` (10 test — round-trip HPKE
request/response, framing Binary HTTP, key config collection, allowlist
includes query string, header sanitization, gate config default-off/fail-hard,
403 encrypted without dispatch, and the modified envelope is rejected). Verification:
`tsc` web + server clean, `vite build` web succeeds, `oxlint` 0 error.

## 🕵️ Cover traffic can finally be used in 1:1 chats — without starting a new conversation (2026-10-20)

Cover traffic (T4) so far only lives in the Maximum and burner groups, and that
not because the scheduler refused: `sendCoverTraffic` himself returned more
the start for a non-group conversation (`if (!conv?.isGroup) return`). The result is privacy
the "Maximum" level is practically not available for personal chats — even though DMs are
the most frequently used.

Now DMs who already have a history can be opted-in from the contact info panel
(`DirectCoverTrafficCard`): state remains client-local (server never knows
which chat sent the feed), the estimated ~MB/day remains displayed before
turns on, and its toggle is subject to the global master kill-switch. Which is on purpose
**not** relaxed: cover should not be a session trigger.
`coverTargetAllowed()` rejects DMs whose `lastMessage` is still empty, because
the handshake for the decoy message actually creates a new conversation/handshake on the server —
new metadata, not the one you want to hide. Groups and burners behave the same
as previously.

Locked test: `web/src/lib/__tests__/coverTraffic.test.ts` (24 tests; two in
among them are new — the scheduler arms the DM opt-in, and the matrix
`coverTargetAllowed` for group/burner/DM without history). Verify: `tsc -b --noEmit` web bersih, `oxlint` 0 error, and new i18n key available on all four
locale (en/es/id/pt-BR).

## 🛡️ Phase 1 post-quantum migration landed — ML-DSA, X3DH v2, v4 group — behind still-dead gates (2026-10-20)

All of the Phase 1 steps `docs/35` are now in the code, and **not a single one
on by default**. All new paths are behind gates
`VITE_PQ_V2=1` (`resolvePqV2Enabled()`): without the gateway the client remains
send/advertise v1, still **read** v2, and no v1 format
changed. New capabilities and formats only become active after the deploy decision, right
because it happened to build.

**Foundation.** `@noble/post-quantum@0.7.1` is pinned exact on web, server, and shared.
`packages/shared/src/cryptoSuite.ts` defines `PQ_V2_SUITE`, size
ML-DSA-65/X-Wing, and `PQ_V2_DOMAINS` (bundle, handshake, seal, group, KT,
credential, recovery, link). Capability `pq-v2` enters `SERVER_CAPABILITIES`
(Rust sidecar) and `CLIENT_CAPABILITIES.PQ_V2`, and the client just advertises it
via `advertisedPqCapabilities()` when the gate is on. `scripts/check-pq-only.mjs`
along with `scripts/pq-only-baseline.json` becomes ratchet: 12 classical-only patterns
(`crypto_scalarmult`, `crypto_box_seal`, Ed25519 sign/verify, RSABSSA, ECVRF) in
`web/src`, `server/src`, and `packages/shared/src` are compared to baseline, and
new call fails CI (step `PQ-only guard` in job `lint`).

**Signature ML-DSA-65.** `packages/shared/src/mlDsa.ts` encases noble
with `context` = domain, so that domain separation cannot be forgotten.
Worker gets op `ml_dsa_*`; the server gets the `verifyMlDsaSignature`
fail-closed (wrong length or exception → `false`). Device key v2 is downgraded
deterministic from `masterSeed` (label `signing-v2`) so that old users can
v2 key when unlocking without password reset. Bundle v2 is signed over the canonical message,
length-prefixed with `u32` BE (identity X25519, pqIdentity, signedPreKey,
pqSignedPreKey, signingKeyV2) with context `NYX-PQ-BUNDLE-V2`, and server
verify it **before touching the DB** on `POST /api/keys/prekey-bundle`:
bundles that only carry some v2 fields are rejected `400`, not saved
at all.

**1:1 X3DH v2 without classic DH.** `packages/shared/src/pqHandshake.ts` define wire `[magic 'N'][0x02][flags][pad][ctId][ctSpk][ctOtpk?][signature]` (5553 B without OTPK, 6673 B with
OTPK) and long prefixed transcripts binds initiator `signingKeyV2` + identity X25519
receiver + all ciphertext. Session key = `BLAKE2b-256(ss_id ‖ ss_spk [‖ ss_otpk])` — purely
the result of encapsulation X-Wing, no `crypto_scalarmult` and no Ed25519→X25519 conversion.
Because KEM alone does not prove who the sender is, the initiator signs the transcript with
ML-DSA; The verification key is **not** in the wire, but in the sealed payload
(`handshakeVersion: 2`, `initiatorSigningKeyV2`) and is required to be equal to
`signingKeyV2` bundle peer — checked on two paths: `messagePipeline` for messages enter and
`storeReceivedSessionKey` for offline sync `session:new_key`.

**Groups v4.** Group messages and metadata use `sigV: 2` (ML-DSA-65 above
`u32(N) BE ‖ nonce(24) ‖ ciphertext`), with `senderKeyId` 8 bytes =
Constant-time matched `BLAKE2b-256("NYX-PQ-GROUP-V4" ‖ signingKeyV2)[:8]`
fail-closed. Sender key distribution envelope increases v2 (77 B) → v3 (85 B,
+senderKeyId) → **v4 (2037 B, +signingKeyV2)**: sender verification key is included
in an envelope that has been sealed per device, so the recipient does not need to look up
bundle — real bug that makes all `sigV: 2` metadata/messages fail when
The sender's pseudonym cannot yet be resolved. `packGroupEnvelope` rejects the v4
Its `senderKeyId` does not match `signingKeyV2`, and v2/v3 is still read.

**Burner, recovery, device linking, migration, push.** Burner gets PQ-only
init (`pqOnly`): no X25519 keypair, root key of X-Wing shared secret,
`guestClassicalPk: ''` and `KEMr: null`; link uses optional 6th section
(`…:<HostClassicalPublicKey>:2`) and the old 5-part link remain valid. Recovery
send `signatureV2` (ML-DSA over string identical to v1) and server
verify it against old `Device.signingKeyV2` **or** Ed25519 lines.
Device linking validates the length of `signingKeyV2`, keeping it sealed in
pending, writes `cryptoVersion: 2` on approve, and publishes the KT v2 entry.
Vault migration brings `pqPubKey` in QR and uses `sealForDevice` /
`openSealedForDevice`; push payload uses the same path as the PQ device lock
available. These all use the same choke points, so fallback the old devices
fixed `crypto_box_seal` v1.

**Sealed box v2.** `packages/shared/src/pqSeal.ts` wraps
`[magic "NYS2"][X-Wing ct 1120][nonce 24][ct]` with key `BLAKE2b-256(ss)`;
magic 4 bytes are used because v1 is wrapped in `[ephemeral X25519 32][ct][nonce][ct]`
so there are no version bytes. The reader detects a version of magic (chance
misdetection 2^-32) then verifies minimum length.

**Key Transparency Scope A.** Log value v2 = 3238 B (v1 1286 B + `signingKeyV2`
1952 B), selected automatically when `signingKeyV2` is available; v1 value is still read.
Bundle verification now compares **three** keys to the log (X25519 identity,
X-Wing pqIdentity, ML-DSA signingKeyV2) and any mismatch results
verdict `mismatch`. TOFU pinned KT configuration on Dexie table `ktConfig` (v14)
via `ktConfigPin.ts`: `signatureKey`/`vrfKey`/`auditorKeys` first saved
was sealed `ENC1:` and the change was rejected as `unverifiable`.

**Audits that find the root of the bug, not the symptoms.** Dexie's persistence layer
(`keychainDb.ts`) writes states with explicit whitelist fields and those without
loads `signingKeyV2`/`senderKeyId`, so the keys are already bound when
the distribution is lost every time the state is reread — this is the root
"Missing sender signing key v2" (relay and envelope are correct). That field
now join in `save/getGroupReceiverState`, `archiveGroupReceiverState`,
`listGroupReceiverStates`, and `save/getGroupSenderState`; relays
`group:fulfilled_key` tested carrying v1/v2 fields in live **and** content paths
SYSTEM. The same two audit findings were also covered: current group metadata
decrypted with candidate era (signature verification per candidate, fail-closed)
so that the old era remains readable after the active state moves, and the envelope
The distribution brings the server-included `targetDeviceKey` to the SYSTEM payload
as `targetIdentityKey` (`SYSTEM_DEVICE_FIELDS`) so that device
If reset, you can still catch-up offline.

**Not yet.** Not yet deployed, no production build with live gate yet,
Official KAT FIPS 204/X-Wing not yet run, scoping version log in
`ktMonitoring`/`ktGossip` were intentionally delayed until Scope B, and Phases 3–8 (OHTTP,
discovery, credential PQ, anonymous issuance, KT Scope B) have not been touched.
`.env.example` loads `VITE_PQ_V2=1` intentionally: with the gate on,
1:1 messaging flow and manually verified groups are running normally. Dev/E2E builds
which copies the template because it advertises v2; production still has to choose
the values are explicit, and there are no production builds with live gates yet.

Locked by tests: `web/src/lib/__tests__/mlDsa.test.ts`,
`server/tests/mlDsa.test.ts`, `server/tests/pqBundle.test.ts`,
`pqHandshake.test.ts`, `pqSeal.test.ts`, `pqCapability.test.ts`,
`x3dhOracleVectors.test.ts` (15 vectors vs the Go oracle), `x3dhOracleInterop.test.ts`,
`groupEnvelopeV3.test.ts` (v2/v3/v4), `groupV4Signature.test.ts`,
`keychainDbPersistence.test.ts`, `ktBundleProof.test.ts`, `ktConfigPin.test.ts`,
`recoveryV2Signature.test.ts`, `burnerV2RootKey.test.ts`, and
`web/e2e/pqV2.spec.ts` (X3DH v2, group `sigV: 2`, burner PQ-only; skip with
written reason if the gate is down). Verification accompanying commit: `tsc` web
and clean server, `oxlint` 0 errors, `go run . -check` for oracle vector, and
`node scripts/check-pq-only.mjs` passed without changing the baseline.

## 🔗 QR device-linking finally works, and redirect `/login` explains why (2026-10-18)

`auth:request_linking_qr` created a 5 minute token in Redis a long time ago
emits `auth:linking_qr_ready`, but no redeem endpoint, nothing
old device approval, no listener, and no page — the QR
just decoration. Now the flow is intact: the old device displays QR on
**Settings → Active Connections → Link a device**, new device opens
`/link?t=<token>`, enter the account password, and create a **new** device key
that device (password encrypted, the server only stores the encrypted bundle).
The legacy device receives `auth:linking_request` and approves via REST
(`/api/auth/link/approve|deny`); once approved, the new device calls
`/link/complete` → `{deviceId, usernameHash}` then completes the pass-through session
Existing `login()`. Its state machine (`utils/deviceLinking.ts`) saves
all value is sealed in Redis: single use token, 5 minute pending, and approve
both cannot create a second device. `complete` deliberately **didn't** publish
token so there is no second session path to audit.

The “one account, one active device” policy still applies: even new devices
login, old device session is revoked by `issueTokens` (same as regular login)
— The UI mentions it before the QR is scanned, not after the user loses the session.
Bulk history/key transfers still use the existing migration flow.

The remaining two audits were also closed: the login page now reads `reason=revoked|kicked| banned` (+ `msg`) and displays the reason, so that the device is revoked or
blocked no longer lands on an empty form; and `NewMessageToast.tsx` (component
which isn't imported anywhere, with a click handler that just closes the toast)
deleted.

Locked test: `server/tests/deviceLinking.test.ts` (one-time use token, value
sealed, cross-user approval rejected, complete before approval impossible),
`web/src/lib/__tests__/deviceLinking.test.ts` (URL form/`t` scanned results),
`web/src/lib/__tests__/loginNotice.test.ts` (three redirect reasons).

## 🔌 WebTransport ↔ WebSocket parity audit: four holes closed (2026-10-18)

WSS fallback exists so that clients on networks that block QUIC get the behavior
the same server. Audit both paths (opcode map ↔ event, handler, listener, and
existing parity test) found four apparent gaps — all due to one path
installs something that other paths don't:

**1. Rate limit only applies to the WSS gateway.** `chat_message` (120/minute),
`message_ack_delivered` (240/min), and `presence_update` (30/min) are installed in
`realtime/gateway.ts` only, while the WebTransport path — MAIN transport — does not
have any limiters (the Rust sidecar doesn't have any, and `handleUpstreamMessage`
just check active-device). The impact is not theoretical: one disabled client can
flooding DB insert + fan-out `sendJsonToUser` via fast track. All three now
live in the handler (`CHAT_RATE_LIMIT`/`ACK_RATE_LIMIT`/`PRESENCE_RATE_LIMIT`) so that
BOTH relays use one counter per `(user, bucket)` — installed in two places
instead it will count double and make the effective limit half. Figures for WSS
does not change, and subscription presence still has its own bucket (60/minute)
so that you are not affected by general presence limits.

**2. The call signal is completely dead in WebSocket mode.** `WEBRTC_SIGNAL`/`WEBRTC_ICE`
marked `noop` in `OUTGOING_OPCODE_MAP` (outgoing signal silently lost) and
the gateway does not register ingress events — so on a network that blocks QUIC
the call can never be connected. The reverse direction is even worse: envelope
relay `{from,type,payload}` does not have field `event`, so it is the default branch
the gateway emits it as `message:new` and the client tries to parse the signal
calls as chat messages. The relay logic is now in one place
(`handleWebRtcRelay` in `realtimeHandlers.ts`, used WT via `redisBridge` and
WSS via gateway), incoming/outgoing events use the name already in the contract
shared (`webrtc:secure_signal`), and the client maps it to the `webrtc:signal`
the same as the WT line.

**3. `KICK` never arrived as an event on the WebTransport line.** Sidecar
only closes the connection ("Kicked by server") without forwarding its payload, even though
client reacts on `force_logout` (`deviceId`/`reason`) — thus revokes session,
kick device, and hardware mismatch instant logout on WSS but not on WT
(just disconnect–reconnect until REST 401 appears). Sidecar now sends frames
KICK first (stream completes before close) and the client maps the payload
to the same flow as the gateway: there is `deviceId` → `force_logout` device-scoped;
there is only `reason` (account deleted/ban) → `auth:banned` as before.

**4. Events that are emitted by the server but do not have a listener on the client.**
`message:deleted_remotely` (unsend peer), `message:deleted_batch` (sweeper
auto-delete), `message:viewed` (peer opened view-once), and `subscription_updated`
(payment webhook) is now handled — previously the effect was only visible after
reload/refetch. The 1:1 session key request flow is also fixed: client first
listening to `session:fulfill_request`, a name that NO ONE has ever released
(server uses `session:request_key`), and `FileAttachment` sends the request
without `targetId` so the server always answers `session:request_key_failed`
("Opaque Mailbox requires targetId"). Dead declaration at `packages/shared/src/socket.ts`
(`messages:expired`, `reaction:new/deleted`, `presence:sync`, `typing:update`,
`user:identity_changed`, `conversation:participants_added`, `session:key_requested`,
`session:fulfill_request`, `session:request_key_fulfillment`) and case handler
`session:request_missing` removed to prevent non-existent promising types;
`auth:request_linking_qr` and `messages:distribute_keys` are intentionally RETAINED
with explicit notes (guard migration/contract without client caller).

The next residual sweep finds the same class remainder: `message:updated`,
`conversation:participant_updated`, `presence:init`, `presence:user_joined`,
`presence:user_left`, and `conversation:join` are claimed in the contract but are not
have both an emitter on the server and a caller on the client — all are removed (along with
listener `message:updated` / `conversation:participant_updated` in
`socketListeners.ts`), so `ServerToClientEvents`/`ClientToServerEvents`
returns only the names that are actually used.

All of those holes are now locked test:source parity at `tests/gatewayParity.test.ts`
(bucket rate limit must not return to the gateway; both signal opcodes must have
exit route; KICK remains mapped to `force_logout`), per-lane bucket behavior in
`tests/realtimeHandlers.test.ts`, opcode map in `web/src/lib/__tests__/transportMode.test.ts`,
and new listeners on `web/src/lib/__tests__/socketListeners.test.ts`.

## ⏱️ Auto-delete timer appears on ALL messages and disappears after reloading (2026-10-18)

Every 1:1 message displays a red countdown in its bubble regardless of the sender
never selects a timer, and on messages where the timer is actually selected
the indicator disappears as soon as the conversation changes. Two causes, one root:
`expiresAt` is used as an auto-delete marker even though it is **always** filled in
1:1 path (TTL store-and-forward server 14 days, then shortened to 24 hours
once the message is READ) — and the sender's own preferred marker never
there is.

Now the sender marks his choice in the ciphertext (`autoDelete: true`,
the server doesn't see it) on the same send path as precision `sentAt`,
includes an optimistic bubble so the timer is correct immediately without waiting for an echo
servers. The recipient retrieves that marker upon decryption (`captureAutoDelete()`,
pair with `captureSentAt()` — remaining foreign fields will be destructive
collapse text payload and display raw JSON), then persist it in
ShadowVault as a sealed flag. The rules are the same as reactions: posts that
not carrying markers (server copy, partial tombstone) retains value
long, so the timer cannot appear/disappear on its own because the message is rewritten.
`MessageBubble` only performs the countdown when `autoDelete` actually exists.

## ✅ Blue tick appears prematurely & read status disappears after reloading (2026-10-18)

Two complaints that seem separate but have the same path. First, bubbles
the sender changes to “read” even though the recipient has not opened the conversation:
either `doAddIncomingMessage` (message arrived live) or
`loadMessagesForConversation` (sync all conversations on connect)
received `READ`. Even though “just arrived” is not “read” — and at 1:1 receipt READ
also narrows the ciphertext server TTL to 24 hours. Second, check gray/blue on
the sender's bubble disappears after switching conversations and after reloading, because
`Message.statuses` was never saved (exactly the react bug: missing column
in the list write `upsertMessages`), so the receipt map only lives in memory.

Random message receipts are now sent via one helper (`sendDeliveryReceipts`)
which packages `messages:mark_delivered` with `targets` messageId → sender
original decryption result (wire 1:1 sealed-sender stores `NULL`, so that map
mandatory) and deducted per `RECEIPT_CHUNK_SIZE` (= server batch limit). READ now
only comes from `ChatWindow`/`MessageItem` when the bubble is actually visible.
`statuses` is persisted as a sealed structural column with the same rules as
reaction: posts without that field retain the old value, `[]` explicitly means
“no receipt”, and damaged entries are simply dropped without failing the reading
row.

## 🔐 Group history became `waiting_for_key` after kick + re-add (2026-10-18)

Symptoms: members are removed from the group (or leave) then re-added, partially
the old message before he left changed to `waiting_for_key` — even though it was a message
it used to be readable.

**Cause: kick deletes local key.** `DELETE /:id/participants/:userId`
send `conversation:deleted` to the excluded member. Clients treat
all events are the same: `removeConversation` → `shadowVault.deleteConversation()`
+ `deleteConversationKeychain()`, which deletes vault messages **and entire groups
receiver state along with era archive + skipped keys**. When members are added again,
history is refetched from the server but there is no more era key for
decrypted; Only messages whose message key has been cached will still be read
(that's why only *partially* is broken). The server only sends this event to
socket is online, so the symptoms also "sometimes" appear.

**Fix.** Askah kick now brings `reason: 'removed'` (remove local brings
`'hidden'`; legacy clients ignore this field). The client hides the conversation
but maintains ShadowVault messages and group keys per era, so throughout
history until the last message before leaving remains unreadable after the member
added back. Delete local/burner keep clearing history + keys like
before. The state that is maintained only opens the era when the members are still
became a member — the post-kick era was never distributed to him, so
no access escalation.

## 👤 Avatar/name in chat list & story tray does not change (2026-10-18)

One complaint with two overlapping roots: when peers change avatars
or the name, message bubble and modal user info immediately look new, but the line
chat list and story tray still use the old profile.

**Profile cache embeds the old version.** Participant 1:1 only lives on the client
(Opaque Mailbox: server does not send roster), so ep (`encryptedProfile`) is
just arrived via the `user:updated` event to form a new composite key. At that point
`getCacheOnly` still has a fallback to the plain-id alias — the alias contains results
**old** ep decryption, returned as "fast cache", then `useUserProfile`
stopped without ever decrypting the new ep. Now the alias is only used by the caller
who really doesn't have an EP (`hydrateProfileForPlainId`, participant without profile);
new ep always forces decryption.

**Participant snapshots are never refreshed/persisted.** Writing
`user:updated` is only suitable for `p.id === user.id` (participant pseudonym group v2
skipped, even though the detection is pseudonym-aware), the results are not written to
ShadowVault disappears again after reloading, and the contact store doesn't appear
refreshed. Now updates use canonical matching (pseudonyms are preserved,
instead of overwriting the original userId), persisted to the vault, immediately decrypted the profile, and
upsert contact. Two additional paths cover the case of missed events: when
`loadConversations` peer profile is taken from the sender of the last message (server message
brings the latest ep — the same source that keeps bubble always fresh), and every
incoming 1:1 messages refresh the sending participant.

## 🔥 Burner Chat: guest can't send messages & destroy host doesn't arrive (2026-10-18)

Two complaints, one theme: burner failure stops at `console.error` and no
have a path to recovery.

**Guest cannot send (Enter/click send = silent).** `sendMessage`
returns `void`, so all failures are invisible: the transport is just dead
stacking payload in offline queue, ack never comes, and after timeout
Even 15 seconds there is nothing in the UI — while the input text has been cleared.
Most frequent trigger: guest session **does not have a refresh token** (server on purpose
doesn't persist) while the access token only lasts 15 minutes, so the guest
the session continues to connect longer with dead tokens; the old line just asks
new token when `user` is empty. Now `ensureBurnerTransport()` confirms
transport alive (old token → failed → publish new guest identity), `sendMessage`
returns `{ok, error}` and **does** encrypt the message when transport does
can be connected (ratchet is not burned by messages that never come out),
and the UI displays a failure reason toast without deleting the typed text.

**Destroy host does not reach guest (+ room is still open after refresh).**
Destroy is only broadcast as a realtime event to room members, and `destroy`
itself is sent and then immediately redirects — navigation can disconnect transport before
payload sent. Apart from that, membership is lost every time transportation is broken
(`handleDisconnect` sweeps all `burner:room:*`), so destroy next
did not find guest. Layered fix: host **wait for ACK** destroy before
move page; server **ACK** `burner:send/reply/destroy` (room terminated
answered `ROOM_TERMINATED`, not silence), `burner:join` returns room status,
and the sender is `sAdd` returned to room (self-heal). The main gateway remains: the endpoint
new `GET /api/burner/:roomId/status` checked when `/drop` opened, added
local marker `burned_<roomId>` — so the guest is refreshing the page (or is
offline when destroy) no longer enters a dead room.

## 💬 Chat list preview wrong / changed to "no messages yet" (2026-10-18)

Two complaints that have the same root: the preview of the last line in the conversation list.

**"No messages yet" even though the history is there.** Many internal messages are not
have visual representation: `CALL_INIT`, `GHOST_SYNC`, `PROFILE_SYNC`, `COVER`,
`GROUP_KEY`, `UNSEND`, `reaction_remove`, `SYSTEM_KEY_REQUEST`, `STORY_KEY`.
`withPreview` only recognizes four types; the rest falls into the "plain text" branch,
so the **raw** JSON payload is used as a preview (incl
`{"type":"PROFILE_SYNC","profileKey":…}`). Recognized types also produce `preview: ''`, and the messages are still stored and continue to be used as `lastMessage` — so
the chat list displays "No messages yet" for the conversation which clearly contains.
Now there is one rule in `utils/messagePreview.ts`: only actually visible messages
(read text, attachments, or view-once) that may be a preview; control messages never
replace it and don't raise unread.

**Preview flaky.** Three paths override it in turn: `loadConversations` only fetches
**one** newest row from the vault (if row it control, collapse preview); sync results
overwrite the entire list resulting in messages the live that arrived in the middle of
`await` is gone again; and handle arriving messages before `conversation:new` was silently
discarded (`if (!conversation) return state`). Now sync scans the window for the most
recent rows and then selects the ones visible (`pickPreviewLastMessage`), merge with live
state refuses to lower newer previews (increased unreads are also retained), and previews
for conversations that don't exist yet, save temporarily and then install when the
conversation comes up.

Also fixed due to one root: deleting/unsending or opening view-once messages
**which is currently in the preview** used to write an epitaph to `lastMessage` (preview
so it's blank) or leaves message text that has been deleted (stale preview).
Now the preview is recalculated to the next visible message via a new action
`forceConversationLastMessage`, and `null` are only used if there is a history
runs out.

## 🧷 "Internal server error" when verify biometric + cloud backup rejected (2026-10-18)

Two complaints that turned out to be one chain. Pressing device verification ends with
toast "internal server error", and create `.nyxbak` with cloud check expired
with toast failed to upload even though the local file was saved.

**First cause** is in `GET /api/auth/webauthn/register/options`:
`excludeCredentials[].id` is sent as `Buffer` (base64url decode result).
`@simplewebauthn/server` v13 validates each id with `isBase64URL()` →
`trimPadding()` → `input.replace(...)`, and `Buffer` doesn't have `.replace`, so
every account that **already has an authenticator** — that is precisely the account that is trying
self-verify — got `TypeError: input.replace is not a function` and 500.
Production log 2026-10-18 03:42 records exactly that error. Now id is normalized to
`Base64URLString` (`utils/webauthnCredentials.ts`): base64url is used as is,
standard base64 converted, unused lines are discarded without dropping the rest of the list.

**The second cause** is the result of the first plus two false claims in UI.
`isVerified` only goes up via `/webauthn/register/verify` (new credential) or
Proof of Trust, but the "use existing credentials" path in Settings is not
touching the server at all — while the toast reads “biometrics on.”
Users also see biometrics "successful" while cloud uploads continue to receive 403 rejections
(`SANDBOX_UPLOAD_RESTRICTION`), and the backup modal calls it "upload failure" as if
network disruption. Now: toast follows `user.isVerified` (not an assumption), and
403 upload failures are mapped to actionable reasons — plus why
staying in the results panel, not just passing missing toasts. Verification error message
in Settings also displays the cause of the server, no longer "Unknown error".

Verification: `server/tests/webauthnCredentials.test.ts` called Actual
`generateRegistrationOptions` (Buffer form mandatory throw, form new must pass with intact
ID), `server/scripts/webauthn-exclude-check.ts` repeats the same thing on the REAL
credential in the DB, and probes the JWT to the instance which runs returns 200 with
`excludeCredentials` containing the same id (previously 500).

## 👍 Reactions in message bubble do not persist (2026-10-18)

Sending a reaction seems to work, then the little bubble disappears as soon as it moves
conversation — and never returned after reloading. The reason is simple and
thorough: **reactions are never saved**. `upsertMessages` wrote the list
explicit column and `reactions` is not in that list (nor is it in
`DecryptedMessageRecord`), so the reaction only lives in the store:

- `loadMessagesForConversation` step 1 (read vault → replace store) deleted it
  every time the conversation reopens, so does `loadMessageContext`;
- reloading can only restore it if the signal message `{"type":"reaction"}` happens to be
  it can also be refetched and can still be decrypted (there is no guarantee);
- the reaction send path (`addLocalReaction`, `replaceOptimisticReaction`,
`removeLocalReaction`) indeed only mutates the store, and the reaction delete signal too
  never wrote anything.

Now `reactions` is also persisted as a sealed structure column (`ENC1:`) — same
pattern as `senderId`/`repliedToId` (emoji + userId = metadata behavior, so it
cannot be plaintext). Two important rules: submissions without field
`reactions` (server copy, partial tombstone) **preserve** reaction which has
been saved, while `[]` explicitly means "cleared" (unsend). All three local
react mutators now write the latest state to their own vault, so that the
reaction itself persists even if the echo socket does not come or the post is
offline. Merge message on sync also brings `reactions` from whichever copy has
it — the server copy wins (which never loading react) no longer removes them
from the UI.

## 🔐 Self-logout when idle + `/login?reason=revoked` on the same device (2026-10-18)

Symptoms are flaky: apps are left idle, tabs lose focus, then suddenly
the session ends and the URL contains `reason=revoked` — despite the device & browser
same. The production log shows the cause: `[Security] Refresh token reuse new detected!`, one per incident, each with a `familyId` (meaning user
I've logged in again). Three normal client events were interpreted as
pencurian token:

1. **Rotation response missing/slow.** Client POST `rt` = R1; servers rotate
   to R2 then the response is lost (tab is frozen, network moved, request timeout
   30 s). The client repeats with R1 — but the tolerance is only
   `now - R2.createdAt < 5 s`, while the timeout + natural retry has passed
   that window → the whole family is revived.
2. **Family is dead.** One tab logged out (or session revoked) → family
   revoked; another tab left POST the old token. This used to be the case
   considered an attack and broadcast `force_logout` — even though there was no session
   life that needs to be protected.
3. **Other devices are also logged out.** Event `force_logout` is sent without `deviceId`
   to **all** the user's sockets, so disconnecting one session logs out the entire thing
   device.

Replay results now via pure helper `server/src/utils/refreshReplay.ts`: family without
live token → regular 401 (no alarm, no broadcast); tokens that is the **direct
predecessor** of life tips and lives ≤ `REFRESH_REPLAY_GRACE_MS` (default 2 minutes,
clamp 24 hours) → considered retry benign and the chain continues; the rest is just a
replay of the original → family is revived + `force_logout` with **scope `deviceId`**
(payload & target). Cleanup no more delete revoked rows every day — 7 day retention for
chain orders `replacedById` remains for this classification.

On the client side, `authFetch` no longer calls the logout handler for failures
**transient** refresh: `refreshRetry` flags `auth` (401/403) vs
`transient` (offline/timeout/5xx), and only the first one can log out — because
logout makes POST `/api/auth/logout` which revokes the whole family. One distraction
short network when the resume tab no longer kills sessions on all tabs, and
`bootstrap()` maintains the local session if the failure is transient.

## 👤 New members can receive but not send group messages (2026-10-18)

The symptoms are asymmetrical and that is what makes him long sought after: new members
added **received** all messages, but any delivery from them failed.
The cause is one line of metadata. `rotateGroupKey` constructs rotation metadata
with `...existingMeta`, so the old era `pseudonymMap` is also sent;
`encryptGroupMetadata` only regenerates the map if `pseudonymMap` is **not present**.
That old map doesn't contain any new members, so `getMyPseudonym()` → `undefined`,
`ensureMyPseudonym()` didn't find it either, and the send line stopped at
`requireGroupSenderIdentity()` — before `message:send`. Decrypt incoming messages
It doesn't need the recipient's pseudonym, so only the sending direction is damaged.

Rotation metadata preparation is moved to a pure helper
`web/src/lib/groupMetadataRotation.ts`: old map discarded (metadata writer
regenerate for the current roster), old member roles are retained, member
just given `joinedAtGeneration`, and `generation` deliberately **not** raised
so that `encryptGroupMetadata` raises it exactly once (not +2). The helper
the same combines the invite result `deliveryTokenMap` — previously it was just a token
sent to the server while the local map remains stale.

Two supporting causes were also closed. `addParticipants` no longer calls
`forceRotateGroupSenderKey` (admin caller has called `rotateGroupKey`
explicit; two paths simultaneously = two epochs in seconds), and after
`storeReceivedSessionKey` successful, pipeline retries metadata decryption
arrived before the key of its era — previously the group could be stuck “Unknown Group” arrived
reload. PCS periodic rotation is now only carried out by admin (PUT `/:id/details`
indeed admin-only; non-admins used to keep updating local blobs after 403) and
pass `metadata:updated` like `rotateGroupKey`.

## 🧾 Registration attestation can finally be monitored & root bundle can be refreshed (2026-10-17)

Three things that previously could only be known by remembering or guessing:
attestation rejection, root bundle contents, and root list expiration date.
Everything fails **no errors** — `403 ATTESTATION_REJECTED` one line per
trials, or files that sit idle until new devices can't register.

**Gate yield metrics.** `nyx_attestation_registration_total{result,reason}` calculate
each decision `/register`: `accepted`, `rejected`, `missing`, `challenge_invalid`,
`malformed`. The label `reason` uses the short code from `attestationReasonCode()`
(`root_not_trusted`, `certificate_expired`, `synced_authenticator`, …; new uncharted
code entered `unmapped`, not lost). The mapping is necessary because `metrics.ts`
rejects label values >24 characters or in the form of base64url/UUID — native code
such as `SYNCED_AUTHENTICATOR_NOT_ALLOWED` will be rejected and the rejection you
want to see the operator actually disappeared.

**Four new alerts** (`ops/prometheus/alerts.yml`, group `nyx-app`):
`NyxAttestationRootNotTrusted` (`for: 0m` — any rejection of this type is
real people who can't register), `NyxAttestationRejectionRateHigh` (ratio
>50% of accepted+rejected with a minimum of 3 rejections/hour, not a number
raw), `NyxAttestationRootExpired`, and `NyxAttestationRootBundleStale`
(`nextUpdate` MDS passes). The denominator of the ratio is kept `or vector(0)` + `clamp_min`
so that unsampled windows don't produce NaNs that make the rule silent.

**Script refresh with verification, not just download.**
`scripts/attestation-roots.mjs refresh` takes FIDO MDS (JWS RS256/ES256 verified
with leaf key `x5c`, entire chain link + validity period + identity
`CN=mds.fidoalliance.org`, TOFU pin chain fingerprint in metadata, `--mds-root`
for explicit GlobalSign anchors), Android, and Apple; then removes non-CA,
expired, duplicate, and entire root from stateful MDS entries compromised/revoked.
`check` gives warning (nextUpdate, root expired, sha256 metadata) and `--strict`
makes it exit 2 for cron; unknown option is rejected (`check --file` typo = exit
1, instead of silently checking the default bundle). The download repeats itself
for 429/5xx (respecting `Retry-After`, three trial) because MDS replies 429 when
called nearby — proven when refreshing selfhost bundle: retries run as scheduled
and the failure still ends in exit 1 without writing the half-finished file. Real
test with blobs MDS series 291 (520 entries): 1094 candidates → 208 root, +2
Android +1 Apple = 209 root; 27 expired, 78 non-CA, 1 compromise entry discarded.
Same bundle resulting in stable sha on second refresh, and JWT changed by one byte
rejected before a single root is written.

**Boot + gauge warning.** `utils/attestationRootsHealth.ts` reads bundle +
`<bundle>.meta.json` every start and warns of missing metadata, `nextUpdate`
expired/≤30 days, root expired/≤30 days, and unmatched sha256 (file replaced
manually). Gauge `nyx_attestation_roots_expired_certs` +
`nyx_attestation_roots_next_update_timestamp_seconds` fills in the last two
alerts; without `ABUSE_ATTESTATION_ROOTS_FILE` both are not set, so the rule is
silent (panel/alert does not turn on falsely for deployment without attestation).

**Verify.** 10 new `node:test` cases (`server/tests/attestationRootsHealth.test.ts`),
`scripts/drill-alerts.sh` pass: 39 compilation rules, all cases
on/off, and the 30 metrics referenced by the rule are declared.
Current production bundle (222 root) **not** automatically replaced: `check`
reports 13 expired root and metadata not yet present, so next boot will be
warns until the operator executes `refresh` (step in
`ops/attestation/README.md` and docs/10 §10.16).

## ⏱️ Measured WebTransport vs WSS lane latency — fast lane drop visible before sidecar dies (2026-10-17)

The rest of the previous WS-G could only be answered with a "live sidecar": the fast track
the **SLOW** one didn't produce a single error. The client didn't know he was pregnant
using the lane that should be faster, the sidecar remains `up`, and the alert
`NyxTransportSidecarDown` is silent — until its handshake fails and all clients back out
to WSS. Two new histograms close that window.

**Two measuring points, two processes.** `nyx_transport_ingress_seconds` (Rust sidecar,
`:9465`) measures the hops the sidecar actually has: from intact client frames
received until Redis accepts it at `nyx:upstream:<opcode>` — measured in third
incoming path (bidi, uni, datagram), only when the publish is successful, and the timer
starts after the read is complete (client wait time is not part of latency
servers). `nyx_wss_ingress_seconds` (nyx-api, `:9464`) measures its equivalent on the path
backup: from socket.io event received until handler completes, including validation,
rate limit, device check, and publish to `nyx:downstream`.

The scope of the two is **not identical and that is intentional**: work that is in the WSS line
The span entry actually occurs in the Node process AFTER the hop measured by the sidecar. So
The WSS span contains more work, and the comparison rule is only on
when the fast lane has completely lost its advantage.

**No new dependencies on either side.** The Rust side gets histogram support
minimum at `metrics.rs` (cumulative bucket + `_sum`/`_count`, amount stored
as microseconds `u64` so that the sum is lockless and error-free
rounding; NaN/negative values are DISCARDED, not clamped — one escaped `NaN` will
poison p95 forever). The TS side uses the existing `defineHistogram`, with
`server/src/utils/transportLatency.ts` wrapper separated from `gateway.ts`
so parts that could go wrong can be tested without a socket.

**Buckets must be the same, and it is tested.** `INGRESS_BUCKETS` (metrics.rs) ↔
`WSS_INGRESS_SECONDS` (metrics.ts) uses identical limits: p95 of two
histograms with different bucket divisions are not comparable, and they are not
raises any error — just a false comparison. Both too
rendered as 0 since the process was alive (no observations), so the rate panel
displays **0** instead of "No data", and guard `rate(..._count[15m]) > 0` works
as intended.

**Three new rules (32 → 35), all `warning`:**

- `NyxTransportIngressSlow` — p95 hop sidecar > 250 ms (normally sub-millisecond)
for 15 minutes. Final net without comparison: means the event loop is starving,
  Redis is slow, or chaff is flooding the read path.
- `NyxTransportSlowerThanWss` — p95 fast path > p95 backup path for 30
  minutes, with traffic on BOTH lines. This is the "fast track drop" in form
  most factual, and intentionally used instead of the millisecond threshold because it isn't
  depending on the host CPU speed.
- `NyxTransportUnused` — WT session once existed then expired while WSS continues
  serving, and the process is still `up`: the fast path **does not slow down and does not
  off, just stop using**. The other four transport rules are all silent
  this situation (handshake could be successful, frame is valid, auth is clean), so without
  This rule means the decrease is only visible to people who happen to open it
  dashboard. Penjaga `max_over_time(nyx_transport_active_sessions[1h]) > 0`
creating installations that have never used the fast track — incl
  this machine, as long as WT is not yet accessible from the public — remains silent, because
  "always zero from the start" is not a decrement.

**Verify.** `cargo test` 18 passes (includes two histogram tests: zero series without
observations, and cumulative bucket semantics + `_sum` in seconds), server suite
**455 test (453 lulus, 2 skip opt-in)**, `tsc --noEmit` bersih, `promtool test rules` passed with **10 new cases** — including two specifically guarding the alarm
false in the real state of this machine: empty histogram (zero observations, quantiles = NaN)
and no WebTransport traffic at all. The six new cases used a p95 value
hand-calculated from its bucket distribution (e.g. all observations in `le="1"`
→ p95 = 0.9625 s), not a shifted threshold to pass.

**Dashboard: one row + four new panels** — "Path latency: WebTransport vs WSS"
(p95 per lane with 250 ms threshold line, ingress rate per lane to see
which lines the client actually uses, the WT÷WSS ratio, and the p50/p95/p99 lines
fast). Documents: `docs/10` §10.12, `docs/23` §23.2, `docs/25`, `AGENTS.md`.

**Frank limits.** Without client telemetry, all that can be measured are **side hops
server**, not client perceived latency (network RTT is not included in the numbers
anywhere — that's a limit that already applies to this entire system). And on the machine
these two histograms are still unsampled because there is no client connected yet: panel
p95 will display “No data” (NaN, not 0) until there is real traffic — that is
why the latency rule is guarded rate guard, and why the drill case "histogram
empty" exists.

## 📊 Two silent processes can finally be seen: exporter `nyx-sidecar` + `nyx-kt-query`, and notification Alertmanager → ntfy (2026-10-17)

The three WS-G residuals that have been recorded in `~/nyx-selfhost/README.md` §6c
closed at once. All three have the same root: **failure that is not
produces errors everywhere**.

**1. `nyx-sidecar` (Rust) does not have `/metrics`.** Client handshake failure
WebTransport doesn't error — it drops to WSS silently
(`web/src/lib/transportMode.ts`), so the sidecar may be down for days and that
missing only latency. `server/transport-sidecar/src/metrics.rs` (new) add
10 families `nyx_transport_*` (connection/handshake, auth per method + failure reason,
device kick, discarded frames, relay sent per lane, downstream, bytes
per direction, active sessions, process lifetime) and text exposition Prometheus 0.0.4 **without
new dependency**. The label values are all of type enum, so there are no free strings
that can smuggle identity — and because the renderer writes **entirely**
enum value (value 0 since first scrape), `increase()` remains cross-meaningful
restart. Mandatory loopback listener: non-loopback addresses are rejected on start.

**2. `nyx-kt-query` (Go) does not have `/metrics`.** This process **fail-open**: if
it dies, registration and key rotation are still successful, just without an audit trail —
there isn't a single error in the app that points to it.
`server/kt-query/metrics.go` (new) adds 8 to the `nyx_kt_query_*` family (writing
per result, read per operation, snapshot attempt, tree size, process lifetime, two
key gauge, privacy guard) in `NYX_KT_METRICS_ADDR` (default
`127.0.0.1:9467`).

**3. Nobody notifies the operator.** `prometheus.yml` now has a block
`alerting:` → Alertmanager `127.0.0.1:9093`; Alertmanager (0.34.1) **does not have
receiver ntfy**, so `ops/alertmanager/` contains **no secret** config
(receiver = relay loopback) + `ntfy-relay.mjs` (JSON v4 payload → ntfy message,
priority of `severity`, `--self-test`). The topic + token lives in the EnvironmentFile
0600 on VPS, not on repo. Relay port 9095 (not 9094: it's a gossip listener
Alertmanager itself — using it makes the process fail to start).

**Alert rule: 23 → 32** in 5 groups (`nyx-app`, `nyx-transport`,
`nyx-kt-query`, `nyx-kt-auditor`, `nyx-host`). Nine new rules separate
failure classes whose actions differ: `…Down` (missing process/exporter),
`…Restarting` for both new processes (`changes(up[1h]) > 2` **or**
`resets(uptime[1h]) > 1`, because the restart is faster than one scrape rhythm does
never seen `up == 0`), auth/frame spike in sidecar (with
`reason="chaff"` intentionally **excluded** — that's normal traffic-cover), log posts
KT errors, local snapshots stopped creating, and anchor `distinguished`
which stops spinning.

**Flaw discovered while writing the rule.** Gauge
`nyx_kt_query_distinguished_timestamp_seconds` is initially only set **once in a while
start**: alert "anchor stale" (threshold 30 minutes) will therefore flash **false on
each restart** while remaining blind to the loop actually stopping —
exactly the class of errors that have already occurred on the TS side (snapshot false alarms
2026-10-16). `updateDistinguished` now publishes that value
**really written** on every successful spin, and there are drill cases
specifically for this regression.

**Verification (executed, not assumed).** `go vet` + `go test ./...` clean
(including new `metrics_test.go`); `cargo` + unit test exporter sidecar; `promtool check config`/`check rules` → 32 rules; `promtool test rules` → all lit cases
**and** not-lit pass (20 new cases, including label regression child pre-0 and
fast restart); `scripts/drill-alerts.sh` is now reading **four** metric
declaration sources (`metrics.ts`, two `metrics.go`, `metrics.rs`) and reject
rules that reference undeclared metrics. On this machine: all four jobs `up`
(`9464`/`9465`/`9466`/`9467`), the active Alertmanager in Prometheus, and proven
end-to-end notification (incoming test alert, here is `resolved`).

**Documentation.** `docs/10` §10.12 (metric table two new exporters + entire
notification subsection), `docs/23` §23.2 (metrics sidecar), `server/kt-query/README.md`
(env + metrics), `ops/systemd/README.md` (verify + symptoms), `docs/25`, `AGENTS.md`,
`~/nyx-selfhost/README.md` §6c.

**Honest leftovers.** `nyx_kt_snapshot_remote_latest_timestamp_seconds` still
empty on this machine (not a single archive on R2 yet — the upload path is
configured, cron 03:30 hasn't run since), so
`NyxKtSnapshotNotUploaded` is on and that's **correct**; it disappeared after one
successful upload cycle.

## 🔁 Identity key rotation is now written in KT logs — "log loads old key" loophole closed (2026-10-17)

Previous WS-A remainder: three paths overwrite `Device.publicKey` **no** log entries
(`POST /keys/prekey-bundle`, `PUT /users/me/keys`, re-sync key
`POST /auth/login`). As a result, after a valid rotation, the log still contains the key
OLD: peer verifies bundle → verdict `mismatch` (present key ≠ log key)
→ `peerIdentityTrust` saves it as `ktMismatch` + `pendingKey` → gate
send closes until the user receives a "key change" which is actually a regular rotation.

**Why can't it be fixed unilaterally on the server.** Search key log =
`0x75 || Argon2id(raw)`, while what is stored in the DB is the identifier
ter-pepper (`pepperedIdentifier`) which cannot be reversed without pepper. So
the server **cannot** derive the search key itself — the raw value must
comes from the client, and that is precisely what makes ownership verification mandatory.

**Server — `server/src/utils/ktIdentityLog.ts` (new).** `publishIdentityKeyChange`
write rotation entries with explicit rules:

- **Ownership verified:** `identifierLookupCandidates(submitted)` should load
  `User.usernameHash` caller. Without this, anyone who is already logged in can
  write entry to search key **other account** (log = public space, vector
  poisoning). Rejected → `nyx_kt_writes_total{result="identifier_mismatch"}`.
- **Rotation filter:** `identityKeysChanged` compares before vs. after material
  after — re-upload the same bundle (auto-heal, normal login) does not write
  entry. Old dedupe is not enough (it is 10 minutes old).
- **Fail-visible, never holds response:** fire-and-forget (`void`) in
  all three paths, and the reason for the failure can be distinguished — `no_identifier` (old client
  did not attach identifier), `invalid` (incomplete required key),
  `identifier_mismatch`, `ok`.
- **Flow labels, not magic numbers:** `KT_KEY_VERSION_REGISTRATION` / `_RECOVERY` /
  `_ROTATION` replaces the literals `keyVersion: 1`/`2` in `routes/auth.ts`. Frozen fixed
  log value format (`docs/32`); the only thing that changes naming constant.
- Path that **deliberately** does not write logs: B2B iframe dummy device
  (`routes/engine.ts`) — tenant account, dummy key, no Argon2id identifier.

**Client — sealed identifier, scoped per user.** `keyStorage` saves
raw identifier as envelope `ENC1:` (masterSeed) with slots per user
(`nyx_kt_identifier:<userId>`), filled in when logging in & registering, discarded when logging out,
**not** dumped when `lockApp` (locked vault just makes the read fail).
`setupAndUploadPreKeyBundle` attaches `usernameHash` to the body bundle only
if the value is present — the old/locked client keeps running, the server records it
`no_identifier`.

**Verify.** `server/tests/ktIdentityLog.test.ts` (new, 8 tests): ownership
identifier (deny + metric), value actually written (keyVersion rotation,
key matched, public material only), `no_identifier`, incomplete key,
no-op without `KT_SERVER_URL`, filter `identityKeysChanged`, and source guard
all three paths. Old guard updated to label constants. Web:
`src/lib/__tests__/ktIdentifierStorage.test.ts` (7 test) — sealed storage
(not plaintext), scoping between accounts, clear only the slot itself, and wiring store
(`login`/`register` save, `logout` clear, body bundle attach).
Suite: **server 445 test (444 lulus, 1 live opt-in skip)**, **web 684 test lulus**,
`tsc --noEmit` is clean in both packages.

**Frankly recorded minor incidents — and their causes + endings.** Test live
First, for the rotation path, use gate `skip: !process.env.KT_SERVER_URL`. Gates
it looks right but wrong in this repo: `server/.env` **always** populates
`KT_SERVER_URL`, and `src/config.ts` (`import 'dotenv/config'`) load it so
a module pulls `atRestSecrets` — so that when the full suite is run,
The "live" test actually runs and **writes two test entries to the self-host log**
(`127.0.0.1:8081`, `nyx-kt-query`). KT logs are append-only, so that entry cannot be
deleted. Impact: two *orphan* entries in the tree (search key random 32 bytes, key
dummy 0x77/0x22/0x33, `keyVersion` rotation, today's bucket) — does not designate an account
anywhere, so it doesn't change anyone's verification verdict; which only increases
tree size (+2) and its presence in the snapshot/auditor. The fix: gate
be **explicit opt-in** (`NYX_KT_LIVE_WRITE=1` + `KT_SERVER_URL`) for
both live tests, plus guard `guard: live writing is opt-in only explicit` which fails the suite if anyone returns it to the old gate.
Re-verify: full suite skips both (445 passes, 2 skips, 0 fails) and
its live path passes when explicitly requested to the isolated instance
(`127.0.0.1:18081`).

**Remainder not covered:** rotation comparator is row `Device`, no
log entry. Rotations that occurred before this change (log contains old keys,
`Device` loading new key) is not synchronized by the next upload that sends
same key; New logs are correct when the key changes again or through recovery.
Fixed it = read the log entry on the server side before writing (decision
separately, note `docs/32` §32.7 point 2).

**Updated:** `docs/30` (§30.5 point 2 + status block + WS-A line), `docs/32`
(§32.7 point 2 + metric table), `docs/34` residual point 3, `docs/11` (§11.1 gate
live + §11.4), `docs/12` (field `usernameHash?` on two endpoints).

## 🔐 WS-A verification: KT log writer was shown to write — and the remaining "keyVersion constant" was found to be twice as large (2026-10-17)

The WS-A line `docs/30` records a single remainder: *`keyVersion` is still a flow constant*.
Two things are checked: (1) whether the writer is actually installed & working, and
(2) what the remainder means for detection. The result: the author is **proven** to work, and
the rest is **two-sided** — the second is more impactful than what is written.

**Proof that the author is walking (not a document claim).** `keyTransparency.test.ts`
11 tests passed (10 walks + 1 live opt-in), including **one real write** to
isolated Go binary `key-transparency-server`
(`127.0.0.1:18081`, LevelDB itself on `/tmp` — self-hosted logs not touched):
tree size increases after `Update`. An old find that still applies: servers
rejects `consistency = nil`, so that field is always sent (can be empty).

**New guard 1 — two-site wiring.** No test to maintain *shape* call at
`routes/auth.ts`. Now locked: exactly **two** writing sites (`keyVersion: 1`
registration, `keyVersion: 2` recovery), both fire-and-forget (`void`, not
`await`), both are **after** the nearest DB post (nested create in registration,
`prisma.$transaction` in recovery) and **before** response, and daily bucket timing
precision (`Math.floor(dayBucket()/86_400_000)`) — no seconds/milliseconds which
will leak registration hours to the public log.

**New Guard 2 — invariant key writer path list.** Scan throughout
`server/src` finds **five** places with the writing pattern `publicKey: Buffer.from(…)`:
`routes/auth.ts` (2 sites written above), **`routes/keys.ts`
(`POST /keys/prekey-bundle`)**, **`routes/users.ts` (`PUT /users/me/keys`)**, and
**`routes/engine.ts`** (B2B iframe dummy device) — all three **do not write logs**;
the rest is `network/realtimeHandlers.ts` (search `where: { publicKey: … }`, not
writing). Test locks that list, so the new author path or the path that
starting to write a log will fail the test and force the document to be updated.

**Why the second side is important.** After key rotation through one of the three
previous path, the log still contains the OLD key: the peer that verified the bundle
got verdict `mismatch` (present key ≠ log key), `peerIdentityTrust`
save it as `ktMismatch` + `pendingKey`, and the send gate closes until
the user accepts it — even though what is happening is a legitimate rotation. The server can't
fixed it myself: stored in the DB is the ter-pepper identifier,
while the search key log requires 32 bytes of raw Argon2id, so the client must
send it with the upload bundle.

**What is actually NOT affected: key change detection.** `ktMonitoring`
uses `MonitoringData.greatest_version()`, namely the `PrefixProof.counter` tree
prefix KT (increases on **every** write, regardless of byte content `keyVersion` NYX) —
verified in vendored code: `vendor/signal/libsignal-keytrans/src/lib.rs:385`,
`verify.rs:982`, and proto `transparency.PrefixProof.counter`. So this residual
not a detection hole, but a *author's completeness* hole.

**Updated:** `docs/30` (§30.5 point 2 + WS-A line), `docs/32` §32.7 point 2,
`docs/34` residual point 3, `docs/11` §11.4. **Unchanged:** `server/src` —
This verification does not touch the crypto/write path.

## 🧬 WS-D Verification: the three “Remaining” SPQR prerequisites are covered — and now there's a keeper (2026-10-17)

M8 line `docs/30` still records four "Remaining" for WS-D (*new wire version in
DR header + ack + negotiation/state module call from message path + verification
E2E*). `docs/33` §33.7/§33.10 records all three landed 2026-10-14. The truth:
all three **have indeed been called message lines** — and the only proof is
there all along was E2E `web/e2e/spqr.spec.ts`, which **couldn't run**
on this machine.

**Finding 1 — E2E cannot be run on this machine, and it doesn't matter
service.** Postgres accepts the connection and Redis answers `PONG`, but
`web/e2e/global.setup.ts` → `server/scripts/reset-test-env.ts` stops on its own
with `DANGER: Attempted to wipe database in non-local/production environment!`
(exit 1) because `server/.env` on this machine is `NODE_ENV=production`. That guardrail
**true** (should not be bypassed by changing `.env`), so the entire suite
Playwrights — including two SPQR specs — are impossible to run here. The result is a claim
"message path integration" only relies on E2E results 2026-10-14.

**Finding 2 — no workable guard for those three.** Wire v2,
`ackV`, and the op worker call is only tested via a single module unit test
(`spqrWire`/`spqrNegotiation`/`spqrState`/`spqrSession`) — none of them touch
composition, and there is nothing to maintain the **order** of the calls in `utils/crypto.ts`
(The v2 header must be parsed before the v1 state machine; without it a v2 message can
read as v1).

**Fixed (without touching frozen crypto lines).** New test
`web/src/lib/__tests__/spqrMessagePath.test.ts` — **8 tests**, real module + real WASM
+ real libsodium:

1. **Behavior:** v1 first (peer has not declared; wire is really v1) → peer
   writes `ackV: 2` in sealed payload → next delivery v2
   (`{v:2,b:[…]}`, without `kemPk`/`n`/`pn`) → peer **opens the plaintext**
   (braid + real XChaCha20) → goes both ways. Rollback: rollback decision
   v1 with `preservedVersion: 'v2'`, braid state maintained, and order v2
   from peers remains readable. Decision v2 no root braid → fixed wire v1
   (fallback), the v2 experiment is repeated in the next message.
2. **Source guard:** locks import of negotiation/wire/state module in `utils/crypto.ts`,
   sequence `parseSpqrHeader` **before** `worker_dr_ratchet_decrypt` and before
skipped-key check, two places `extractVersionDeclaration` →
`peerAckRatchetVersion`, `saveSpqrState` sent & received, `deleteSpqrState`
   on new session, `flushSpqrState`, guard fail-closed "session without state braid",
   third op worker (`spqr_ratchet_init/encrypt/decrypt`) + its proxy, and parity
   padding/AEAD v2 with v1 (8 KB + nonce 24 B + XChaCha20-Poly1305).

**Document correction (drift discovered when comparing claim to code):**
`spqrNegotiation.test.ts` is not 9 tests (`docs/33` §33.9) or 18 (§33.10), but **21**
(4 `advertisedCapabilities`, 5 `resolveRatchetVersion`, 2 `planRatchetRollback`, 7
`resolveOutboundRatchetVersion`, 3 kill switch runtime); §33.9 still writes
`SPQR_INTEGRATION_ENABLED = false` even though the value is `true`; and the M8 line
`docs/30` still lists "Remaining" as completed.

Verification executed: `bash scripts/check-wasm-artifacts.sh` exit 0
(`spqr.wasm` 518.522 B + `keytrans.wasm` 299.670 B, hash cocok manifest);
SPQR suite + capabilities + `drProtocol` **98/98 pass on 7 files**;
`spqrMessagePath.test.ts` **8/8**; web `npx tsc --noEmit` **0**.

**Honest limits:** E2E `spqr.spec.ts` (including rollback of two real clients) **no
executed** in this verification — blocked by guardrail `NODE_ENV` above.
This new test maintains the call chain that E2E proves, not replaces it.

## 🔗 WS-I Verification: link `/u/<hashId>` has no manufacturer & cannot be scanned (2026-10-16)

Gate `docs/30` §30.13 sounds complete (route `/u/:hashId` exists, validate
the same form as the server), but checked from the **user** side the features are not
can be used at all:

**Finding 1 — nothing generated the link.** `ShareProfileModal` still
builds `/connect?u=<hashId>&i=<userId>&p=<encrypted profile>`: the raw userId
circulates in the QR/link, and because there is no other code to write
`/u/`, the WS-I page can only be opened by people who type their own hashId.

**Finding 2 — QR scanner rejects it.** `ScanQRModal` only accepts links
in the form of `/connect?u=…`, so the QR contains `/u/<hashId>` (the exact form
to WS-I) is ignored without a message.

**Fixed.** `ShareProfileModal` uses `buildUsernameLink` from
`utils/usernameLink.ts`: QR and copy button now point to the **same** URL
(`/u/<hashId>`), only contains hashId; hashId has no valid form making no capital
render (previously `buildUsernameLink` could throw while rendering). Consumer side:
The new `parseProfileShareLink()` becomes **one** parser for two forms —
`/u/<hashId>` is validated with the same rules as the server, and
`/connect?u=…&i=…&p=…` is forwarded **as is** so that the QR is already circulating
not dead. `ScanQRModal` uses that parser, so the old scanning behavior doesn't
changed (host intentionally not pegged: self-hosted deployment uses own domain,
and only hashId is passed).

No changes to server contract: `/api/users/search` remains matching
**exactly** (`identifierLookupCandidates`, no prefix), under `generalLimiter`
and must be authenticated — so the “no enumeration” claim remains as it was.

Verification: web `npx tsc --noEmit` 0, `pnpm --filter nyx-web run build` exit 0,
`vitest` **669/669 (78 files)**; new test: `usernameLink.test.ts` (+8, incl
roundtrip `buildUsernameLink` → `parseProfileShareLink`),
`shareProfileModal.test.tsx` (3: QR only hashId, copy button = QR, invalid hash
= no QR) and `scanQrModal.test.tsx` (4: short link received + camera stopped,
64 hex accepted, old QR intact, non-NYX/damaged segments ignored). **Honest remainder:**
no real E2E camera/`/connect` — Playwright suite needs Postgres + Redis
locale which is not yet available on this machine.

## 🕵️ WS-H verification: client address still stored in Redis key (2026-10-16)

Gate `docs/30` §30.12 demands two things that are easy to claim without being tested: the 100th account
of one ASN in an hour on hold, and a "no IP in DB/Redis" audit.
The first part is indeed correct (guard burst + attestation, tested as
behavior). The second part **failed**: two places stored the client proxy in Redis.

**Finding 1 — key rate-limit contains raw addresses.** All three API limiters use
`ipKeyGenerator(cfAwareClientIp(req))` as key, and `RedisStore` writes
`rl:general:<ip>` / `rl:auth:<ip>` / `rl:upload:<ip>` with TTL 15 minutes–1 hour.
This means that the Redis snapshot (or `MONITOR`/AOF) contains a list of client addresses along with
history — exactly what audit criteria prohibits and is contrary to
This repo method already handles the userId in the key (`identityTag`).

**Finding 2 — PoW counter uses a hash without a key.** `/pow/challenge` forms
key from `blake2b(primaryId)` **without key**, cut into 16 hexes
(`pow:user|inst|fp|ip`). For low entropy identities it is not
protection: IPv4 space is only 2^32, so snapshot holders can enumerate
the entire space and matches its hash. The same reason is already written in
`utils/atRestSecrets.ts` ("hash WITHOUT key = enumerable") — that rule
now used consistently in Redis keys.

**Fix.** `clientIpTag()` (`utils/clientIp.ts`) = HMAC pepper over address which **is**
normalized `ipKeyGenerator` (default IPv6 normalization remains used), installed on
all three limiters + non-API limiter; `powRateKey()` (`utils/powIdentity.ts`) = HMAC
pepper domain-separated, used `/pow/challenge`. The restriction semantics have not
changed (same client → same tag → counter equal); operators can still count tags from
peppers if necessary search for a single address. Intentional consequence: key shape
changes → counter stopped using it for a long time (TTL is short, so it's normal).

**Ops reference correction.** Alert `NyxAbuseGuardDisabled` tells operators to read
"full checklist in docs/10 §10.13" — §10.13 is KT cleanup & snapshot.
WS-H checklist is now in **§10.16** (stepping on: `shadow` for
measure → fill `ASN_DB_FILE` → `on`; rollback; list of keys that are not allowed
back to raw IP), and the alert + boot alert reference is redirected to it.

**Two legacy server suite failures were also closed — both "test
machine-dependent `.env`", not product behavior:** `atRestSecrets` asserts
dev-fallback branch even though `.env` on this machine is `NODE_ENV=production` (now
mode-aware: production must fail-closed), and `ktSnapshot` expects
`KT_SNAPSHOT_DIR` is empty even though `.env` self-host filled it (now the env is cleaned
during the test). Machines with pre-filled production `.env` **cannot**
get a green server suite.

Verification: server `tsc --noEmit` 0, `pnpm --filter nyx-server run test`
**434/435 lulus (1 skip = live KT opt-in), exit 0** (+5 test: `ipKey` 3,
`powIdentity` 2).

## 🧪 WS-F gate verification: two precision time columns still leaking in IndexedDB (2026-10-16)

Reverification of `docs/30` §30.10 found that the claim “remaining plaintext only
primary key and index bucket" are incomplete — and the gate itself
("IndexedDB inspection shows no activity patterns: number of messages per day,
**hour**, group/1:1") doesn't have any automatic proofs at all, just checks
per column tested.

**Finding.** `Message.sentAt` (ms precision per message, written `upsertMessages` and
read `parseRecordsToMessages`) and `pqDrSessionsV2.lastActivity` (ms per session
PQ-DR) is still plaintext. Both are read in raw rows, so "hours" per message —
exactly what gate requires to be lost — it can still be recovered from the browser profile
which was stolen, even though `createdAt` has been moved to the sealed layer. That precise timing
it doesn't need to be on disk: it is only used in memory for display and tie-breaking
ordering.

**Repair** follows existing `seq`/`expiresAt` pattern (seal in place,
without changing the wire format): writer seals (`upsertMessages`, `savePqDrSession`),
migration unlock closes the old line (`sealLegacyStructFields` + new loop in
`migrateAtRestSealing`), readers open (`openLocalNumber`) — including
`getPqDrSession`, which now selects the most recent session via the **open** value,
not string reduction. The old lines in the form of plaintext numbers are still readable, so
Existing user devices do not need to be reset.

**Proof (not assumption).** New raw row scanner in
`web/src/lib/__tests__/dexieMigration.test.ts` (`findActivityLeaks`) sweeps
**all Dexie tables** over **realIndexedDB + real Dexie** and rejects:
ISO non-bucket, epoch-ms non-bucket, boolean `isGroup`/`isDeletedLocal`/`isViewOnce`,
as well as a column that should be `ENC1:` but is still plaintext. There is a **negative control**
(artificial leak row → ≥5 findings) so “clean” cannot mean “scanner
blind", and the redacted dump is printed for manual inspection. Other gates too
measured: the message sequence is identical after **reload** and after **wipe + restore
raw archive** (pre-v9 lines, then `normalizeOrderIndex`), search **10k messages = 3.98–4.03 ms/query**
(warm), 3.4–4.3 ms (cold) — gate < 100 ms.

**Honest limits.** What remains legible is the granularity of **15 minute buckets** and
number of rows per bucket/conversation (inherent to the message store, and already
published on server `docs/28` B3/B4), plus `offlineQueue.timestamp` which
is the index column `orderBy('timestamp')` in the temporary send queue. Gates
the correct one is "no precision under the bucket", not "zero activity patterns".

Verification: web `tsc` 0, `vitest` **654/654 (76 files)** — 17 of them
`dexieMigration` (11 old + 6 new), build web exit 0.

## 🔐 Backup path `.nyxbak` finally connected from UI (2026-10-16)

WS-C was marked complete until phase 5, but end-to-end verification found
three connections with no callers yet. All three are closed here.

**1. There is no way to create file `.nyxbak`.** `startBackupFileDownload` has
zero caller: archive only born from QR flow (`MigrationSendPage`, random key
which is sealed to the recipient), so that `BackupRestoreModal` — which opens the archive
with a recovery phrase derived key — never owns the source file. Module
Phase 3 transport is complete but not affordable. Now there is
`BackupExportModal` (“Encrypted Backup (.nyxbak)” button) which retrieves the recovery
phrase (auto-unlock key or password prompt), create a 16 byte random salt,
derive key with `deriveBackupKey`, build archive with same salt
(so it's saved in the header), then downloads the bytes. Phrase normalization
(`normalizeBackupPhrase`) uses the export and restore paths at the same time, so no
there are two rules that can be deviated from.

**2. Cloud path R2 is never called.** `uploadBackupToCloud`,
`downloadCloudBackup`, and `deleteCloudBackup` are all zero callers: none
no way to upload, no way to take it back, and — most importantly —
`executeLocalWipe` never deletes the backup object, so the object is opaque in
R2 **survives** the wipe even though the HttpOnly cookie has been turned off. Now upload
opt-in from export modal, “Fetch from cloud” button in restore modal
(`download-url` + 404 as a “no backup” signal), and delete the object in
`executeLocalWipe` **before** `/api/auth/logout-all` — DELETE endpoint required
live sessions, so the order is tested as a contract, not left to chance.
The same hole is closed in the server: `DELETE /api/users/me` is now in
delete backup objects. The key intentionally doesn't contain the userId, so it's a filter
prefix-based attachment `${userId}-` can never sweep it — without
that explicit step, the encrypted copy remains in R2 after the account
deleted.

**3. Shared type contracts are misleading.** `packages/shared/src/socket.ts` still
typing `migration:chunk` as `chunk: ArrayBuffer` in both directions,
while the client sends/reads the base64url (transport serializes the payload
with JSON, so raw `ArrayBuffer` becomes `{}`). The client uses the event map
itself so the compiler never catches that difference — dead types are
misleading is now aligned. Old entry `migration:chunk/start/ack` in
`KNOWN_WT_ONLY` (`gatewayParity.test.ts`) is also deleted because the WSS gateway is already there
pass it on; The list is only useful if the contents really don't have a route.

Verification: web `tsc` 0, server `tsc` 0, `vitest` **647/647** (76 files, incl.
4 modal export tests + 2 wipe sequence tests), `gatewayParity` 10/10 and shared
clean rebuild. Two failures in the server suite (`atRestSecrets`, `ktSnapshot`) exist
before this change and only needed env (`NYX_AT_REST_PEPPER` / `KT_SNAPSHOT_DIR`).

## 🔀 Ratchet v2 is finally used on the WSS track too (2026-10-16)

Ratchet line v2 (braid SPQR) has been landed for a long time, but it has one condition
making it practically never turn on: the relay must advertise the capability
`spqr-ratchet`. That capability **only** comes from the WebTransport sidecar (HELLO
bidi) — while clients on networks that block QUIC use **WSS**, and on
There are no negotiations there at all. The result is always `negotiatedCapabilities`
blank in WSS path and `resolveOutboundRatchetVersion` never selects v2,
even though **both peers have mutually stated that they are capable of in-band** (`ackV` in the payload
sealed, AEAD authentication). Features that have been completed are no longer used by
in fact the majority of users.

**The improvement is not adding features, but rather closing the second path.** WSS Gateway
now negotiates capabilities with rules identical to the HELLO sidecar:
client advertises its listing at `handshake.auth.capabilities`, gateway replies
event `capabilities` contains an intersection with `SERVER_CAPABILITIES`, and a boundary
parse it one shared implementation in `packages/shared`
(`sanitizeCapabilityList`, used **also** by the HELLO parser — two limits that
recopied sooner or later diverges). The client closes both paths via one
function (`finishCapabilityNegotiation`) so that there are no two logical "when
negotiations are complete."

What **hasn't** changed, and on purpose: old clients that don't send anything remain
legacy (empty list, connection never fails due to malformed fields); reply
only sent to clients who advertise (old clients don't know about new events
this); fixed slices count on both sides; and proof of peer capability remains in-band
— the relay is never authorized to determine the version.

The rollout is now measured: `nyx_wss_capability_total{capability}` (`none` = client
advertise something unknown gateway), so "how many clients can
v2" is no longer guessed from taste. Verification: 5 new test servers (input form
network, slice, metric trace), test client wiring locked to this new path,
and the current E2E spec `web/e2e/spqr.spec.ts` **runs without WebTransport**
(normal project `chromium`) — v2 envelope on server is proven in WSS path, temporary
project `chrome` continues to prove it on the WT track.

## 📈 KT auditor: from black box to measurable — exporter, 8 rules, dashboard (2026-10-16)

Third party auditor (`server/kt-query/cmd/nyx-kt-auditor`, port of auditor
Signal reference) already signed tree head — running log **mode 3** —
but to this day the only trace of it is in the journal. It failed because
it's **not visible until it's too late**: without a new signature, the log remains
serve the proof (healthy application, no errors in the client), and then fail
is client verification after the head auditor has passed the 7 day upstream limit.

**Exporter loopback auditor (`cmd/nyx-kt-auditor/metrics.go`, `127.0.0.1:9466`).**
Ten new dependency-free metrics, with the same privacy rules as
server side (`metrics.ts`): mandatory declaration first, enum only labels, values
labels in the form UUID/hex-long/base64url/IP/email **rejected** and the count
expose at `nyx_kt_auditor_metrics_rejected_total`. Which makes an external inspection
maybe: `head_sends_total{result}` (submission rejected vs accepted),
`rounds_total{result}` (`inconsistent` = security event),
`tree_size` vs `head_tree_size` (unsigned work), and
`uptime_seconds`.

**8 alert rules** (`ops/prometheus/alerts.yml`, group `nyx-kt-auditor`) which
separate failure classes according to their actions. Drill discovered two obvious defects
both of which make the rule practically dead:

1. `…HeadStale` uses `absent(last_head)` without process life guard — head
   first it does wait for the signature beat (≤1 hour), so that rule **fires
   30 minutes after each restart**. Closes with `nyx_kt_auditor_uptime_seconds`
   (10th metric, which also prevents “new processes” from being considered “never
   signed").
2. First-class pair gap: processes that restart continuously are always old
   young, so the above age guard actually blinded him. Rule `…Restarting`
   closing it with two signals — `changes(up[1h]) > 2` (visible restart
   die in scrape) **or** `resets(nyx_kt_auditor_uptime_seconds[1h]) > 1`
   (restarts faster than one scrape beat) — and the threshold is intentionally not
   turns on at one restart per hour (deploy), so that alarms are not ignored.

**Dashboard.** New line in `ops/grafana/dashboards/nyx-overview.json`: auditor life,
tree head life **and** process life, auditor identity label keeper, tree position
(verified vs accepted heads), write/read KT logs, audit loop + head per result,
snapshot, and write age of last successful KT. Threshold on the panel deliberately
identical to the alert threshold.

**Drill.** `promtool test rules` now has a **no-light** case for
both of the above defects (headless young process; one restart per hour), and ply
metric contract `scripts/drill-alerts.sh` reads the declaration from `metrics.ts`
**and** `metrics.go` auditor. Total 23 rules, all have drill cases.

**Harness (self-hosted without root).** Fully tested rootless usage: Prometheus
3.15 in `~/nyx-selfhost/prometheus` (`conf/` = copy of `ops/prometheus`, units
`systemd --user`), Grafana 13.2 on `~/nyx-selfhost/grafana` (`conf/custom.ini`
loopback **:3001** because :3000 is used by nginx, datasource uid `prometheus` +
NYX dashboard **provisioned from file**, so no manual import). Verify
not a "live process": scrape `up{job="nyx-kt-auditor"} == 1`, sample
`nyx_kt_auditor_*` is real, 23 rules load without errors, and Grafana answers
`Successfully queried the Prometheus API`. The limit is noted: exporter
`node`/`postgres`/`redis` is not yet installed on the dev machine (three jobs `up == 0`), and
without Alertmanager the lit rules are only visible in the Prometheus UI.

## 🔒 3.0.0 — Comprehensive review: provenance artifacts, previously silent failures, destructive endpoints (2026-10-15)

This release concludes the findings of the external review + internal review of the entire range
since `2.7.0`. **breaking** changes (legacy purge, new DB columns, artifacts
WASM rebuilt) has been included since the previous series; This entry closes
loopholes that make it unbelievable and difficult to operate.

### WASM artifacts: from "present and substantial" to proven source (R1)

Previously guard only checked for `.wasm` **exists, ≥100 KB, and tracked**; no
there is a single check that links that binary to `vendor/signal/*`.
Two trials determined the fix, and both are noted because they are easily forgotten:

1. build as is → hash **different between directories** (rustc embeds absolute paths);
2. after all paths are remapped to fixed prefix → **still different** (51fa0767… vs
c1f2c58f…). A per-section comparison shows `type/table/memory/data` is identical
but `func/code/elem/name` is different: cargo derives *hash units* from **package
id**, and the package id path-dependency contains the absolute path → Rust symbol
disambiguator changed → link order changed.

Therefore: `scripts/wasm-repro-build.sh` (build in **canonical root**, `--update`
write `packages/wasm-artifacts.json`, `--verify` compare hashes),
`rust-toolchain.toml` pinned to 1.95.0 in both packages, remap path in `build.sh`,
`check-wasm-artifacts.sh` now verifies **hash** (not just size), and
**CI job `wasm` rebuilds from `vendor/` then compares hashes**.
Proved: build from checkout `/home/ken/nyx-chat` and from another checkout
(`/tmp/other-checkout`) produces the same hash as manifest.
The old excuse "CI could not rebuild" is removed from `NOTICE`, `CONTRIBUTING`,
and order the script.

### The previously silent drop is now visible (R2)

Sender-key distribution envelope v0/v1 is ignored with just `console.warn` —
users lose group messages without any actionable symptoms. Now
the failure appears as a **system message in conversation + toast + dynamic
island** (once per conversation per session, i18n in 4 languages).

The other two paths close the rest, because "visible in UI" alone doesn't help
clients whose bundles are out of date:

1. **Service worker forces one reload per tab per session** when SW is new
   take over. `skipWaiting()` + `clientsClaim()` has made the new SW active
   immediately, but the page keeps running the OLD bundle until reloaded —
   that's what makes pre-3.0.0 clients survive for days. Marker
   `sessionStorage` (not a module variable) prevents chain reloading.
2. **Client version gateway on server** (`utils/clientVersion.ts` +
`middleware/clientVersion.ts`): client sends `x-nyx-client-version` in every REST
request (including uploads), and if `MIN_CLIENT_VERSION` is set, older client rejected
**`426 CLIENT_TOO_OLD`** with can message actionable (sedentary toast, i18n 4 languages)
+ metrics `nyx_client_version_rejected_total{result="too-old"}`. The gate **dead when
env is empty**, and requests **without** version headers always pass — all clients those
released before 3.0.0 don't send that header, so rejecting it is meaningless turning off
the existing user base. The order of raising them is in `docs/10` §10.14.

### Account recovery now actually generates KT log entries (new internal finding)

Recovery swaps identity keys — an event that should instead be visible in the logs —
but the search key log is `0x75 || Argon2id(username)` while the page
recovery sends **peppered ID hash (64 hex)**; the server has no way
lowers it, so the entry is **skipped**. The recovery page now normalizes
input (`resolveRecoveryIdentifierInput`): ID hash sent as is, username
Argon2id hashes first — so the lookup remains correct **and** the KT entry can
written. Rejection of the ter-pepper form is now counted separately as
`nyx_kt_writes_total{result="unsupported_identifier"}` so that it happens
visible on the dashboard, and labels/placeholders are clarified in 4 languages.

### `/api/admin/cleanup` is no longer kept an open secret (R6)

Since that endpoint completely deletes rows (including dormant accounts), the
policy is moved to pure function with test (`utils/adminCleanupAuth.ts`) and
hardened: `ADMIN_CLEANUP_SECRET` (fallback `CHAT_SECRET`), allow-list IP
optional, rate limit 5/hour per IP, plus metric `nyx_admin_cleanup_total{result}`
(`ok`/`partial`/`error`/`forbidden`/`rate_limited`) — **rejected** call visible,
not silent. Both new envs are documented in the template (`.env.example` +
`server/.env.example`, with test holding) so that the operator did not quietly
fall to `CHAT_SECRET`.

### `seq` SYSTEM message always in one transaction (R7)

`reserveMessageSeq(...).catch(() => 0)` can write `seq: 0` (sentinel "line legacy") so that
the SYSTEM message jumps to the beginning of the history, and failure after reservation
leaves hole `seq`. GROUP_KEY & METADATA_UPDATED now reserve+create in one transaction —
never write a lie sequence.

### The OFF anti-abuse guard now sounds (R11)

Gauge `nyx_abuse_guard_enabled{guard}` is set at boot time, alert rule
`NyxAbuseGuardDisabled` added **along with its drill case**, and warnings
boot calls unset guard/secret (`utils/startupSignals.ts`, pure &
tested). `docs/10` updated: post-deploy checklist + env tables + safeguards
endpoint cleanup.

### ESLint removed completely — oxlint the only linter (2026-10-15)

ESLint can never be run on this repo (`typescript-eslint` refuses
TypeScript 7), so there have always been **two sources of truth**: written rules
in `eslint.config.js` which never executes, and `oxlint` which actually does
resist regression. Now the second one becomes the only one:

- all three `eslint.config.js` (`web`, `server`, `marketing`) are removed;
- **20 devDependency** eslint/* removed (`eslint`, `@eslint/js`,
  `typescript-eslint`, `@typescript-eslint/*`, plugin react/astro/import/n/promise,
`astro-eslint-parser`, `globals`) → `pnpm-lock.yaml` −1365 lines, 124 packages
  missing from `node_modules`, `pnpm install --frozen-lockfile` remains clean;
- the old `eslint-disable` directive was replaced: the one still holding something was moved
  to the syntax `// oxlint-disable-next-line <rule>` **right above the line of code**,
the dead ones are deleted and replaced with regular comments.

Findings that make this cleaning not cosmetic: in
`server/src/utils/logger.ts` there are TWO nested directives (`oxlint-` above
comment, `eslint-` above code). Which holds `no-control-regex` actually
only the second — while the first directive is recorded by oxlint as *unused*,
so deleting "no longer necessary" without checking precisely will
turning on error. Now there is only one directive left, in the correct position, with
comment explaining the trap. The remainder of the dead directive is checked with
`npx oxlint src --report-unused-disable-directives` (now 0 on all plans).

The results are verified: `pnpm run lint` remains **0 errors** with the number of findings
identical before/after (2/3/49/194 warnings per package) — so there are no rules
which disappeared with ESLint.

### Documents that deviate from the code

`README` (lint: oxlint **blocking**, not non-blocking ESLint), `CONTRIBUTING`
(ESLint v10 → oxlint; "build-time path dependency"/"CI cannot rebuild" →
vendored + hash verified), `docs/02` §2.5 ("non-blocking lint, do not
fix lint error" → oxlint blocking), `docs/10` §10.2 (job `lint` in CI table),
`docs/29` §7.4 + roadmap (lint declared complete), `docs/README`,
`docs/25`, `GEMINI.md`, `.github/PULL_REQUEST_TEMPLATE.md`,
`docs/04` §4.6 ("v1/v0 remains readable" → indeed rejected), nuances of "frozen header vs
additive payload" (`ackV`/`ktG`/`ackKem`), `docs/30` §30.19 (document reference
never existed), header `spqrNegotiation.ts` (per-delivery decision, no
only when the session is established), and double `/**`. Version upgraded to **3.0.0**
(breaking: legacy purge + new column).

### Which is INTENTIONALLY not closed (kept as is, noted in `docs/28` §28.11)

`R4` (envelope seal without version bytes → no pepper rotation path yet) and `R5`
(candidate "value as is" lookup uses share/restore link). Both
need schema changes **and** clients; doing it halfway is more dangerous
rather than recording them with a clear sequential plan. `R8` (break
`utils/crypto.ts`) is also not done: maintainer rules prohibit splitting the file
crypto, and this utility file is bound to the path being verified.

### Operator step (breaking)

1. Export the old issuer key **before** `prisma db push` (if not already).
2. `prisma db push`; set `NYX_AT_REST_PEPPER` + `GROUP_ISSUER_KEY_PKCS8` on
   `/root/nyx-app/.env` (dev fallback does not apply in production).
3. Set `ADMIN_CLEANUP_SECRET` + `ADMIN_CLEANUP_IP_ALLOWLIST` (optional but
   recommended); enable `ABUSE_REGISTRATION_GUARD=on` after `shadow` if
   not yet — alert `NyxAbuseGuardDisabled` will alert.
4. Make sure the client bundle is updated (hard reload) — pre-v2 clients no longer work
   following the new group key era, and now it shows in the UI.

## 📞 WS-E gate (1): calls actually relay via coturn — 2026-10-15

Gate `docs/30` §30.9 receives “E2E call 1:1 on CI chrome with coturn”. That gate
previously could only be claimed as a plan: no call spec, and
`transport.spec` (which is the only E2E spec running on a real track) yet
never executed because headless Chromium on the dev machine didn't have WebTransport.

**`web/e2e/call.spec.ts` (new)** proves three things in sequence via the track
production, not via mock: (a) `/api/keys/turn` (client `web/src/lib/api.ts`)
returns credentials **coturn** — username `<unixExpiry>:<identityTag>`, tag
identity not userId — and Cloudflare entries are **filtered out** for proof
relay cannot pass through a third party; (b) two `RTCPeerConnection` in the browser
real with `iceTransportPolicy: 'relay'` really connected; (c) partner
selected candidate `relay`↔`relay` from coturn. Real run:
`selected candidate: {localType:relay, remoteType:relay, localAddress:127.0.0.1}`.
Without coturn, spec **skip with written reasons** — not pass via public STUN.

Two bugs on the **test** side were discovered when the spec was first run, both classes
“the measuring instrument is wrong, not the product”:

1. SDP is submitted **before** ICE gathering is complete (spec without trickle ICE is not
   have a signal path for follow-up candidates). SDP without a candidate creates ICE
   stuck at `new` and `getStats` reporting zero pairs — just like coturn
   not working. Now `iceGatheringState === 'complete'` is waiting before
   `setRemoteDescription`. Verified separately with standalone Chrome harness:
   after that fix, pair `relay↔relay` **nominated & succeeded**.
2. `connectionState` is read **after** `close()`, so any failures are reported
   as `caller=closed callee=closed` without any information. Current status
   taken before closing.

**CI `e2e-chrome` runs its own coturn** (`apt-get install coturn` + conf
loopback + `ss -lun | grep :3478` before suite, `TURN_URLS` /
`TURN_STATIC_AUTH_SECRET` in job env). `allow-loopback-peers` is used **only in
runner** because both peers are in the same loopback — production uses the public IP
(note that in the CI comments and in the spec, so no one copies it to
VPS).

**`transport.spec` finally actually executed** (`--project=chrome` + sidecar
real) and pays his debt: his assertion tombstone searches for “message deleted”
while the original tombstone "This message was deleted" (always fails so spec
executed), and `getByText` also matches the **preview in the sidebar** so that the action
next meet two elements and hang. Chat locator is now scoped to
`main` and each action has an explicit timeout.

**Gate latency itself was measured incorrectly (finding).** `expect(endToEndMs).toBeLessThan(8000)`
compares the entire path from click send until the peer bubble is read. On the machine
this figure is dominated by **sender's local crypto** (Argon2 + DR session setup on
worker: measured 1.8–4.5 seconds) and by sidebar row clicks in peer clients — code
the same reported 10.5–17.2 seconds simply because the machine was busy. The first run
really green while proving the separation: **total 7,406 ms = optimistic
3,531 ms + relay/decryption 3,875 ms**. Therefore what is being asserted now is
**relay leg** (optimistic bubble appears → peer bubble is read) with a budget of 8
seconds are kept tight, and the total is only recorded in the log. Lower the budget
(without separating) will make the gate **flaky and remain blind** to regression
transport — two things that both diminish its value.

**`regression.spec` (burner destroy) is flaky because the barrier is on the wrong layer.**
`deleteConversation` deletes rows from UI state **sync**, then waits for delete
in IndexedDB, and the click handler `ChatWindow` doesn't wait for that chain — so
UI lines that have disappeared are not proof that a deletion has been written. Specs is waiting
in the UI, then reload undoes the delete, and the burner row reappears
(failure snapshot shows line `Unknown / No messages yet`). Now
spec waits in **persistence layer** (line `conversations` + message actually
disappeared from Dexie) before reloading — if the deletion was never written,
the barrier itself failed. Proof: pass 2/2 separate run after
repair (previously passed 2 of 4 full run suites).

**`settings.spec` also never actually tested anything:** the budget
60 seconds, while the registration chain alone is 40–70 seconds → spec is always dead in the middle
(`Target page, context or browser has been closed`) and the failure reads like
bug eject. With a realistic budget (180 seconds, same as other specs) plus
`expect.poll` for post-reload redirect, eject now **pass** (1.2 minutes).

**`chat.spec` fails ~1 out of 5 runs because its PoW budget is right at the limit.** After
four other specs were green, the remaining single flop was the last counter in the groove
verification: failure snapshot shows modal still “Mining hash collision…
CPU at 100%” when `toBeVisible({ timeout: 60000 })` runs out, meaning it runs out
time is a **crypto, not a locator or product**. The costs are huge:
`minePoW` is **Argon2id 16 MB per try** (`crypto.worker.ts`) chasing
The hex prefix `floor(difficulty/2)` is zero, and this flow reaches difficulty 6
(registration already uses one challenge, upgrade uses the second challenge →
`min(4 + count, 8)`), so ~16³ ≈ 4096 Argon2id evaluations — tens of seconds with
geometric tail that easily passes 60 seconds. The budgets are now equalized
with **client's own PoW timeout** (300 seconds, `crypto-worker-proxy.minePoW`)
and the global timeout spec is raised **above** that budget (480 seconds), just so
If mining is never finished, the catch is the assertion badge —
not a global timeout whose failure message no longer points to a cause. Test
still fails if badge doesn't appear; the only thing that changes is the budget.

After those four fixes, the entire Chrome suite was green on full run
same: 12 passed, 2 skipped** (the two skips are `spqr.spec` which is indeed env-gated,
not a fake pass). Previous last full run ended `1 failed, 11 passed`.

Residual documentation updated to no longer say “not yet executed”:
`docs/30` §30.9 (WS-E gate fourth state) + §30.20 (new M6 section), `docs/29`,
`docs/10` §10.2, `docs/11` §11.2–§11.4, `AGENTS.md`. The rest of WS-E just needs to operate:
coturn systemd on VPS.

## 🎯 WS-G complete: drilled alerts, scalable load tests, cross-implementation oracles — 2026-10-14

Three WS-G items (`docs/30`) are closed with proofs, not with status notes:

- **WS-G(2) alert drilled.** `ops/prometheus/tests.yml` + `scripts/drill-alerts.sh`
  (4 layers) proves every rule **can light**, not just can
  compiled. The third layer rejects rules that reference metric names that do not
  declared (`metrics.ts`) — the error previously generated a rule
  which **is silent forever without any errors**; the fourth tier rejects the new rules
  who don't have a drill case yet. When first drilled, three rules are released
  labels that do not match expectations (`NyxMetricsExporterDown` adds `job`,
  `NyxSweeperStale`/`NyxKtSnapshotNotUploaded` marks the last sample
  `result="ok"`) — error class visible only by running
  expression over time series. New CI jobs: `alerts` (+real scrape layer on
  `e2e`).
- **WS-G(3) load test executed.** `scripts/load/run-relay-load.sh` + `server/scripts/load-test-user.ts`
setting up a test account/device/conversation idempotently, running **SMOKE 5 VU**
  first, then full load. Measured 500 VU: send p95 **74.4 ms**, fetch p95
  **68,8 ms** (gate < 200 ms), `http_req_failed` **0%**, `nyx_relay_errors` **0%**.
Without the SMOKE step, authentication/CSRF failures seem like a small burden
  (answered quickly without touching DB).
- **WS-G(6) cross-implementation vector.** `tools/dr-oracle/` — Go oracle that
**does not use libsodium at all** (X25519 `x/crypto`, conversion Ed25519→X25519
written by myself, X-Wing `cloudflare/circl`, BLAKE2b keyed, XChaCha20-Poly1305)
closed the hole "NYX implementation agreed error NYX implementation". Bidirectional:
committed vectors verified by web test via **original worker**
(`x3dhOracleVectors.test.ts`), and NYX results submitted return to oracle
(`x3dhOracleInterop.test.ts`, including negative control). The drift gate `go run . -check` keeps the vector from deviating silently; CI jobs `dr-oracle`. **Honest
limit:** sender-key chain/skipped key/`SessionRecord` libsignal is not compared to
oracle (it remains internal), so this is scripted as partial in `docs/29`/`docs/30`,
not "full DR vector".

Proof: `scripts/drill-alerts.sh` exit 0 (14 rules, 14 drill cases, 7 metrics
declared, live exporter 13 metric families), interop 4/4, `-check` identical.

## 📦 Source Signal entered repo: `vendor/` full — 2026-10-14

Previously the Signal code used by NYX only lived as **local checkout outside
the repo**: `packages/*/build.sh` points at `~/signal/...`, `server/kt-query`
uses `replace` to that path, and CI relies on the existing WASM artifact
committed. As a result the clean clone can't build anything it touches
Signal, and there is no way to check "what code is actually used" from
in the repo. Now the source is **completely vendored** (±25 MB) so it's one clone
enough:

- **Rust:** `vendor/signal/spqr` (crate `spqr` v1.6.0, pin `06959b4708f9`,
copied as is including `benches`/`proofs`) and
`vendor/signal/libsignal-keytrans` (pin `e8cc2dddd578`), with manifest
libsignal **materialized** — every `workspace = true` is rewritten into a version
explicit because the crate now stands alone. There is no patch on the code
upstream; behavior change should only come from moving up the pin.
- **Go:** `server/kt-query/vendor/github.com/signalapp/keytransparency` (pin
`30b7a2a40604`), resulting in `go mod vendor`. `go.mod` **no longer loading
`replace`** to local checkout, so `go build/test` goes offline with
`-mod=vendor`.
- **Wrapping also changed:** `packages/spqr-wasm/build.sh` and
`packages/keytrans-wasm/build.sh` now defaults to the vendored source
(`SPQR_CRATE_PATH` / `KEYTRANS_PATH`, aka old `LIBSIGNAL_PATH` still
supported) for “chase the pin” mode; `server/kt-query/build.sh` rejects build without
`vendor/` and only uses `NYX_KT_UPSTREAM` if explicitly requested.
- **`NOTICE` and docs fixed:** "not vendored" claim replaced with
vendoring facts (upstream sources are now distributed → must be in
shared repo `LICENSE`), including `README.md`, `AGENTS.md`, `docs/11` §11.3,
`docs/25` §25.3, `docs/30` §30.1/§30.15/§30.16b/§30.17, `docs/33` §33.2/§33.6,
and comment `.gitignore`.
- **Guard & CI:** `scripts/vendor-signal.sh` (re-vendor from checkout on pin,
reject unmatched commits), `scripts/check-vendor.sh` (manifest exists &
materialized, the pins on `vendor/README.md` match `NOTICE`, `go.mod`
without `replace`, every packet in `modules.txt` is on disk, all tracked),
and a new CI step running that guard plus `go build/vet/test`
`server/kt-query` from vendor (with `setup-go` from `go-version-file`).
- **Proof:** `cargo +nightly test --release --lib` in vendored crate →
**57 passed, 0 failed** (same as checkout pin); `go vet` + `go test`
`server/kt-query` → pass, including builds with `GOPROXY=off`+
`GOMODCACHE` is empty (proof does not touch tissue); 28 web tests
(`spqrRatchet` 10 + `keyTransparency` 18) pass against both WASM
**rebuilt from vendored sources**. sha256 WASM artifact shifts
(46168c12…→62a72c14… spqr; 8f29334e…→3c35c0df… keytrans) because rustc pins
source path metadata — the behavior is verified via the test above, not via
hash.

## 🔐 SPQR complete: v2 lane ratchet coexists with frozen lane — 2026-10-14

WS-D stops at the "wrap + test" boundary because it replaces step `KEMs/KEMr`
change **protocol frozen** (`docs/04`). Now the new line version is there,
selected via peer proof, and proven E2E in Chrome — not a patch on
old format.

- **Wire v2 (new version):** header `{v: 2, b: [frame…]}` (frame braid ~37 B)
  replaces `kemPk`+`ct` 1120 B in line v1; the rest of the path is **identical** (pad 8 KB,
  nonce 24 B, XChaCha20-Poly1305) so that the ciphertext on the wire remains in one form
  and the MK cache for duplicate messages remains valid.
- **Proof from peer before sending:** `ackV: 2` in sealed payload = "ratchet version
  I can open it." The sender only uses v2 after seeing the declaration from
  peer — legacy clients **never** receive headers they can't read.
  Sessions that are already v2 sticky (reconnect/WSS doesn't bring them down), rollback
  returns `preservedVersion: 'v2'` so that the braid state is not deleted.
- **Contiguous state:** DR v1 state is never overwritten; state braid per session
  in line `nyx_spqr_state_v1:*` (sealed `ENC1:`, write in-coalescence 250 ms,
  read from pending queue, flushed when tab is hidden, discarded when
  wipe). The braid root (`spqrAuthKey`/`spqrDirection`) rides on the DR state line
  so that the 506 KiB WASM module remains lazy loaded.
- **Gate deployment on relay:** sidecar advertises `spqr-ratchet`
  (`SERVER_CAPABILITIES`) — deployment level switch; kill switch client:
  `VITE_SPQR_FORCE_V1=1` (build-time) and kill switch **runtime**
  `localStorage['nyx_spqr_force_v1']` (DEV build only, read per submission).
**The switch only stops send + ad, not read path:** refuses to read
  v2 that has been sent will change the operator's action to a loss
  message, even though the state braid was deliberately maintained.
- **Proof:** 13 tests `spqrSession` (real WASM module + fake ratchet for
  keyless loop), 8 tests `spqrWire`, 18 test negotiations, `cargo test` sidecar,
  and E2E Chrome `web/e2e/spqr.spec.ts` which checks the envelope **on the server**
  (`dr.v === 2`, no `b`, no `kemPk`) while ensuring the peer reads the plaintext.
- **Gate §30.8 point 1 is now closed:** internal test crate `spqr` on
checkout pin (`06959b4708f9` = v1.6.0) executed — `cargo +nightly test --release --lib` → **57 passed, 0 failed**, exit 0 (stable fails `E0658`,
  `std::assert_matches`). Because one step `send` crate = one chunk on the wire,
  test chunked it (`v1::test::chaos` 10,000 ticks / `onlineoffline_healing_unidir`
  100,000 ticks) also provides evidence of **loss per chunk** for gate point 2.
- **Rollback is now tested on two real clients** (previously only resolver + ratchet
  false): second test `web/e2e/spqr.spec.ts` forces one client back to v1 in
  middle of v2 session via DEV runtime kill switch. From the envelope on the server: the client
  rolled back **sends v1 again**, peer (v2 session) still reads it, v2 messages from
  peers **remain read** on rolled back clients, and their braid state lines
  still exists (`loadSpqrState` → `v2`).
- **WASM module in precache service worker:** `**/*.wasm` added to
`injectManifest.globPatterns` (`web/vite.config.ts`) so that `spqr-*.wasm` and
`keytrans-*.wasm` is available offline from install (verified on `dist/sw.js`);
PWA installation costs increase by **±0.8 MB** uncompressed.

## 🔐 KT enters bundle path + running monitor loop; SPQR ready-to-connect — 2026-10-14

Three things that were "there but not called" are now called, added
SPQR integration prerequisites. It all adds up **without** changing the frozen format.

### Verify the Key Transparency log in the prekey bundle path

As of today the client only **writes** KT logs; fake key bundle from server
still accepted because the TOFU pin believes anything on first contact.

- `web/src/lib/ktBundleProof.ts` — retrieve proof `/api/keys/kt/*`, verify WASM,
compare key in log with bundle key → verdict (does not throw):
  `confirmed` / `mismatch` / `unverifiable` / `unavailable` / `unknown-subject`.
- `web/src/lib/ktSubject.ts` — **peer username** derived from E2EE profile (RAM
  cache → participant → decrypt `encryptedProfile` conversation → contact).
  Without this, the search key `0x75‖Argon2id(username)` cannot be formed, so
  first verification is impossible to call from the bundle path.
- `web/src/lib/peerIdentityTrust.ts` — verdict entered **before** key is pinned:
  `mismatch` on **first** contact now blocks send + displays banner
  (wasn't detected by anyone), `confirmed` records `ktVerifiedAt` (TTL 24
  clock so as not to call the log repeatedly), other verdicts remain TOFU but are recorded
  (`ktLastVerdict`) — A dead KT should not make NYX unusable.
- UI: identity banner differentiate `source: 'kt'` ("key conflicts with log
  public") from regular rotation, 2 keys i18n ×4 language.

### The monitor loop is run by the scheduler

`runKtMonitorOnce` has been around since yesterday but was never called — so
the client never has proof of consistency (`docs/34` §34.5: without it changes
key not detected).

- `monitorKeyTransparency()` (bridge verifier + config to
  `POST /api/keys/kt/monitor`), `startKtMonitorLoop()` (initial pause 30 s then each
  6 hours, one step at a time, fail ≠ stop), and wiring `App.tsx`
  with dynamic import (WASM 295 KiB not in initial bundle) + current toast
  `keyVersion` in the ascending log.

### SPQR integration prerequisites (message path v2 not yet turned on)

- `web/src/lib/spqrNegotiation.ts` — ratchet version decision: capabilities only
  read when the session is **established** (no version changes in the middle of the session),
  anti-downgrade (v2 only when both sides are capable), single switch
  `SPQR_INTEGRATION_ENABLED=false`, and an explicit rollback that **preserves**
  state v2 so that old messages can still be read.
- `web/src/lib/spqrState.ts` — braid state per session: sealed `ENC1:`, write
in-coalescence 250 ms (benchmark: state 3.8 KiB/step), limit 64 KiB
  checked before entering the queue, and fail-closed when read. Remaining steps =
  the new wire version in the header DR + ack + calls this module (`docs/33` §33.7).

Verification: web `tsc` 0, `vitest` **551/551** (67 files), server `tsc` 0, server
`node:test` 351 pass/1 skip, and E2E chromium in local environment (Postgres +
Local Redis ready; the old note "E2E cannot be run" is no longer valid —
`docs/30` M4): `auth.spec` **3/3**, `chat.spec` (send message between two clients) +
`profile.spec` **2/2**.

## 🐛 Burner guest: ephemeral sessions are no longer killed bootstrap `/drop` — 2026-10-14

E2E burner regression (host sends attachment → guest never receives) has its roots in
**two things**, both on the guest path:

- **Bootstrap the racing app with `POST /api/auth/burner`.** `/drop` page
  runs `bootstrap()` like any other page. Guest is not a server account, so
  the refresh fails and the fallback `GET /api/users/me` answers 401 — then the path
  `catch` bootstrap **delete cookies `at` + `user`** newly published for
  guest. Burner uplink goes down, BurnerChat publishes **new guest identity**,
  and the host reply is lost (relay `burner:reply` is addressed to the old id).
  `App.tsx` now passes through the bootstrap store in route `/drop`.
- **`burner:join` is never repeated after reconnect.** Membership
  `burner:room:<roomId>` binds the socket identity when joining, while the guest
  ephemeral can change identity and WebTransport can reconnect. `BurnerChat`
  now rejoin every `connect` transport event.
- Verification: `pnpm exec playwright test --project=chrome --grep burner` →
**2 passed** (host→guest attachment appears as preview; room is destroyed
  does not return after reloading). Specs also improved: host burner opening
  done in-app (reload removes RAM-only DR host), Quick Tour closes
  after each full navigation, and wait for Destroy to complete before reloading —
  details at `docs/11-testing.md`.

## 🔁 KT: storage state monitoring + one step loop — 2026-10-13

`docs/34` §34.5 concludes that **monitor loop is not optional**: no anchor
saved tree head, change `search`/tree head not detected. Until
now there is no place to store it. Now there are:

- Dexie table **`ktMonitoring`** (`web/src/lib/db.ts` version 11, purely additive) —
  one row per `0x75||usernameHash(32)`, with `treeHead`,
  `monitoringData`, `distinguishedTreeHead`, and `keyVersion` **sealed
  `ENC1:`** (masterSeed). The search key itself has a 32 byte hash → it could be a PK
  plaintext; evidentiary value is not.
- `web/src/lib/ktMonitoring.ts`: `saveKtState`/`loadKtStates` (partial update,
retaining the old value), `planKtMonitor` (select ready row + anchor),
  `runKtMonitorOnce` (assembles the request via op 6 → `POST /monitor` →
  `verifyMonitor` → store), `clearKtStates`.
- **Fail-closed**: state is only written after successful verification — false proof
  or network failure doesn't change anything. Explicitly tested.
- `KtMonitorOutcome.changed` reports rising `keyVersion` (candidate
  notification to user); module remains UI/toast free.
- Verification: `web/src/lib/__tests__/ktMonitoring.test.ts` — **7 tests** (round-trip
sealed, partial update, `planKtMonitor`, fail-closed with invalid proof
  from a production line fixture). Web suite: 507 → **514**.

The rest: timer scheduling + UI notifications, and this loop only has data after
the verifier is called on the bundle path (§34.6 point 1).

## 🐛 Registration no longer blocked by key prompt during onboarding — 2026-10-13

The E2E suite can never be green: once `POST /api/auth/register` succeeds
(201), the **"ACCESS CONTROL PAD"** (`PasswordPromptModal`) overlay and flow
onboarding stalls — the `TRUST LEVEL VERIFICATION` modal (the *Skip for now*
button) never appeared. The root cause is not in the registration path but in the
at-rest helper: `keychainDb.getMasterSeedOrUndefined()` calls
`useAuthStore.getState().getMasterSeed()`, which **pops up a prompt**. That helper
called fire-and-forget by `migrateKeychainAtRestEncryption()` from
`saveDeviceAutoUnlockKey()`, namely when the vault has not been unlocked and the user identity
not yet scoped — so that prompt can never be answered.

- new `useAuthStore.getMasterSeedIfUnlocked()`: cache → silent auto-unlock →
  `undefined` if locked; **don't** touch `keysRetrievalPromise` together
  (so as not to steal the results of the caller who is allowed to display the prompt).
- `keychainDb.getMasterSeedOrUndefined()` wears it — as the name suggests, it
  never blocks.
- E2E Helper `dismissModalCloseButton` (on `web/e2e/helpers/registration.ts`)
  replaces the fragile `locator(...).first().click()` on the `×`: element key
  often "not stable"/detached when the old capital is still animating out; now
  the locator is re-resolved each trial + `force`. `auth.spec.ts` migrated
  to that shared helper (previously copying the onboarding chain).
- `settings.spec.ts`: click confirmation scoped to dialog + `force`.

E2E chromium results (this machine, sidecar running): `auth.spec` 3/3, `profile`,
`security`, `settings` pass; 2 test burners (`regression.spec`) still failed on
`ESTABLISHING_UPLINK` (needs separate investigation).

## 🔧 KT: op `monitor_build` — monitor request assembled in WASM — 2026-10-13

The next step that `docs/34` §34.6 point 2 notes ("ABI WASM has no op
to build monitor request") is closed. `packages/keytrans-wasm`
now export op **6 `monitor_build`**: from `StoredMonitoringData` and
tree head (`StoredTreeHead`) that the client already has, he assembles
`transparency.MonitorRequest` (protobuf) is ready to send to `/api/keys/kt/monitor`.

- Protobuf encoding is done **in Rust** (not JS) — consistent with the rules
  "no protobuf parser in client"; `commitment_index` is taken from the output
  VRF proof of last search, `entry_position` from last log position.
- Pembungkus TS: `verifier.buildMonitorRequest({ monitoringData, distinguishedTreeHead, lastTreeHead })`.
- `lastTreeHead` optional: when sent, `consistency.last` is also filled in (proof
  lit consistency); otherwise, just `consistency.distinguished` (anchor).
- Proof: `web/src/lib/__tests__/keyTransparency.test.ts` up from 16 → **18 test**
  (`buildMonitorRequest` of real data monitoring + empty list rejection); WASM
  artifact rebuilt (`dist/keytrans.wasm`, 299846 B).

Honest remainder (still as `docs/34` §34.6): data/tree monitoring storage
heads per contact on the keychain (`ENC1:`) and loop scheduling is missing; that loop
also only have data after the verifier is called on the bundle path (point 1).

## 🔍 NYX's own Key Transparency reading side (`nyx-kt-query`) — 2026-10-13

As of now NYX just **writes** KT logs: no way to ask for proof, so
Client verifier (`docs/34`) has no source. Providing a reading side apparently doesn't
can use upstream query services, and cannot be run as a process
second. Both are proven by running actual Go binaries, right
by reading the document (`docs/32` §32.8):

```
== A) SEARCH without an ACI entry in the log (NYX log condition) ==   search permission denied
== B) SEARCH with a Signal-format value 0x00||aci16 ==                 ACI + username hash: OK
== C) write an NYX-format value (1286 B) to that search key ==         entry written (tree 4)
== D) SEARCH after the NYX-format value ==                             rpc error: Unavailable: unexpected error
```

`aciSearch()` is mandatory, and `usernameHashSearch()` instead simply rejects that value
not `0x00||aci16` — it thwarts the entire `SearchV2`. Second finding:
`storage.newFileLock(readOnly=true)` takes `LOCK_SH` at the OS level whereas
the writer holds `LOCK_EX`, thus opening the same LevelDB read-only
also failed (`resource temporarily unavailable`); goleveldb just releases the lock
The *in-process*, not the flock.

Therefore one process owns the database — and that process belongs to NYX:
**`server/kt-query`** (Go, pinned upstream `tree/transparency` + `db` package,
without fork) serves three roles: read NYX proof (`GET /search`,
`/distinguished`, `POST /monitor`, `/config`), write via gRPC
`KeyTransparencyTestService.Update` (**old writer protocol unchanged** —
`KT_SERVER_URL` remains), and key `distinguished`. The NYX server passes it through
`/api/keys/kt/*` (byte protobuf base64url as is; parser and verification fixed
in WASM) with metric `nyx_kt_queries_total{result}` and visible degradation:
without `KT_QUERY_URL`, the endpoint answers 503 `KT_QUERY_DISABLED` and not TOFU
silently.

Verification: 18 Go tests (including upstream `VerifySearch` **and** `VerifyMonitor`
swallow proof for NYX value 1286 bytes), 13 test proxy servers (`ktQuery.test.ts`),
and full lifepath — TS writer → adapter → HTTP → fixture → **verifier
libsignal in WASM** (16 tests, including key rotation against proof anchors
previously). Findings when running that path: without the client sending `last`, the server
does not turn on proof of consistency and verification with anchor fails as
`Malformed proof` — current behavior locked test.

Honest remainder: client monitor loop needs new WASM op (`monitor_build`),
verifier call on the bundle path (`processPreKeyBundle`), and
auditor/`SetAuditorHead` not yet done — `docs/34` §34.6.

## 🔐 Verifier Key Transparency (real, not mock) + ratchet SPQR PQ (2026-10-13)

Two `docs/30` workstreams that currently only have "proven toolchains":
**WS-A** (KT verifier on client) and **WS-D** (SPQR), plus gate closure
observability/anti-abuse from previous milestones.

**WS-A — KT verifier on client (`docs/34`).** Crate `libsignal-keytrans`
successfully compiled to `wasm32-unknown-unknown` (`packages/keytrans-wasm/`,
295 KB, **zero import**, no `wasm-bindgen`) with ABI scratch-buffer:
`verify_search`, `verify_monitor`, `verify_distinguished`, `monitor_next`, and
`condense_update`. Client `web/src/lib/keyTransparency.ts` + **12 tests**
(`web/src/lib/__tests__/keyTransparency.test.ts`) which verifies **proof
real from binary Go `key-transparency-server`** — fixture created by
`server/scripts/kt-fixtures.ts` (`pnpm --filter nyx-server run kt:fixtures`),
wrote two NYX entries via log writer with `return_update_response=true`
(tree 63→64, `vrf_proof` 80 B). Test lock: verified value,
key rotation, **MITM (false value) rejected**, `vrf_proof`/`opening` changed
rejected, with fake anchor `search`/`tree head` rejected, VRF key/search key
falsely rejected, and fuzz 200 input without trap.

Honest recorded findings (`docs/34` §34.5): on **first** search (yet
no anchor) changes in `search`/`tree head` have not been detected — KT security
relies on a monitor loop that stores the tree head. Therefore integration into
production bundle line and automatic monitor loop **not yet** worked on (§34.6),
with auditor/`SetAuditorHead`.

**WS-D — wrapper + test + benchmark SPQR (`docs/33`).** Crate `spqr` v1.6.0 is
compiled to WASM as a raw module without imports, with entropy injected host
(`getrandom_backend="custom"`) so that its RNG can be audited from clients.
`web/src/lib/spqrRatchet.ts` + **10 tests** using the build module real: message
key agreement, deterministic host entropy, less entropy → `SpqrError(4)`, fuzz,
**lost 1..N−1 messages**, **out of sequence sending**, and lost both ways — all
healed. Measurable benchmarks (`pnpm --filter nyx-web run bench:spqr`): 37 B steady
messages, **state 3.8 KiB per step**, `send` p50 0.26 ms / `recv` p50 0.12 ms (dev
machine). A real bug that found & fixed on the way: `memory.buffer` read before
getter pointer Rust → lazy allocation + `memory.grow` releases
ArrayBuffer("detached") on second instance and so on.

Gates that are **not** closed and recorded as residual: test internal crate
`spqr` (needs nightly, compile >10 minutes) not yet run; erasure coding
**per chunk** is in the `pub(crate)` crate module so it can only be tested on
observed form of the public ABI (missing/out-of-sequence messages).

**Verification:** web `tsc` 0, server `tsc` 0, `pnpm --filter nyx-web run build`
exit 0, vitest **501/501** (62 file), server `node:test` **336/336** (1 skip:
test live KT which requires binary).

## 🛡️ WS-G(4)/(5) + WS-F cover: tested group authorization, fuzz parser, contact time field (2026-10-12)

Residual audit `docs/30` (non-E2E). Three things to close:

**WS-G(4) — group paths now have test behavior.** Authorization decisions
Previously spread inline at `routes/conversations.ts` moved to
`server/src/utils/groupAccess.ts` (add/kick member, leave, details, rotation
lock, purge) and tested as **behavior** with a fake Prisma client
(`tests/groupAccess.test.ts`, 17 tests) — not a regex over source. What's locked:
status code + contract message, **order** gate (token → capability admin →
member count), 409 `MEMBERS_REMAIN` before anything is deleted, fail-closed
when `adminSecretHash` is NULL, and that the membership row search uses the value
sealed routing (raw userId is never a query value). Contract notes
intentionally maintained old: `PUT /:id/details` answers 403 (not 404)
for conversations that don't exist.

**WS-G(5) — fuzz untrusted input parser (deterministic).** Web:
`web/src/lib/fuzzParsers.ts` + vitest runner for `parseTransportHello`,
`readBackupHeader`, `unpadBackupPayload`, `parseBackupArchive`, `readBackupChunk` (5
× 100k input ≈ 50 s, 0 findings) with form invariants results, not just "it doesn't
crash", plus a **self-test** that proves the harness actually report the findings.
Sidecar: framing decision `[opcode][len][payload]` which used to be written four
times inline was moved to crate lib (`src/protocol.rs`, `src/fuzz.rs`, runner
`src/bin/fuzz-framing.rs`) and fuzzed 160.9 million iterations per 300 s (536k/sec →
1 hour gate ≈ 1.9 billion inputs, 0 finds), including differential test against the
second reference implementation. `cargo test` enters CI (job `e2e-chrome`).

**WS-F — last plaintext time column.** `ContactRow.updatedAt`
and `ProfileCacheRecord.updatedAt` (activity pattern in IndexedDB) are now sealed
(`ENC1:`) at the write point and in the existing unlock migration rail
(`migrateAtRestSealing`, idempotent; locked vault never delete
plaintext). The contact reader uses `openLocalNumber`, so the old line remains
readable.

Plus the observability artifact that `docs/30` §30.11(1) promises but doesn't yet exist:
`ops/grafana/dashboards/nyx-overview.json` (18 panels; query = existing metrics
declared `metrics.ts`, the threshold is equal to `ops/prometheus/alerts.yml`).

The remainder **wasn't** done in this audit (noted explicitly in `docs/30`
§30.20): WS-E(2) token-based signaling call (can only be verified via E2E call
chrome), WS-G(6) vector DR/sender-key vs oracle libsignal (needs build
libsignal+touch frozen crypto path), WS-H per-hash-ASN (need ASN data),
WS-A/WS-D (separate project).

## 🔐 WS-F steps 1–3: schematic + encrypted sequence wiring & structure column seal (2026-10-12)

`web/src/lib/localOrderKey.ts` (+ leaf module `localOrderBucket.ts`; 19 tests) — local vault sort column
(`createdAt`) cannot be directly sealed: the ciphertext has no sequence
lexical, so range-scan index + `.limit()` before decryption is lost and
`fetch-older` pagination broke. Two-layer scheme:

- `orderBucketMs` — floor time to bucket 15 minutes (`LOCAL_TIME_BUCKET_MS`,
  same constant as server `createdAt`/`lastMessageAt` bucket) → fixed
  can be indexed, and the granularity is **already** published by the server, so no
  increasing leaks.
- `createdAtSealed` — precision as envelope `ENC1:` (helper equals
  `seq`); order precision is restored after candidates are retrieved, not before.

The "HMACized sequence values" option in `docs/30` §30.20 was rejected upon implementation (HMAC
is a random function → index cannot be range-scanned). Tested rules:
cursor `beforeDate` remains **inclusive** and output remains old→new like
`.reverse().limit().reverse()` long, no time line discarded, and reader
must retrieve the **intact** boundary bucket (`equals([conv, bucket])`) — if
stops at `limit` first row, older row in missed limit bucket
permanent (index sorts the same keys based on the primary key).

**Wiring (step 2).** `db.ts`: Dexie **v9** switches message index to
`[conversationId+orderBucketMs]` and fills the old row bucket when upgrading
(purely time arithmetic — `masterSeed` is not necessarily available when the DB is opened).
`shadowVaultDb.ts`: writer seals `createdAt` via `ensureOrderFields`
(plaintext is only released **after** the envelope is successfully created), reader
paginated per whole bucket with a maximum window of 32 buckets (~8 hours) and
**starts the first page from the newest bucket available** — not from `now`,
because a quiet conversation for days would seem empty then.
`messageSearch` sorts via precision layers (not `sortBy('createdAt')` which
now contains ciphertext). The incoming line goes through the writer — restore `.nyxbak`
(`liveBackupStore`) and JSON import — normalized via
`shadowVault.normalizeOrderIndex()` (idempotent), because without a bucket column
the message is saved but never appears in the query.

New tests: `localOrderKey.test.ts` (19) and `shadowVaultOrderIndex.test.ts`
(10, fake table imitating bucket index), plus `vaultSeqPersistence.test.ts`
the fake one was fixed to actually filter per key (previously
restore the entire table) and test the old row repair path.
Verification: `tsc` 0, `vitest` **414/414** (52 files), build web exit 0.

**Step 3 — structural columns are sealed in place.** `senderId`, `repliedToId`,
`isViewOnce`, `isDeletedLocal`, `expiresAt` (ms) and `Conversation.isGroup` now
saved as envelope `ENC1:` **in the same column** (pattern `seq`), via
`sealLocalText`/`sealLocalFlag` + reader (`openLocalText`/`openLocalFlag`,
tolerant of long plaintext lines). Dexie **v10** removes the index so it doesn't
useful: `messages.senderId`, `messages.isDeletedLocal`, `conversations.isGroup`
(none of the query clauses use it).

Two traps that are included in the test are closed and locked:
- Sealed value **always truthy**, so readers write first
  `if (row.isViewOnce || row.isDeletedLocal)` (e.g. `messageSearch`) must be
  open it first — otherwise, all search results will be skipped.
- `expiresAt` which is already an envelope **cannot** be parsed `Date.parse`:
  the rewrite path now keeps the old rows as they are
  (`readExpiresAt` to read; without it the expiry message is lost when the button
  status/unsend hits that line).

`status` is intentionally left out: there's no write path to save it, so
sealing it doesn't add any privacy.

Verification: `tsc` 0, `vitest` **427/427** (53 files), build web exit 0;
`shadowVaultOrderIndex.test.ts` increases to 14 tests (round-trip column
sealed, old line compatibility, expiry, `isGroup`).

**Dexie semantics are now actually tested, not assumed.**
`dexieMigration.test.ts` (9 tests, new devDependency `fake-indexeddb`) build
Previously DB version-1 contained old rows (index `[conversationId+createdAt]`, columns
plaintext), then open it with the application scheme: upgrade v1→v9 fill
`orderBucketMs` for all rows, index `[conversationId+orderBucketMs]`
filled and can be range-scanned (`.equals([conv, bucket])` and
`.between(min,max).reverse().limit(1)`), v10 completely removes the index
`senderId`/`isDeletedLocal`/`conversations.isGroup`, and vault reader/writer
running on top of real IndexedDB (including content round-trip + sealed columns
and `normalizeOrderIndex` for the restore result line).

**Unverified:** E2E browser (UI chat scroll-back, upgrade on profile
real users). Test note: stub `crypto-worker-proxy` is not safe for
decryption is **concurrent** in the test environment, so assertions require decryption
executed sequentially (fixed production code `Promise.all`).

## 🧹 WS-G(7) dedup helper E2E (2026-10-12)

`web/e2e/helpers/registration.ts` is the only source of onboarding helper.
Previously `registerUser` was copied in **6 spec** and the copy has deviated:
`settings.spec` requires the skip biometric step first, that variant now
explicit as `registerUserViaBiometric`. Also moved: WebTransport probe
(was `supportsWebTransport` in `regression.spec` **and** `webTransportSupported`
at `transport.spec`, plus one inline evaluation at `chat.spec`), then block
"search peer → open chat → send → peer receive" copied in `chat.spec` and
`transport.spec` (×2) becomes `openDirectChatWith` / `sendChatMessage` /
`expectPeerReceivesMessage`.

The semantics of each spec are intentionally preserved: default `supportsWebTransport`
evaluating without navigation (old behavior `chat`/`transport`), `regression.spec`
using `{ navigateToAppOrigin: true }` (check must be after landing on the origin app
because in about:blank `isSecureContext` can be `false`); bubble emergence assertion
and latency measurements remain on spec so that timeout tolerance does not shift.

Verification: web `tsc` 0, `vitest` **385/385** (50 files), `playwright test --list`
22 tests / 7 files. **Not running:** its own E2E suite — local Postgres on
This machine does not have the role `nyx_user`/db `nyx_app` so `e2e/global.setup.ts`
failed at the reset step before the spec ran (environmental conditions, not
this change); Redis dev was turned on for the experiment.

## 🛡️ WS-E(1) coturn + WS-I username links + WS-H registration guard (2026-10-12)

Follow up code audit against `docs/30` (items that have not yet been completed).

**WS-E(1) — coturn self-host becomes primary.** `GET /api/keys/turn` now issues
**time-limited** TURN credentials (HMAC-SHA1, coturn convention `use-auth-secret`)
from `TURN_URLS` + `TURN_STATIC_AUTH_SECRET` (default TTL 600 s). Username uses
`identityTag(userId)` — **not** userId — so it logs coturn does not map call
sessions to accounts (`docs/28`). Cloudflare TURN down so backups; Third party
STUN remains unused. Pure logic in `server/src/utils/turnCredentials.ts` +
`tests/turnCredentials.test.ts` (7 tests, when injected).

**WS-I — short link `/u/<hashId>`.** New route (inside `ProtectedRoute`)
`/u/:hashId` passes hashId to existing flow `/connect` (matching
exactly via `/api/users/search`, without enumeration). Form validation equals
server (`43` base64url | `64` hex) in `web/src/utils/usernameLink.ts` +
`usernameLink.test.ts` (5 test).

**WS-H — guard burst registration without PII (partial).**
`server/src/utils/registrationGuard.ts`: quota per **source** (IP HMACized with
pepper — raw IP is never saved) and per **installation**
(`deviceInstallationTag`), Redis counter `INCR`+`EXPIRE` atomic, fail-open when
Redis error. Wiring in `auth.ts` register via env
`ABUSE_REGISTRATION_GUARD=on` (default off = no-op, rollback without deploy
logic). 5 tests (`registrationGuard.test.ts`). **Not yet:** per-hash-ASN quota
(repo has no ASN data source), WebAuthn new account attestation, drill
false-positive NAT.

**WS-G(4) partial — test endpoint behavior.** Two paths are moved to the util
tested with fake Prisma client:
- `server/src/utils/sessionRevocation.ts` (+ `sessionRevocation.test.ts`, 3 test):
`DELETE /api/sessions/:jti` — jti belonging to another user → 404 no mutation, revocation
  whole family, blacklist only JTI has not expired.
- `server/src/utils/keyBundle.ts` (+ `keyBundle.test.ts`, 5 test): pemetaan
device → bundle that was **copied 3×** in `keys.ts` (Buffer/Uint8Array/
  string → base64url, `null` remains `null`, public bundle without signed pre-key).

Verification: server `tsc` 0 & `npm test` **283/283** (+20); web `tsc` 0 &
`vitest` **385/385** (50 files); `pnpm -r run build` is complete. **Not yet executed:**
E2E call chrome with coturn, and drill production.

**Hold (requires decision):** WS-F (local sort column seal — `docs/30` §30.20
states this is not a patch; sealing the hot-path column without changing everything
readers will damage sorting/pagination). WS-G(7) (dedup helper E2E) which was
also being detained has been done in the entry above.

## 📥 UI restore file `.nyxbak` manually (2026-10-12)

Closing phase 4 limitations: manual file path now has a UI, not only
`migration:*` (`docs/31` §31.6c).

- `web/src/components/BackupRestoreModal.tsx` — file selector `.nyxbak` +
  prompt recovery phrase, opened from the "Restore from .nyxbak File" button in
  Data module on `SettingsPage`.
- Defensive sequence: `readBackupFile` validates header **before** phrase
  touched (foreign/truncated files do not trigger KDF 128 MB) →
`openFramedBackupWithPhrase` (progress per frame) → clear `deviceId` + clear
`identityKeys` (bootstrap new identity, consistent with “Import Vault”) →
  reload. The button is inactive until the **and** phrase file is filled in; phrases are normalized
  (`trim` + `lowercase`).
- i18n: `modals:backup_restore.*` (14 key) + `settings:data.restore_backup` in
four languages ​​(en/id/es/pt-BR).
- New test `src/components/__tests__/backupRestoreModal.test.tsx` (4 tests):
  foreign files are rejected without calling restore, the button is inactive until complete,
  archive bytes & normalized phrase forwarded, wrong phrase → error without claiming
  success.

Verification: web `tsc --noEmit` 0 & `vitest` **380 tests** (49 files);
`pnpm --filter nyx-web run build` exit 0; `oxlint` new files 0 errors/0 warnings.

## 📊 WS-C phase 5 — 10k message backup benchmark (2026-10-12)

The claim "framed format fits 10k messages" is now a **measurable number**,
not an assumption (`docs/31` §31.6d, gate `docs/30` §30.7):

- `web/src/lib/backupBench.ts` — harness: deterministic fixture (LCG, no
  `Math.random`) contains 10 000 messages + message key, `runBackupBenchmark` measures
  time + peak heap/RSS export/import (sampling `process.memoryUsage()` each
  10 ms), verify integrity per table (`countsEqual`, no matter order
  frame due to default `scramble`), and `formatBackupBenchmark` for reports.
- Script `pnpm --filter nyx-web run bench:backup` runs full benchmark;
  normal suite just runs a bench of 200 messages (fast, keep testing
  integrity). The loose gate threshold is at `BACKUP_BENCH_BUDGET`.
- **Result (dev, Linux, Node 26, one process, `chunkBytes` 64 KB; range two
  execution, variation ≈ ±10 %):** 10 000 messages → **20 272 records**, archive
  **4.62 MB / 79 frame**; **export 1.34–1.51 s** (puncak heap ~147 MB, RSS
  ~296 MB), **restore 0.62–0.77 s** (puncak heap ~147 MB, RSS ~312 MB);
  integrity `OK`.
- Explicit noted limitations: **IndexedDB I/O is not metered** (in-memory store
  → number is the lower bound of crypto + serialization); memory peaks are only samples
  10ms; `restoreFramedBackup` still holds all previous records in memory
one write transaction.

Verification: web `tsc --noEmit` 0 & `vitest` **376 tests** (3 new in
`backupBench.test.ts`); 10k benchmark passed the gate on this machine.

## 🔐 WS-C phase 4 — Restore `.nyxbak` on replacement device (2026-10-12)

Device migration (`migration:*`) now moves **framed backup archives**
(`docs/31` §31.6c), no longer single vault JSON + AES-GCM:

- `web/src/lib/backupRestore.ts` — glue between `backupFormat`/`backupPayload` and
  Dexie: `createFramedBackup`, `restoreFramedBackup` (**per-frame** progress),
`openFramedBackupWithPhrase` (manual file path via recovery phrase),
adapter `readTablesFromDexie`/`writeTablesToDexie` (one transaction `rw`,
`clear()` → `bulkPut()`), `liveBackupStore()` (import dynamic `./db` so
  safe module tested without IndexedDB), and `formatBackupSize`.
- `backupPayload.ts`: `readBackupChunk(frame, codec)` extracted from
  `readBackupChunks` (one validation implementation) so that restore can report
  progress per frame without duplicating the parser.
- `MigrationSendPage` builds archive at prefetch stage (random key 32 bytes
  sealed to the recipient's public key via QR); `MigrationReceivePage` reassemble
  chunk, unseal, and recover per frame with 0–100 % progress.
- **Noticeable fix:** migration chunks are now sent as **base64** instead
  `ArrayBuffer`. Transport serializes the payload with `JSON.stringify`, so
  `ArrayBuffer` sent as is becomes `{}` and the receiving chunk (which
  expect base64) will never match.

Verification: web `tsc --noEmit` 0 & `vitest` **373/373** (10 new tests
`backupRestore.test.ts`, real crypto + fake Dexie); `pnpm -r run build`
done (shared/server/web/marketing + postbuild). **Not yet run here:**
E2E WebTransport (needs Postgres + Redis + sidecar + Chrome full build).

## 🧹 Purge Legacy (old data v1 + at-rest tolerance) (2026-10-10)

The DB has been reset (2026-09) and there are no v1 clients/data left, so that's all
the pre-change-compatibility path is removed — not simply left.

**Server — at-rest tolerance removed.** `credentialTokenMatches` receive only
stored values are hashed (plaintext branches are discarded); `sealedLookupCandidates`
(tenant API key) & `routingCandidates`/`resolveRoutingUser` (routing identity,
Story/Block tag) returns/accepts sealed form only; `resolveRepliedToId`
no longer passes plaintext; admin capability `adminSecretHash` NULL = **fail
closed** (not pre-26.9 group bypass); message cursor `parseMessageCursor` refused
ISO date (only `seq`); mapper no longer maps `seq 0` as legacy. Schema
`Story.authorTag` + `BlockedUser.blockerTag/blockedTag` becomes **NOT NULL**.

**One intentional reversal:** `identifierLookupCandidates` remains `[peppered, submitted value]` because the second candidate is not the old row tolerance — it serves **client
echo** (server returns peppered `usernameHash`, link sharing profile `connect?u=` sends
it back to search). Removing it would turn off hash-ID lookup → restored + tested.

**Web — group v1 (protocol) removed.** `encryptGroupMetadata` no longer writes
metadata v1 (chain) and `decryptGroupMetadata` no longer read it; envelope
sender key distribution is v2 only (pack v1 36-byte & v0 32-byte rejected); wrapper
messages use explicit `chainId` (CK prefix fallback removed) and ALWAYS
pseudonym (fallback `?? userId` removed); `groupEra`/`keychainDb` routing only
via `chainId` (aka keyId removed); `amIGroupAdmin` fail-closed without roster v3;
group auto-heal no longer falls to the sender's userId.

Verification: server `tsc --noEmit` 0 & `npm test` **215/215**; web `tsc -b` 0 &
`vitest` **289/289**. **Not yet run here:** E2E WebTransport/crypto
(needs Postgres + Redis + sidecar).

## 🔒 Tier 4 — Sender Identity & At-Rest Fields (2026-10-09)

Dump audit follow-up: **all remaining identity leaks closed**,
including pseudonym fallbacks and fields stored in metadata blobs.

**1. `Message.senderId` can no longer load the original userId.** Fallback
`senderPseudonym ?? userId` deleted; now the client's pseudonym is used as is and
additionally the userId is stored **TER-SEAL** (deterministic AEAD, `utils/senderIdentity.ts`).
Six read paths (unsend authorization, view-once, single & batch receipts,
`message:deleted`, the mapper) unwrap that value before comparing/sending — so
the client behavior does not change, but the dump no longer displays the sender.
The value sent by the client in the form of UUID (old client) is rejected and the identity is changed
authenticated sender.

**2. Metadata wrapper v2 no longer carries `senderId`.** Reader v2 routes
pass `chainId` + `senderDeviceKey` and verify the signature only above
byte `ct`, so the field is a pure leak. The client stops writing to it and the server
filter it (`utils/groupMetadataBlob.ts`) in `POST /api/conversations`,
`PUT /:id/details`, and `metadata:updated` — legacy v1 blobs are left intact.

**3. Device id in SYSTEM message is sealed.** 19 lines `GROUP_KEY` save
`targetDeviceKey` = `Device.id` as is (external analyst findings); now
sealed at-rest and opened during relay/catch-up. `senderDeviceKey`/`senderSigningKey`
remain plaintext because they are both public keys that are shared with group members.

**4. `Message.sessionId` is sealed**, and **`Conversation.createdAt` is cut 15 minutes**
(B3 parity) on both build paths (REST + engine).

**5. Redis clean of userId.** Five key families still embedded
the real identity (`rl:story-view`, `rl:contact-bundle`, `rl:powverify`, `otpkq`,
`sandbox:newchat`) now use `identityTag()` (HMAC pepper, deterministic →
counter remains idempotent).

**6. The client always sends a pseudonym.** `ensureMyPseudonym()` hydrates the map
pseudonym of v2/v3 metadata when the store doesn't have it yet (root cause
previous fallback userId) and `resolveSenderIdentityForGroup()` ensure the group
v2/v3 never falls to userId.

Verification: server `tsc` 0 & `npm test` **215/215** (+20 `senderIdentity`), web
`tsc -b` 0, `vitest` **291/291** (+5), `vite build` 0, and **live check in DB
real**: row written via production helper → `pg_dump --data-only` → 7/7
check on stored bytes PASS (including positive-control) → temp line
deleted (DB returned 39 messages/3 conversations/3 devices).

## 🔍 DB Audit & Real Dump (2026-10-09)

Relationship/graph audit + zero-knowledge condition on real development DB (`psql`)
and on `pg_dump` which was restored to schema scratch.

**Guardrail dump simulator bug (fixed).** `parseCopySections` uses pattern
terminator `\n\.`, so for EMPTY tables (dump `FROM stdin;` is immediately followed
`\.`) its body swallows the next table block: in a real dump **the entire table
`Message` (39 rows) was never audited** and the report remains green. Apart from that
the reply-edge target uses the Prisma field name (`repliedToId`) instead of the DB column name
(`replied_to_id`), so the check is vacuum. Third thing fixed: terminator
anchored to the beginning of the row, the target uses the DB column name, and a guard is added
anti-vacuum (`hasColumn` → column missing = FAIL, not pass). With secrets
real, the audit dump now FAILS (exit 1) and points exactly to `Message.senderId`
(6 identities leaked); `Message.deleteSecret` is also audited (0 → 18 values).
Test `dumpAudit` 9 → 12 (3 new regressions: empty table, leak after table
empty, and columns are missing).

**Unfixed findings (noted in docs/28):** `Message.senderId` loads
original userId on 6/30 group messages (fallback path `senderPseudonym ?? userId`),
and `Conversation.encryptedMetadata` contains `senderId` = the original userId of the group creator.
The four Redis key families also still embed the original userId (rate-limit story view,
contact bundle, powverify, OTPK quota, sandbox newchat).

Verification: server `tsc --noEmit` 0, server `npm test` **195/195**.

## 🐞 Runtime Bug Fix from E2E Manual (2026-10-09)

Manual E2E log audit (1:1 & group messaging successfully decrypted on both sides)
discovered four apparent bugs; everything is fixed at the root of the problem, right
the symptoms.

**1. Local sidecar certificates are never rotated → WebTransport always fails.**
Sidecar reuses saved `transport_cert.der` without checking the time
valid, even though WebTransport requires the certificate to still be valid (and its range
≤ 14 days). After 10 days, EVERY connection was rejected by Chrome
(`QUIC_TLS_CERTIFICATE_UNKNOWN` / `Code::crypto`) and the client silently falls into
WebSocket fallback. Now `main.rs` parses DER (`x509-parser`) and rotates if
has expired, not yet valid, the range is > 14 days, or the remaining validity period
< 1 day — then prints a new hash along with reminder `web/.env`. Plus 6 units
test (`cargo test`) for each rotation branch. `web/.env`
(`VITE_TRANSPORT_CERT_HASH`) updated to the new certificate hash, and WT→WSS fallback
DEV now provides a clue as to the cause.

**2. `UserHiddenConversation` missing membership row (P2003).** FK relation
`UserHiddenConversation.user` is lagging even though the column already has a value stored
**sealed** (docs/28 D2) → every `create` membership fails
`ForeignKeyConstraintViolation` and only appears as `console.warn`. FK Relations
removed from `schema.prisma`; cleanup when account is deleted / dead man's switch
moved to `purgeSealedUserRows` (now also removes membership row). New guard:
`schemaPrivacy` (D2) prohibits FK on sealed columns, `routingIdentity` tests
purge. **Need `prisma db push` once** in DBs that still use the old schema.

**3. The pre-key cache is never invalidated.** In the variable `routes/keys.ts`
`identityKey` destructuring result `req.body` **covers** helper `identityKey()`
from `utils/redisIdentity` → `identityKey('cache:keys:…', userId)` throws
`TypeError` is caught by `try/catch`, so the peer can receive the bundle
stale pre-key until TTL 1 hour (risk of failed E2EE handshake). Variables are aliased
`identityKeyB64`; guard in `redisIdentity.test.ts` prevents repetition.

**4. New contacts do not appear until reload.** Contact store is only seeded in
`loadConversations`, so the peer sent the first message (new conversation ala
Opaque Mailbox, `participants` is empty) not entered store — picker create group /
story appears blank until the app is reloaded. Now the message pipeline calls
`noteDirectMessageContact` for each successfully decrypted 1:1 message, and
`conversation:new` also seeds contacts from the roster if any.

Verification: server `tsc` 0, `npm test` **192/192**; web `tsc -b` 0, `vitest`
**286/286**; `cargo test` sidecar **6/6**; Chrome probe into the sidecar proves
handshake fails when pin is stale/expired and succeeds after rotation. **Not yet
executed:** E2E Playwright auto (`transport.spec.ts`/`chat.spec.ts`) and
`prisma db push` on the developer DB.

## 🔒 DB-Dump Residual Closure (Tier 1.5 + D14 + 3.2) (2026-10-08)

Closes the remaining traceability items from the audit of `docs/28-db-dump-threat-model.md`: residual
Tier 1.5 (identity that is still plaintext), finding **D14** (Redis + presence), and
**Tier 3.2** (dump simulator as proof).

**Presence lazy/opt-in + Redis without real userId (D14, Tier 0.7/1.5).** Redis
persistent now no longer contains the original userId: `utils/redisIdentity.ts` provides
`identityTag` (HMAC → SET membership `online_users` & key suffix `active_device:*`,
`is_migrating:*`, `cache:keys:*`, `rate_limit:*`) and `sealIdentity` (seal deterministic
→ member SET routing `burner:room:*`, `migration:room:*`, `migration_owner:*`,
`linking_token:*` values), with legacy row tolerance `[sealed, as-is]`. On the
product side, presence stopped broadcasting the roster global: the client requests
`presence:subscribe` only for the current contact is displayed, the server validates via
a **self-derived** list of peers from `UserHiddenConversation` (`collectPresencePeers`),
and join/leave are only sent to subscribed clients (`utils/presenceSubscriptions.ts`,
in-memory registry). New client event: `presence:subscribe` / `presence:sync`.

**Residual Tier 1.5 ter-seal.** `User.externalId` → `externalIdSealed`
(fixed uniqueness `[tenantId, externalIdSealed]`), `Device.name` → `nameSealed`,
`Device.installationId` → `installationTag` (HMAC), `PushSubscription.endpoint` →
`endpointSealed` (opened only when sending a push), and `Conversation.metadata`
**deleted** (write-only; dump can no longer contain tenant-entrusted plaintext).
All read/write via helper `atRestSecrets`/`sealAtRest`/`openAtRest`.

**Tier 3.2 — dump simulator.** `utils/dumpAudit.ts` (pure logic, no DB)
parses section `COPY` from plain `pg_dump` and checks 11 identity columns +
2 authority secrets + Redis artifacts. Wrapping: `scripts/privacy-dump-audit.ts`
(live seed mode→`pg_dump`→audit→cleanup, and offline mode `--dump <file>`).
`npm run privacy:dump-audit` runs the live path.

**`seq` persisted to ShadowVault.** `DecryptedMessageRecord.seq` written & read
back, so that the server pagination cursor (`oldestMessage.seq`) remains precise
after reload — no longer falls into legacy ISO-date paths that can repeat
part of the page.

**New/updated guard test:** `schemaPrivacy.test.ts` (7 — includes D4/D9/D10 &
D11 residual), `redisIdentity.test.ts` (7), `presencePeers.test.ts` (6, wiring
presence lazy), `dumpAudit.test.ts` (9 — negative control: dump leak FAILED),
`vaultSeqPersistence.test.ts` (4). The reference design (Signal) is documented in
docs/28 §28.10.

Verification: server `tsc` 0, `npm test` **191/191**; web `tsc -b` 0, `vitest`
**282/282**, `pnpm build` 0. **Not yet run:** E2E Playwright & live path
simulator dump (needs seeded Postgres + `prisma db push`, which was not run
at the maintainer's request).

## ⏱️ Sequence & Temporal Metadata — Tier 2 B1–B5 (2026-10-08)

**B1 — sequence-based message sequence.** Message sequence (and keyset cursor
pagination) no longer rely on wall clock `Message.createdAt`.
`Conversation.messageSeq` is atomically incremented (`increment` prism in one
transactions; util `utils/messageSequence.ts`) and `Message.seq` save the results.
Used in 4 create points (REST, WT `chat_message`, SYSTEM fulfilled_key &
metadata_updated). Pagination accepts cursor `seq` **or** ISO date legacy
(`parseMessageCursor`), main sequence `seq` with `createdAt` as tie-breaker old row,
and the mapper sends `seq` only when >0. Clients participate in sorting via `seq`
(fallback `createdAt`). Effect: `Message.createdAt` can be roughened (B3) without
breaking the sequence. Test `tests/messageSequence.test.ts`.

**B4 — activity metadata bucket.** `User.lastActiveAt` → `lastActiveDay` (bucket
**day**, UTC); written when the user was created and in `issueTokens` (updateMany no-op
if same day) — as well as fixing the old dead man's switch bug using stale values since
registration. `Device.lastActiveAt` bucketed **15 minutes** (`deviceActivityBucket`) on
all write paths, with deterministic tie-break `[{lastActiveAt desc},{createdAt desc}]`
in all readers. New utilities: `utils/temporalBucket.ts`. Test
`tests/temporalBucket.test.ts`.

**B2 — precision time move to ciphertext.** Client injects `sentAt`
(`Date.now()`) to an encrypted JSON object; during decryption `captureSentAt()`
copy to `Message.sentAt` then **delete field** (required, due to logic
"collapse" uses `Object.keys(parsed).length === 1`). Display (bubble,
5 minute edit window, chat list, search) using `sentAt` with fallback
`createdAt`; `sentAt` persisted locally (shadowVault). The server never saw it
precision timing.

**B3 — createdAt & rough receipt metadata.** `Message.createdAt` truncated to 15
minutes on all create lines, `expiresAt` is derived from the same rough time
(otherwise `expiresAt − TTL` leaks createdAt), and
`Conversation.lastMessageAt` follows the same rough time. `MessageStatus.updatedAt`
also roughed in: `@updatedAt` is removed (Prisma will overwrite it) and its value is written
explicit on both receipt lines. The local vault uses precision `sentAt` as
indeks.

**B5 — non-time-ordered id (complete).** All models default to PK now
`@default(uuid())` (User, Conversation, Device, Tenant, MessageStatus, SessionKey,
RefreshToken, PushSubscription, OneTimePreKey, UserHiddenConversation,
BlockedUser) — no time-ordered `cuid()` remaining; old ID remains valid (opaque
for clients). Metadata SYSTEM ID no longer uses `Date.now()`; validator
`keys.ts` (formerly `.cuid()`) accepts both old and new ids.

**Tier 2 residual (2.2/2.3/2.4).** `Message.repliedToId` is now **sealed** (`sealAtRest`) — DB
dump does not contain reply edges; the server opens it on read (`resolveRepliedToId`) and the
mapper intentionally leaves the column blank to allow the value The seal does not leak to the
client. `OneTimePreKey.createdAt` **deleted** (OTPK line has been deleted atomic when used;
sequence use `keyId`). `Authenticator.counter` **intentionally preserved** — WebAuthn clone
detection required (conscious decision).

Verification: server `tsc` 0, `npm test` **173/173**; web `tsc -b` 0, `vitest`
**278/278**, `pnpm build` 0. **Backfill `seq`** for old rows (SQL in docs/28
§28.9) and `prisma db push` has not been executed — B2/B3 **requires E2E verification** in
real environment (decryption path & display).

**Domino effect review (continued).** Closes three regressions that arise from
B1–B3 on the client:
- **Pending messages (optimistic/offline queue) without `seq`** first join `seq = 0`
  so that every re-sort (incoming/sync message) throws a "SENDING" bubble to
  TOP history — now pending is always considered **most recent**
  (`utils/messageOrder.ts`, 3 sort lines used; test `messageOrder.test.ts`).
- **Self message sending time** falls to rough server `createdAt` (shown
  rounded 15 minutes) because the server return did not load `sentAt` — bubble
  optimist now stores `sentAt`, that value is used for plaintext
  ciphertext, and is maintained when the ACK (2 lines) replaces the bubble.
- **Chat list order** potentially flips when `lastMessageAt` draws in one
  bucket — current server `orderBy [{lastMessageAt desc},{id desc}]`, client
  sorting with precision `sentAt` + tie-break id.

The rest that **haven't** been closed (noted, not a new bug): `seq` is not included
persisted to local ShadowVault, so after reloading the pagination cursor fell to
legacy ISO-date path (can provide client deduped duplicates) — **closed
following** in the *DB-Dump Residual Closure (Tier 1.5 + D14 + 3.2)* entry above;
`expiresAt`/sweeper tolerant of ≤1 bucket (15 minutes).

## 🖼️ Story & Block Ter-seal — Tier 1.3/1.4 / D8+D9 (2026-10-08)

**D8:** `Story.senderId` was the original FK → DB dump gives "who made the story
when" without needing to open it. Now the author is saved as `authorTag`
(deterministic seal, key from `NYX_AT_REST_PEPPER`); columns & relations `sender`
deleted. Create/list lookup by tag, `GET /:id` opens tag to check blocklist,
delete verifies ownership via tag (legacy rows can still be deleted).

**D9:** `BlockedUser(blockerId, blockedId)` was explicit adversarial graph →
now `blockerTag`/`blockedTag` is sealed with unique pair (idempotent) + index
per side; block/unblock, gating story, and `GET /me/blocked` using pairs
tag.

Client contract **unchanged** (zero web changes): story response sent via
mapper whitelist `toClientStory` which includes the original `senderId` resolve results
server, and `/me/blocked` still returns `{id, ...}[]`. Important: `authorTag`
**never** sent to the client — the same sealed value is used in another column
(UHC routing, block), so leaking it to the client would allow attackers
with dump mapping tag → user.

Due to FK cascade missing, account deletion (`users.ts`) and dead man's switch
(`systemSweeper`) clears explicit Story & BlockedUser passes
`purgeSealedUserRows`. The tag column is intentionally nullable so that `prisma db push` remains
path in table contains (note + legacy row cleanup SQL is in docs/28
§28.8). New test `tests/storyBlockPrivacy.test.ts` (9 tests). Servers 152/152.

## 🧪 At-Rest Privacy Guardrail — Tier 3.1 (2026-10-08)

`server/tests/schemaPrivacy.test.ts`: a suite that locks in the promise of privacy
docs/28 at schema level + storage format + env documentation, so
Tier 0/1.x fixes cannot regress silently. What is guarded: private key
issuer does not return to DB (D1), original identity is not persisted in
MessageStatus/UserHiddenConversation (D2), secret authority is hashed/sealed
(D3/D4), no ipAddress/userAgent per session (D5), entropy identifier
peppered low-entropy (D6/D7), presence peer-scoped (D14).

Verified with **negative control**: added column `ipAddress` back
to `RefreshToken` makes this suite FAIL (exit 1); once returned, PASS
(exit 0). Server 144/144.

## 🗂️ Routing Identity Ter-seal — Tier 1.2 / D2 (2026-10-08)

`UserHiddenConversation.userId` used to store the **original userId** of each member
(routing-only, but in the dump ia = membership list: who's in which group).
Now the value is **sealed** (deterministic AEAD, lock from
`NYX_AT_REST_PEPPER`): the server can still open it for push/sweeper/broadcast
profile/presence, but the DB dump alone no longer reads membership.

- new utils `utils/routingIdentity.ts`: `routingIdentity`, `routingCandidates`
  `[sealed, as-is]`, `resolveRoutingUser` (sealed & legacy), and helper
  `upsertMembership` / `findMembership` / `deleteMembership`.
- all four membership writing paths are now via `upsertMembership` (sealing +
  single source of truth); revocation uses `deleteMany` + candidate order
  legacy rows are also deleted without duplicates (`deliveryToken` is unique).
- customized reader: `messageSweeper` (open routing identity before notification),
  profile broadcast in `users.ts`, `presencePeers`, kick/leave `conversations.ts`.
- old lines (plaintext) still function via lookup and upgrade candidates
  when rewritten. New test `tests/routingIdentity.test.ts` (7 tests, incl
  fake in-memory for upsert/delete flow) + 2 old contracts updated.

Server 139/139, tsc 0.

## 🎭 Blind Receipt 1:1 — Tier 1.1 / D2 (2026-10-08)

**Edge 1:1 in DB dump is closed.** Previously, although `Message.senderId` was
NULL (sealed sender), `MessageStatus.userId` still keeps **original userId**
on path 1:1 & group v1 — so the DB dump still reconstructs the pair "A↔B"
plus who read what, when. Now the column is filled with **derivative opaque tags
server**: `HMAC(NYX_AT_REST_PEPPER, "receipt:<conversationId>:<userId>")`.

- deterministic per (conversation, user) → `upsert` + guard "already READ"
  remain idempotent; different between conversations → readers cannot be correlated
  cross chat; can't be reversed without pepper (dump can't say who).
- v2 group path unchanged (remains client pseudonym — already part of the protocol),
  and the pseudonym value of the client is **not used** in the 1:1 path so that the client
  Cannot fake receipts in the name of another user.
- "skip own message" now compares the SENDER's identity (userId/pseudonym),
  not a reader tag.
- client: in 1:1 state can no longer be matched to identity (server cannot
  save it) → tick `MessageItem`, guard receipt, and `unreadVisible`
  `ChatWindow` treats the state in 1:1 as belonging to its sole peer;
  group pseudonym logic is unchanged.

Two legacy test contracts that locked the "1:1 store userId" behavior were updated
(behavior did change as per docs/28 D2) + new regression guard. Servers 131/131,
web 267/267, tsc both 0.

## 👥 Per-Contact Presence — Tier 0.7 (2026-10-08)

**D14: global online roster removed.** Previously every connected client received
`{ type: 'bulk', userIds }` contains the ENTIRE `online_users`, and join/leave
broadcast to the entire roster — meaning every NYX user can harvest graph
platform presence without the need for a dump. Now:

- snapshot & broadcast only contains **peers** (users who share the conversation),
  server derived from `UserHiddenConversation` — NOT from client declaration,
  so as not to exchange one leak for another leak (contact list).
- new helper `utils/presencePeers.ts` (pure, tested) + used in
  `handlePresence` (active/away) and `handleDisconnect`; disconnect wrapped
  `try/catch` so that DB failure does not thwart connection cleanup.
- client: after creating a group, store conversation requests refresh presence
  (`user:active`) so that the new member badge will be filled immediately. The limitations
  noticed: membership changes from other paths are only visible on refresh
  next presence/connect (not real-time push per member).

## 🧩 At-Rest Privacy — Tier 0.2 Blind Index Username (2026-10-08)

**D6: `User.usernameHash` is now peppered.** Previously the client's Argon2id value
stored as is; The salt is static (`NYX_BLIND_IDX_V1`) and the parameters are there
in client bundle (public) → DB dump + username dictionary = deanonymization, and one
rainbow table applies globally. Now what is saved is
`HMAC(NYX_AT_REST_PEPPER, argonKlien)`: deterministic for lookup, but not
can be turned over from the dump without pepper.

No client protocol changes: register stores indexed value;
login / recovery-verify / check-duplicate register / user search using
candidate `[peppered, as-is]` so the legacy row and value are
in-echo client still works. Nonce recovery is keyed by the peppered index
(Redis comes clean) with candidate fallback. `isExactHash` in user search
now accepts both 43-char base64urls and 64-hex, so invitation links load
Indexed values can still find contacts. B2B user (`engine.ts`) joins
peppered. New test: `tests/usernameBlindIndex.test.ts` (privacy property +
wiring location).

## 🔐 At-Rest Privacy — Tier 0 "Secret & Identifier" (2026-10-08)

Continuation of audit docs/28 (dump DB). Maintainer's verdict: Tier 0 full +
Tier 1.1/1.2, presence is per-contact. This batch closes the CRITICAL findings of D1 and
all HIGH that can be done **without client protocol changes**:

- **D1 CRITICAL — private key issuer group out of DB.** Column
  `CredentialIssuerKey.privateKeyPkcs8` removed from schema; key is read from env
  `GROUP_ISSUER_KEY_PKCS8` (dev: file `server/.nyx-issuer-key` 0600, created
auto & gitignored). DB only stores `publicKeyJwk` + `keyVersion`;
mismatch env↔DB = fail fast, production without env = fail-closed. New script
`issuer-key:generate` (create key) & `issuer-key:export` (export legacy column
BEFORE db push — raw SQL). Previous: dump DB = can sign credentials
for any group.
- **D5 — IP & userAgent removed** from `RefreshToken` (hash without top key
  IPv4 = enumerable in 2^32; UA = device fingerprint). `GET /api/sessions`
  uses `Device.name` + flag `isCurrent`; The session manager UI has also been adjusted
  (dedupe per `deviceId`, label from device name, not UA parse).
- **D7 — `Device.fingerprint` indexed** (`HMAC(pepper, fingerprint)`) in
  register/login/recovery, `PUT /api/users/keys`, and hardware-binding
  `redisBridge` (fixed deterministic value for comparing, but DB dump
  does not contain raw fingerprints).
- **D4 — `Tenant.apiKey` kept sealed** (deterministic AEAD, derived nonce
plaintext) → fixed lookup; admin can still display/copy the key (original key
returned once on create). Dump DB no longer provides B2B API access.
- **D3 — `authSecret` group & `deleteSecret` message hashed** (SHA-256 hex, pattern
  `adminSecretHash`) with dual-mode comparison, so DB dump is not possible
  used to join in talking in groups or unsend other people's messages; legacy line
  plaintext still works.
- **New:** `server/src/utils/atRestSecrets.ts` (pepper env `NYX_AT_REST_PEPPER`,
  `pepperedIdentifier`, `hashCredentialToken`, `credentialTokenMatches`,
  `sealAtRest`/`openAtRest`) + `tests/atRestSecrets.test.ts` (9 test).
`.env.example` root & server updated.
- The rest of the plan is in docs/28 §28.8: 0.2 (pepper blind index username — touching
  the identity contract), 0.7 (per-contact presence), 1.1 (1:1 blind receipt),
  1.2 (`UserHiddenConversation.userId` → sealed routing).

## 🔍 Audit: DB-Dump Threat Model (2026-10-08)

New document `docs/28-db-dump-threat-model.md`: mapping 17 tables + graph
relations, then analyze "what is the worst danger if the DB is dumped" per table
(findings D1–D14 are severe, with file:line evidence). Key findings:
(1) **D1 CRITICAL** — private key `CredentialIssuerKey.privateKeyPkcs8`
stored plaintext in DB = group membership root of trust is also dumped;
(2) **D2 CRITICAL** — anonymization `Message.senderId` has not removed the 1:1 edge,
because `MessageStatus.userId` and `UserHiddenConversation.userId` are still filled
the real userId; (3) **D3/D4** — `Conversation.authSecret`, `Message.deleteSecret`,
and `Tenant.apiKey` plaintext (even though `adminSecretHash` has the correct pattern);
(4) **D5/D6/D7 HIGH** — **keyless** hash of low-entropy input (IP
8-byte, `Device.fingerprint`), and `usernameHash` Argon2id with static salt
+ public parameters (Signal stores 32-byte hash + ZK proof, checked in
`~/signal`); (5) **D14** — Redis `online_users` is broadcast intact to each
clients (global presence roster). Tiered plans: Tier 0 (confidential & operations,
without client protocol changes), Tier 1 (structural linkability), Tier 2
(temporal metadata), Tier 3 (guardrail test + dump simulator).
**No code changes yet** — pending maintainer decision in §28.6.

## 🛡️ Robustness Hardening — Server Realtime (2026-10-06)

**Guard WSS socket handler (anti process crash):** all async handlers
gateway socket.io (`message:send`, ACK, presence, the 27 KEY_SYNC events) are now
wrapped in `guardedOn` — a rejection that escaped the handler (Redis/DB error
in checkRateLimit / isActiveDeviceAllowed / handle*) used to be
unhandledRejection → node ≥15 kill PROCESSES for one client
trigger infra error. Now: error is logged, callback (if any) accepted
INTERNAL_ERROR, problematic connection terminated — other processes & users remain alive.
The WT path has been covered by try/catch pSubscribe from the start; test parity
now also asserts guard (guard regression = process crash).

**checkRateLimit fail-open + centralized Lua:** the atomic Lua INCR+EXPIRE pattern
moves to `utils/redisResilience.ts` (single source of truth); when Redis
down, rate limit socket is now FAIL-OPEN (realtime traffic runs without limit
sockets; HTTP limit in stand-alone app.ts) — used to throw eval →
loose rejection → crash scenario above, plus all realtime dies.
NaN/negative replies are considered unmeasurable (fail-open too).

**Cross-process active-device cache invalidation:** local cache 60s in
`isActiveDeviceAllowed` didn't know that `active_device:<userId>` had just
overwritten login on another device → valid NEW device blocked ≤60s.
Login (issueTokens + refresh) now sends an invalidation signal via channel
special pub/sub `nyx:device-cache-invalidate` (publish best-effort from
`redisResilience.ts`) when deviceId CHANGED; logout/logout-all too.
Subscriber in `initializeRedisBridge` cleared local cache on ALL
instance — without the presence side effect (intentionally not opcode 99, which would
triggers a fake `leave` broadcast to contacts).

## 🛡️ Robustness Hardening — Web Layer (2026-10-06)

**API timeout:** all REST requests via `api()` now have a default timeout
30s (manual AbortController — all browsers compatible; `timeoutMs` can
overridden per-call, `0` disables) and includes fetch + body reading.
Timeout throws `ApiError(0, "Request timeout…")` to be consistent with the path
network error; caller's abort is continued as is. Upload
(`apiUpload`) get `xhr.timeout` 120s, fetch CSRF 10s. Previously requested
which is hanging (server not responding / network half dead) waiting
forever — UI hangs without error message.

**Guard re-entrancy `processOfflineQueue`:** two overlapping callers
(fast reconnect, new caller) could previously process the SAME queue item
→ message sent twice. Now only one loop drains at a time; caller
both mark the rerun, and items that come in during the drain are processed immediately
after the loop is complete.

**silentRefresh probe-first + 3 tier cross-tab mutex:** `silentRefresh()`
now ALWAYS probe `GET /api/users/me` first (used to be only in the Web Locks branch),
and doRefresh RE-PROBE once again INSIDE lock right before POST —
waiting for the mutex can take time; the other tabs may have already finished refreshing
as long as we queue. `runExclusive` now has three tiers: **(1) Web Locks API**
(true exclusion), **(2) mutex via Service Worker** — single registry
per-origin in `sw.ts` (`swMutexCore.ts` pure logic sync + heartbeat 1s +
sweep stale 4s → tab crash automatically loses lock; client
`swMutexClient.ts` uses MessageChannel with anti-clobber request-id),
used if SW controls the page but `navigator.locks` does not exist
(legacy browsers 2021–2022); **(3) localStorage mutex** — best-effort (no
atomic test-and-set), only executed if the two tiers above are not available.
Grace 5s server (`FRESH_ROTATION_GRACE_MS`) keeps the case closed
remaining near-simultaneous.

**Socket cleanup:** poll chain offline sync of old connections is turned off when
disconnect (generation guard `syncPollGeneration` — used to be able to collide
with new connection chain); 5s failure-retry loop is now limited to 3× per cycle
connection (`MAX_SYNC_FAILURE_RETRIES`, used to be UNLIMITED when server unreachable
with conversations loaded — spam requests + console forever, opposite
with his own comments). `burner:receive` without roomId just fallsback to
first session if exactly one session is active — if 0 or >1, routing is ambiguous
(messages can go to the wrong room) → dropped with a warning.
`setCookie` non-secure removed from `tokenStorage` (dead code; contract
HttpOnly which was removed server-side is documented).

## 👥 Contact Store + Story Hardening (2026-10-05)

**Fix — stale group create modal contact list until reload:** list only is loaded
once when mounting the component (modal lazy render-on-demand → mount = open
first), while seeding/restore contact store is fire-and-forget in
`loadConversations` — the burst that finished AFTER the mount never came in
register. Now the contact store has `subscribeToContacts()` (notification
debounced per-burst 50ms from upsert/delete/wipe/restore) and modal create group
subscription + reload — the list fills live without reloading the app.

**Feature — distributed profile key in roster metadata v3 (passive members
visible):** member profile keys were previously only distributed via payload
MESSAGES from the members themselves → passive members (never sent messages) no
never share the key and remain "Anonymous" to other members. Two channels
new (server remains opaque — encrypted+signed metadata, silent messages
ordinary; no server change):
1. **Main channel (roster):** `GroupMemberEntry.profileKey?` — the metadata writer
(creator/admin, Signal sender-keys pattern) injects HIS key into
   his roster entry is at `encryptGroupMetadata`; the reader stores the peer's key
   (first-wins, known keys are not overwritten) via
   `applyGroupProfileKeys` on all metadata ingress. `parseGroupMembers`
   whitelist new fields (foreign fields are still discarded).
2. **Fallback (silent PROFILE_SYNC):** members whose roster entries have not yet been entered
   carries the key (the key is born after the metadata, or legacy client) sends
   ONE silent `PROFILE_SYNC` (no bubble/push, GHOST_SYNC pattern) once per
   (device, conversation) — triggered when metadata is decrypted without a key
   itself, and when the GroupInfoPanel is opened. The recipient stores the keyed key
   canonical userId (not pseudonym wire).

**Fix — UI groups all "Anonymous" (silent, no console errors):** two
fracture at once in the profile chain.
1. **Mismatch cache key:** `decryptAndCache`/`getCacheOnly` write/read
   composite key `${id}_${ep.slice(0,32)}` only, while `useUserProfile`
   (group panel participant without `encryptedProfile`) and `ContactRow`
   (contact without ep) read plain key `${id}` → successful profile
   decrypted REMAINS invisible to the UI. Now store **dual-write**
   composite + plain-id alias (and read alias fallback), plus
   `hydrateProfileForPlainId()` (RAM → profileCache IDB → decrypt) for
   UI without ep. Fake name fallback never enters the alias.
2. **Dead end group panel prefetch:** `ParticipantList` prefetch effect only
   run `getCacheOnly` (no ep → always null) then fetch remote and
   decrypt — the result never reaches the plain keyed UI, and fetch
   repeated for each mount. New chain: plain RAM/IDB → local ep decryption →
   remote → decrypt ep remote → mark failed once per session (not wasteful
   GET /api/users/:id).

**Fix — version bundle 31-bit (PUT /contact-bundle 400):** `computeBundleVersion`
previously used a 63-bit mask (`0x7fffffffffffffff`) so that `version` could pass
`Number.MAX_SAFE_INTEGER` — Zod 4 on the server rejects the PUT with
`"Too big: expected int to be <=9007199254740991"`. Now version = hash **31-bit** (both
sodium and fallback FNV-1a paths are truncated identically), which is safe for Zod
safe-int AND the Postgres `Int` column (2^31-1); a belt-and-suspenders guard normalizes
wild values via hashFallback before send, and the server Zod schema explicitly stamps
`max(0x7fffffff)` so old clients are rejected cleanly
(400), no explodes as a Prisma error (500).

Previously "users who have exchanged messages" was a runtime derivation of
`conversations.participants` (Opaque Mailbox) — lost on reinstall/device
new/order TTL expired, with three different Participant derive formulations in the UI.

**P1 — Persistent contact store + opaque backup:**
- `ContactRecord` + `getParticipantUserId` + `ContactBundle` v1 in `@nyx/shared`
  (deterministic serializer, fail-open parser).
- Dexie Table `contacts` (NyxUnifiedDB v8) — per-peer encrypted at-rest via
  `encryptVaultText` (deterministic key of identity key → restoreable).
- `web/src/lib/contactStore.ts`: CRUD non-destructive merge, seed from
  conversations, heal participants empty (new device not waiting for messages
  first again), push debounced 10s + version-hash guard, pull conditional.
- Server: `User.encryptedContactBundle` (+version) — ONE opaque blob per
  user; `GET/PUT/DELETE /api/users/me/contact-bundle` (rate limit Lua 30/jam,
stamp 512KB). The server can NOT read the content. The push schema is deployed automatically
  (deploy.yml db push).

**P2 — Normalization of identity:** all derive participants (story store,
CreateStoryModal, StoryTray) now go through `getParticipantUserId` (legacy `||`
semantics: an empty-string userId drops to the next candidate).

**P3 — Story reliability & privacy:**
- Fan-out story RESPECT BLOCKLIST (previously blocked users still accept
  STORY_KEY in ALL mode) + retry 1x per-target + toast number of failures.
- Story picker reads contact store + blocklist filter; StoryTray no longer
  fetch blocked peer's story.
- Server `GET /stories/user/:userId` & `GET /stories/:id`: check the sender
  blocklist (403 STORY_BLOCKED) + rate limit per (requester,target) 120/hour
  (Lua atomik; redis down = fail-open).
- Daily sweeper removes expired stories from DB (used to pile up forever).
- new i18n key `story_keys_partial_fail` (en/id/es/pt-BR).

Verification: tsc web+server exit 0; vitest web **215/215** (30 files, +20 tests
contact store); node:test server 102/102. Primitives/crypto protocols do not change.

**P4 — Picker group from contact store + trust level (2026-10-05):**
- `web/src/lib/contactTrust.ts` (pure): `ContactTrustLevel` = verified
(safety-number 1:1 matches via verification store) > known (recorded in
  contact store) > stranger; `computeContactTrust` (blocked is always stranger,
  defensive) + `compareByTrustDescThenRecency` (trust desc → recency → id).
- `CreateGroupChat`: "Contacts" section of the contact store above search —
  sorted verified first, profile decrypted via profileStore per line (pattern
  ContactItem), badge trust, collapsible, blocked are hidden. Search Fixed
  blind-index for finding strangers.
- i18n: `contact_picker_title` / `contact_picker_all_selected` /
  `contact_trust_*` (en/id/es/pt-BR).
- +7 unit test pure (hierarchy, defensive blocking, comparator determinism).
Verification: vitest web **222/222** (31 files); tsc web exit 0.

**P2 continued — total purge of old identity poke (2026-10-05):** all
stray uses of `p.userId||p.id` / blind `p.id` lookups are normalized via
`getParticipantUserId` on CRITICAL path: relay targetRecipients & receipt
(message.ts), the roster/pseudonym map & fulfillKeyRequest & DR 1:1 initiation
(crypto.ts), the mesh call (webrtc.ts), user:updated propagation (now resolves
the pseudonym map — profile updates flow back to group v2), the typing indicator,
chat list header, peer page, verification set, StoryTray/StoryViewer (plus
fallback profile from contact store), story fan-out. What is intentionally maintained:
path 1:1 (form always id), groupPseudonyms legacy, fallback UI. Verification:
vitest web 222/222; tsc web exit 0.

**Name/avatar UI audit for pseudonym form (2026-10-05):** ROOT — in group v2
`senderId` encrypted payload = pseudonym, previously used directly for
`saveProfileKey(pseudonym)` + `decryptAndCache(pseudonym)` even though profileKey
& profileCache are keyed by the REAL userId → v2 group sender name/avatar always
"Encrypted User"/Anonymous. Fix in `messagePipeline.ts`: helper
`resolveCanonicalProfileIdentity` (resolvePseudonymToUserId) — `sender.id` +
profile key storage + profile decryption now uses canonical userId;
`senderId` WIRE remains pseudonym (receipt server keyed pseudonym). Enrich
`enrichMessagesWithSenderProfile` now sets `sender.id = resolvedUserId`
(canonical). Downstream consumers (MessageItem/MessageBubble/DynamicIsland via
`useUserProfile(message.sender)`) automatically improves without change.
ChatWindow/ChatList peer lookup is normalized (1:1). ParticipantList is safe
(participants metadata = real userId). Verification: vitest web 222/222; tsc
web exit 0.

## 🕵️ 2.7.0 - Group Privacy Blueprint (docs 26, tiers T1–T4)
## 🕵️ 2.7.0 - Group Privacy Blueprint (docs 26, tiers T1–T4)

Implements the full group-privacy blueprint: per-group sender pseudonyms,
pseudonym-scoped receipts, blinded membership via delivery tokens, sender-key
distribution over pairwise sessions, and opt-in application-level cover
traffic. With the prod DB reset (2026-09-27), legacy interop paths are GONE:
key distribution is pairwise-only, and membership/discovery is token-first
(`UserHiddenConversation.userId` nullable, token required — **requires a
schema push**, `prisma db push`, at deploy time).

### 🎭 T1 — Sender Pseudonyms (doc 26.2)
* **Unlinkable Group Senders:** Group messages in metadata-v2 groups store a
  random per-group pseudonym (22-char base64url) in `Message.senderId`
  instead of the authenticated userId; the `pseudonym → userId` map lives
  ONLY inside encrypted metadata (v2) with a generation counter that bumps on
  every key/membership rotation — pre/post-rotation messages cannot be
  stitched by the server. 1:1 conversations stay sealed-sender; legacy v1
  groups keep the old path.
* **Metadata v2:** `GroupMetadataV2` (`v, generation, pseudonymMap`) is the
  single choke point for pseudonym regeneration (`encryptGroupMetadata`):
  calls without an explicit map auto-regenerate at generation+1; key rotation
  and membership changes re-encrypt metadata with a fresh map (PCS rotation
  path is fire-and-forget to keep the hot path fast).
* **Server stores verbatim:** `handleChatMessage`, `messages:distribute_keys`,
  and `group:fulfilled_key` relay/store the client-supplied pseudonym.
  Group unsend is deleteSecret-only (a pseudonym never matches userId auth).
* **UI resolution:** message enrichment resolves pseudonyms to accounts via
  the local map; receipts, unread checks, and sender profiles work unchanged.

### 🎭 26.8.1 — ZKGroup-Style Anonymous Credentials (blind RSA, doc 26.8.1)
* **Blind RSA Credentials (RFC 9474):** the upgrade path reserved by the T3
  token slot is now executed — RSABSSA-SHA384-PSS-Randomized via
  `@cloudflare/blindrsa-ts` (WebCrypto in the client crypto worker,
  node:crypto/WebCrypto on the server). Members hold a blind-signed random
  message per group; the issuer never sees the unblinded form, and
  presentations are unlinkable to the issuance session.
* **Issuance & Presentation:** `POST /conversations/credential-issuance`
  signs blinded messages (quota per user/conversation/day);
  `credential-commit` registers the serial (SHA-384 of the prepared message —
  no identity link) for verification and revocation; sync accepts
  `X-Group-Credentials` presentations verified kryptografis against the
  stored issuer key. Issuer keys are versioned in DB for rotation; rotation
  invalidates credentials signed under old versions.
* **Revocation:** `POST /:id/credential-revoke` (X-Group-Token authed)
  deletes serials — credentials die without the server learning who held
  them. Residual (documented): issuance-time linkage (user requested a
  credential for a conversation) is accepted; presentations afterward are
  unlinkable. Delivery tokens remain the routing slot; credentials own
  verification.

### 🧾 T3a — Pseudonym-Scoped Receipts (doc 26.4)
* **Blind Read Receipts:** Group `MessageStatus.userId` now stores the
  reader's pseudonym (from `readerPseudonym` on `message:mark_read`,
  `message:mark_as_read`, `message:ack_delivered`, and the batch variants)
  instead of the raw account id; `message:status_updated` broadcasts carry
  the pseudonym. 1:1 receipts and the 1:1 TTL-grace path are untouched, and
  client-supplied pseudonyms are ignored outside groups.
* **Client-side own-read resolution:** all receipt senders attach
  `getMyPseudonym()`; is-mine and already-read checks resolve pseudonyms via
  the metadata map (own messages carry a pseudonym `senderId` in v2 groups).

### 🎟️ T3b — Delivery Tokens (doc 26.2 membership)
* **Token-First Membership (2026-09-27):** `UserHiddenConversation` is now
  keyed by a **required** unique `deliveryToken` (16-byte creator-issued); the
  `userId` column is nullable and **routing-only** (push, sweeper, profile
  broadcast) — never a discovery key. **Sync is token-possession only**:
  `GET /conversations/sync` matches the `X-Delivery-Tokens` header (cap 500)
  with NO userId join — closing 26.8.1 trigger condition #1 (token-only
  endpoints). The token map still lives in encrypted metadata v2
  (`deliveryTokenMap`), and every group message piggybacks
  `targetDeliveryTokens` so the server can register token-keyed rows for
  offline recipients (skip without a token).
* **Token-Keyed Rows at Every Invite Surface:** conversation creation,
  participant add, and both chat-relay paths (WebTransport + REST) register
  `(conversationId, token)` rows — only when the sender piggybacked a token.
  **Revocation:** kick/leave deletes the row — the token dies with membership.
* **Client:** `generateDeliveryToken(Map)`, `getMyDeliveryToken`,
  `collectMyDeliveryTokens`; sync sends owned tokens; token maps are
  inherited (never rotated) across pseudonym rotations.

### 🔀 T2 — Pairwise Key Delivery (doc 26.2)
* **Key Graph Removed:** Sender-key envelopes now travel inside the existing
  pairwise Double Ratchet session (`gspqr_<peer>`) as a silent `GROUP_KEY`
  control message — the server sees ordinary DR-encrypted messages, so the
  sender→target key-delivery graph is gone and stored envelopes gain
  transport FS (no more re-open with later-compromised static keys).
* **Inner Seal Preserved:** the per-device `pq_box_seal` envelope is kept
  inside (defense in depth: FS + PQ in transit).
* **Fallback removed (2026-09-27):** with the prod DB reset (no legacy clients
  to interop with), the deferred removal of `messages:distribute_keys` is
  executed — one key-delivery route remains. Server handler ACKs an
  explicit error; the parity test asserts the rejection.
* **CORRECTION (2026-09-27, E2E finding):** the pairwise SPQR transport was
  never complete — the server rejected the virtual `<group>:pw:<peer>` control
  conversation and the client had no receiver hook, so group keys silently
  NEVER arrived (recipients stuck in `waiting_for_key`). Key delivery now runs
  through the fully-wired `group:fulfilled_key` → `session:new_key` →
  `storeReceivedSessionKey` path (same inner `pq_box_seal` per-device envelope,
  request/fulfill auto-heal as safety net); dormant SPQR helpers deleted.
  Trade-off: the server still observes the key-delivery graph (routes by real
  userId) — graph-hiding transport moves to the 26.8 backlog with PQ-MLS.
  Related schema fixes found by the same E2E pass: `MessageStatus.userId` and
  `Message.senderId` are no longer FKs to `User` (T3a/T1 persist pseudonyms
  there), and `deliveryTokens`/`targetDeliveryTokens` zod schemas validate
  keys as userIds (Zod 4: first `z.record` arg = key schema) — group creation
  and relay 400'd before the fix. Client token maps standardized to
  `{userId → token}` (server contract orientation).
* **Signing key bound to receiver state (2026-09-28, libsignal pattern):**
  group message signature verification no longer re-resolves the sender via
  pseudonymMap → userId → prekey-bundle API. The sender's public signing key
  now travels with the key distribution (`group:fulfilled_key` payload +
  offline SYSTEM GROUP_KEY persistence) and is stored on the group receiver
  state (`GroupReceiverState.signingKey`, plaintext — public material).
  Verification reads `receiverState.signingKey` first (libsignal
  `SenderKeyState.sender_signing_key` pattern); bundle lookups remain as
  fallbacks for pre-existing states. Also fixed in the same pass: creator's
  cached `decryptedMetadata` now mirrors the full v2 object (v, generation,
  `pseudonymMap`, `deliveryTokenMap`) — previously only title/avatar/authSecret,
  so the creator  could never resolve incoming pseudonyms (its own cache guard
  prevented re-decryption, permanently hiding the map).
* **First key distribution no longer leaks userId (2026-09-28, DB
  audit):** during `createGroup`, the creator's GROUP_KEY envelope routed
  with the real userId — the pseudonym map existed only in memory while
  `ensureGroupSession` (invoked inside `encryptGroupMetadata`) reads the
  not-yet-populated conversation store. The creator's pseudonym is now
  injected explicitly through the call chain (`opts.pseudonym`); store
  lookup remains the fallback for later distributions.
* **Active rotation on membership changes (2026-09-28):** admin kick/add
  now runs full active rotation — metadata re-encrypted with a fresh
  pseudonym map (kicked member absent, generation+1) and the new sender
  key distributed immediately instead of lazily (the kicked member can no
  longer decrypt new-era messages at all, not just until their next
  send). Fixes included: the membership-change re-encrypt branch was
  never invoked (only periodic rotation was), key distribution ran under
  the old map identity before the new map was generated, and
  `group:participants_changed` had no client listener so non-admin
  members never learned of roster changes until reload (they now refresh
  metadata and mark rotation needed). Manual "Force rotate keys" in
  Group Info uses the same active-rotation path.

### 🔐 Sender-Key v2 — libsignal-model rewrite + stabilization (2026-10-05)

After 30+ incremental fixes on the group layer, the sender-key pipeline was
rewritten in place to follow libsignal `sender_keys.rs` exactly, then audited
gainst `sender_keys.rs` / `group_cipher.rs` and stabilized with a 3-browser
manual test (web vitest 176 / server node:test 102 green throughout).

* **Era identity & header v2:** every era mints a RANDOM 64-bit `chainId` (not
  derived from the chain key) plus a dedicated 256-bit `metadataKey`. Message
  wrappers are versioned `{v:2, chainId, header.n}` — the legacy `keyId = CK[0:8]` is gone from v2 wrappers; v1/v0 readers kept for prod data.
* **Metadata out of the chain:** metadata v2 =
  `{v:2, kind:'group_metadata', chainId, ct (XChaCha), signature, senderId, senderDeviceKey}` — encrypted with the era `metadataKey` carried inside the
  distribution envelope `[0x02][chainId(8)][u32 iter][CK(32)][metadataKey(32)]`
  (77 bytes, `pq_box_seal` per device). The position-twinning / sender-state
  restore hacks are impossible by construction.
* **One distribution path:** create/rotate/redistribute/fulfill/request-reply
  all funnel through `sendGroupSenderKeyDistribution` → `group:fulfilled_key`
  → `session:new_key` → `storeReceivedSessionKey`; duplicated seal loops
  deleted.
* **Receiver states ala `SenderKeyRecord`:** one per
  `(conversation, senderDeviceKey)` (device-keyed — stable across pseudonym
  rotations), states carry `chainId`/`eraCK`/`metadataKey`/`signingKey`,
  skipped message keys live inside the record, old eras are archived (max 5,
  `MAX_SENDER_KEY_STATES`); routing goes through the pure `pickChainState`
  helper — no cross-era guessing. Replay of a same-era distribution is a
  no-op (`isSameEraDistribution`); key request routing resolves the fulfiller
  by `targetDeviceKey` server-side so members without metadata can reach
  every sender.
* **Audit fixes (2026-10-05):** `listGroupReceiverStates` now returns
  `metadataKey` (metadata v2 failed with the state present — critical);
  skip-own GROUP_KEY compares the device identity key (cross-device group
  sync fixed); offline GROUP_KEY paths forward `senderSigningKey`;
  `PROTOCOL_RESET` no longer queries a nonexistent Dexie compound index; PCS
  metadata re-encryption supports roster v3 without downgrading it.
* **Distribution stability:** the signing-key fallback in group decryption
  fetched prekey bundles **per incoming message**, burning the OTPK fetch
  quota (30/pair/day, fail-closed 429) — one tripped pair disabled ALL bulk
  bundle fetches for that account, so key distributions came out empty and
  recipients sat in `waiting_for_key`. The fetch is now guarded by
  `!keyToUse` (zero API calls on the hot path).
* **Era hygiene on rotation:** `rotateGroupKey` replaces only the local
  sender state (receiver states, era archives and skipped keys survive —
  old-era messages stay readable); the self-receiver state carries
  `signingKey` (a writer can re-read its own metadata blob); rotation emits
  `metadata:updated` so members receive the new blob + roster in real time;
  roster changes no longer force-rotate the sender key (era churn).
* **Forward secrecy of pre-join eras (by design):** messages from eras a
  member never possessed stay undecryptable; the unknown-era key request runs
  once per chainId instead of looping request→timeout on every re-decrypt
  sweep. Stale persisted `METADATA_UPDATED` replays can no longer regress a
  newer, already-decrypted metadata blob in the store.

### 🔁 1:1 DR protocol — self-heal handshake + header slimming (2026-10-05)

Follow-up to the 1:1 audit against libsignal: two structural gaps closed,
decisions signed off by the maintainer (breaking changes allowed — all clients
must be ≥ 2.7.0).

* **x3dh-until-confirmed:** the initiator re-attaches the X3DH handshake to
  every outgoing message until the first incoming reply decrypts under the
  current session (`peerSessionConfirmed` client-side flag on the DR state).
  A lost/expired first message — the only carrier of the handshake — no longer
  wedges the conversation in permanent `waiting_for_ratchet_state`: the peer
  derives from any later message. Re-derivation is deterministic, so it
re-syncs to the same chain safely. A copy of the handshake is stored in state
  (`pendingHandshake`) and re-pasted each persist
  (`attachClientProtocolFields` — serializeState worker strips outer fields).
* **Ratchet ack + omit-ct:** the sealed payload now carries `ackKem` (the
  sender's current `KEMr`), authenticated by the AEAD. Once the peer's ack
  matches the current chain, the sender **omits the 1120-byte KEM `ct`** from
  the DR header (~1.5 KB saved per message on the wire). Receivers that have
  not stepped still receive `ct`. A new chain whose header lacks `ct` is
  rejected **before any state mutation** (`Missing ratchet key material`) and
  enters the archived-session fallback — the previous partial-step path (which
  corrupted `KEMr`/`Nr` without new chain material) is gone.
* **DR session archive: 1 slot → 3-slot FIFO** (`#archived_0..2`, legacy
  `#archived` auto-migrated) — messages arriving 2+ DH-steps late survive even
  when the skipped-key LRU (200/conv) has evicted them; the decrypt fallback
  tries every archived slot in order.
* **Pure helpers + tests:** protocol decisions extracted to
  `web/src/lib/drProtocol.ts` (handshake inclusion, omit-ct rule, ack
  extraction, client-field re-attachment) with 14 vitest cases — total web
  suite 190. `dr_init_bob` now serializes an explicit empty `skippedKeys` map
  (shape symmetry with `dr_init_alice`).
* **Own-echo self-decrypt fixed (2026-10-05):** every outgoing 1:1 message
  logged `Self-decrypt failed with stored key` and fell through to the DR
  path (own-chain mismatch → `[Decrypt] Failed`; UI survived only via the
  Shield local copy). Root cause: DR/group ciphertexts carry **padded**
  plaintext (8KB + `0x80` marker + zero-fill) and the raw
  `secretbox_open_easy` call sites (messagePipeline self-decrypt + the
  MK-cache/skipped-key paths in `crypto.ts`) decoded the buffer directly —
  `sodium.to_string`'s fatal TextDecoder throws on the `0x80` byte. New pure
  helper `trimPaddedPlaintext` (mirror of the worker's `unpadBuffer`, 5 unit
  tests) trims the padding before decode; passthrough for non-padded legacy
  payloads.
* **Omit-ct scope (measured, 2026-10-05):** in a strictly alternating
  conversation the ack always references the peer's **previous** chain (every
  incoming message carries a fresh `kemPk`, forcing a ratchet step), so `ct`
  is omitted only on **burst sends** (2+ messages in one chain before the
  peer's next message). Verified in the 3-browser log: all alternating
  messages correctly carried `ct`; the mechanism stays for bursts and its
  guard fixed the latent partial-step corruption path.
* **Deliberately unchanged:** used skipped keys are never deleted (MK-persist,
  reload/kick+re-add decryptability) and `MAX_SKIP` stays 1000 (libsignal's
  25 000 considered too loose for NYX's threat model).

### 🌫️ T4 — Cover Traffic (doc 26.10)
* **Application-Level Filler:** Opt-in per group. Cover messages traverse the
  FULL pipeline (sendMessage → sidecar → redisBridge → Postgres → recipient
  decrypt) with bit-for-bit identical metadata (tempId, deleteSecret,
  identical TTL distribution, 8KB padding, pseudonyms) and differ only in the
  encrypted payload (`{ type: 'COVER', ts }`); receivers drop them after
  decryption (mirroring GHOST_SYNC: no bubble, no vault, no preview, no push).
  Complements the existing wire-level chaff (opcode 0x00).
* **Poisson Scheduling:** Independent per-conversation process
  (Δ = -ln(U)/λ clamped [10s, 15min], λ = 0.5/min default), memoryless
  resampling, no inter-member coordination — real sends hide by superposition.
  Skipped ticks (hidden tab / disconnected) are not queued.
* **Cover Yields to Real (26.10.4):** real sends are tracked in a rolling
  60s window; cover backs off as the shared `chat_message` bucket fills
  (soft cap 118/min after the 27.2.4 recalibration) — real traffic is never
  throttled by cover.
* **Honest UX (26.10.5):** per-group toggle in Group Info showing the ~5.6
  MB/day estimate before enabling; global master kill-switch in Settings
  (Privacy Shield module, with live "N group(s) armed" status); i18n in all
  four locales. Cover advancing the sender-key chain means chain index N no
  longer maps to real message counts (by design).
* **Burners Default Maximum (26.10.5 Q5):** burner conversations (1:1,
  `burner_<hex>`) emit cover traffic from day one without opt-in — the
  scheduler treats every `burner_*` id as opted-in (master kill-switch still
  wins), the conversation store subscription arms new/recovered burners live,
  and the burner DR receive path drops `COVER` payloads after decryption
  (`isCoverPayload`; the burner path bypasses `parseSilent`). Maximum status
  is derivative of the id prefix: never persisted, never sent to the server.
  Burner sends also stay out of the cover backoff accounting (no shared
  `chat_message` bucket).
* **Maximum Bundle Completed (26.10.5):** the per-group Maximum switch now
  bundles **ephemeral receipts** alongside cover traffic — receipts in
  opted-in groups (and all burners, 26.10.7) are released with a random
  0–45s jitter (`scheduleEphemeralReceipt`), decorrelating read-time from
  open-time; the toggle, burners included, is client-local. Batched/jittered
  release for message payloads remains a future bundle addition.

### 🧪 Tests (this tier set)
* Server: 90 total — T1 pseudonym storage/relay/unsend, T3a receipt
  persistence & broadcast (incl. 1:1 isolation and self-read skip), T3b
  token-first schema/sync/revocation contract, T2 pairwise-only rejection,
  T2 OFFLINE-KEY (fulfilled_key persisted as SYSTEM GROUP_KEY for offline
  catch-up), 26.8.1 blind RSA credentials (roundtrip, serial parity, issuance
  quota, sync presentation, verify rejections).
* Web: 143 total — pseudonym map helpers, pairwise key delivery wire
  contract, cover-traffic Poisson sampling/scheduler/backoff (incl. burner
  default-Maximum arming, master-switch precedence, `isCoverPayload`,
  `collectCoverArmedIds`), ephemeral-receipt gating and jitter scheduling,
  GROUP_KEY and COVER silent-payload guards.

## 🔒 [Unreleased] - 2026-09-25

Reliability, privacy, and multi-account hardening pass: eliminates silent
message loss on flaky networks, closes two identity-mixing bugs (biometric
vault and auto-unlock key scoping), removes the last third-party telemetry
surfaces, and locks previously-untested server contracts behind regression
tests. No schema migration and no new required environment variables.

### Fixed
* **Unread Badge Re-appearing (#98):** One message could raise the unread
  badge more than once — live `message:new` events were processed by two
  call sites, and re-delivered/edited old messages re-incremented the
  counter. A per-session per-message watermark now guarantees each message
  increments the badge at most once (covered by unit tests).

### 🚀 Reliability & Realtime
* **Idempotent Message Send:** Retries after a lost ACK (5s offline-queue / 15s
  emit timeout) no longer create duplicates. The server reserves a Redis slot
  (`SET NX`, 24h TTL) keyed by `deviceId + tempId`; duplicate sends receive an
  ACK replaying the original message instead of inserting again. Fail-open if
  Redis is unavailable.
* **Cursor Pagination for Offline Catch-Up:** `GET /api/messages/:conversationId`
  supports `?before=` keyset pagination (clamped to the 14-day retention window)
  and returns `hasMore`/`nextCursor`. Clients backfill up to 4×250 messages per
  reconnect and fall back to server pages on scroll — a user offline for days
  in an active group no longer silently misses everything past the first 250.
* **Offline Message Loss (Receipts):** Read receipts no longer delete ciphertext
  immediately; a 24-hour one-shot grace window keeps messages retrievable by
  devices that were offline when they were read elsewhere.
* **Batched Read Receipts:** Plural `messages:mark_as_read` now processes up to
  100 receipts with 4 queries total instead of 2-3 per message — kills the N+1
  spike when opening a busy group on the 1-core VPS. The client now actually
  sends the plural event (chunks of 100) on both transports, and the socket.io
  fallback registers all `messages:mark_*` events (previously WT-only).
  Opaque Mailbox preserved via a per-message `targets` map so 1:1
  sealed-sender notifications still reach the sender.
* **WSS Gateway Parity:** The socket.io fallback now registers all 24 KEY_SYNC
  events through a single exported `WSS_KEYS_SYNC_EVENTS` list and forwards
  `msgId` for ACK correlation, matching the WebTransport path. A new parity
  test cross-checks the gateway against `handleKeySync`'s switch cases and
  forces future divergences to be reviewed or explicitly documented.
* **Collision-Resistant tempId:** Multi-tab message composition could mint
  identical tempIds; with server dedupe that silently swallowed one message.
  New scheme packs 53 JS-safe bits (`epoch-seconds | per-tab counter | boot-random`) — duplicate-free up to 4096 msg/s/tab, valid until ~2106.
  Retry-with-same-tempId contract unchanged.

### 🔒 Privacy & Security
* **Third-Party Telemetry & AI Removal:** Removed end-to-end: the AI Smart Reply
  proxy (decrypted plaintext never leaves the device anymore, even opt-in),
  Sentry crash reporting (errors stay in local pm2 logs), the Gemini
  dependency, and all dead config (`SENTRY_*`, `GEMINI_API_KEY`,
  `VITE_SENTRY_DSN`, `VITE_WS_URL`, `VITE_CHAT_SECRET`, legacy S3/Supabase).
* **Biometric Vault per-Credential:** The biometric vault moved from a single
  per-origin entry (`nyx_bio_vault`) to a map keyed by WebAuthn credential ID
  (`nyx_bio_vault_v2`). Two accounts enrolling biometrics on the same browser no
  longer overwrite each other; corrupt credentials are removed selectively.
* **Biometric Unlock Is RAM-Only:** Biometric unlock regenerates keys into
  memory via the recovery phrase without touching the password-encrypted
  bundle in IndexedDB — fixing the regression where biometric login made the
  next password login fail with "incorrect password".
* **Per-User Auto-Unlock Key:** The sessionStorage auto-unlock key is scoped
  `nyx_device_auto_unlock_key:<userId>` instead of a single global slot, so
  alternating accounts in one tab can neither clobber nor decrypt with each
  other's keys. Legacy global keys are still read for migration. Also fixes a
  latent storage bug where short obfuscated keys were returned raw by the old
  legacy-value heuristic.
* **Server-Side Encrypted-Keys Sync:** The device's `encryptedPrivateKey` copy
  was only written on register/login/recover — key rotation left a stale
  identity bundle that broke blind logins on new devices. `POST /api/keys/prekey-bundle` now accepts `encryptedPrivateKeys` (optional,
  backward compatible) and updates the device row in the same transaction;
  the client sends the latest copy on every bundle upload.
* **Crypto-Only Payments:** Removed the fiat rail entirely (Tripay checkout
  `POST /create`, its `POST /webhook` callback, and the Midtrans-branded UI
  strings). Even with an anonymous alias, fiat rails create a financial paper
  trail that contradicts the zero-knowledge promise. NOWPayments (crypto) is
  now the only payment method; `TRIPAY_*` env vars are no longer read.

### 🧹 Cleanup
* **Dead Locale Namespaces:** Removed `privacy`, `help`, and `landing` JSON
  (4 languages) from the web app — unreferenced by `i18n.ts` and stale copies
  of the marketing site's (more current) locale files; they only bloated the
  service-worker precache. Dead orphan component `EncryptionStatusNotification`
  (localStorage-era contract) removed with its i18n keys.
* **Docs Sync:** Purged all stale AI smart-reply / Sentry references from the
  docs tree; CHANGELOG's Smart Reply entry annotated as removed rather than
  deleted. Prekey-bundle docs updated for the new sync field.

### 🧪 Tests
* Server: +11 tests (send dedupe, batch receipts, encrypted-keys sync, WSS
  parity) — 64 total, all without Postgres/Redis.
* Web: +12 tests (bio vault v2, biometric RAM-unlock contract, auto-unlock
  scoping, tempId collision) — 101 total. Test mocks for `keyStorage` hardened
  against missing-export crashes; one-shot identity state now reset per test.

## 🔒 [2.6.5] - 2026-06-13

This update introduces the cutting-edge Binary WebTransport Handshake (NYX-BWH-V1), significantly optimizing Post-Quantum Cryptography performance. We have also hardened our security model by strictly enforcing Single-Active-Device policies and introducing Biometric Vault unlocks for seamless session recovery.

### 🚀 Protocol & Cryptography (NYX-BWH-V1)
* **Binary WebTransport Handshake:** Transitioned the PQX3DH handshake from JSON/Base64 to a packed raw binary format (`Uint8Array`). This reduces payload overhead by ~40% and drastically improves Time To First Chat (TTFC).
* **Zero-Copy Memory Transfers:** Web Workers (`crypto.worker` and `transport.worker`) now communicate using Transferable Objects (`ArrayBuffer`), allowing heavy X-Wing decapsulation to run without blocking the main UI thread.
* **Bi-directional Stream Pipeline:** The Rust Sidecar now handles dedicated, continuous bidirectional streams specifically for binary handshakes (OpCode `0x0A`), featuring immediate ACK frames to handle aggressive UDP backpressure.

### 🔒 Security & Identity Hardening
* **Single-Active-Device Enforcement:** To eliminate cryptographic "Split-Brain" scenarios, accounts are now strictly limited to one active device per account. Logging into a new device automatically revokes all previous refresh tokens and sessions.
* **Better biometric Vault Unlock:** Integrated WebAuthn PRF. Users can now securely unlock their local vault and decrypt session keys using device biometrics (FaceID/TouchID) instead of manually typing their password.
* **Sandbox Search Bypass:** Unverified accounts in Sandbox Mode can now bypass search restrictions by providing the exact 43-character Base64URL Hash ID of a contact.
* **Out-of-Band (OOB) Profile Exchange:** Profile sharing URLs now bundle the `id` and `encryptedProfile` payload (`?u=...&i=...&p=...`), allowing immediate peer connection without requiring an initial round-trip to the server.

### 📁 Media & UI/UX Improvements
* **Optimistic Local Previews:** Media rendering components (`LazyImage`, `FileAttachment`, `VoiceMessagePlayer`) now intelligently bypass the decryption pipeline for local, unencrypted blob URLs, instantly rendering sent attachments.
* **Image Editor Refinements:** Rewrote the canvas composition engine. SVG strokes are now accurately drawn onto a high-res background bitmap before exporting, preserving original image dimensions and aspect ratios.
* **Interface Cleanup:** Added iOS safe-area utilities (`pt-safe`, `pb-safe`) for edge-to-edge screens. Wrapped `ImageEditorModal` and `AttachmentCropperModal` in React `<Portal>` to fix stacking context issues. Removed legacy multi-device UI components.
* **Post-Quantum Badges:** Replaced manual Paranoid Mode toggles with automated "X-Wing Post-Quantum" status badges in the User Info panel.

### 🐛 Bug Fixes & Stability
* **Redis PubSub Self-Relay:** Fixed an issue where the sender's own active sessions weren't receiving chat message broadcasts over the Redis bridge (push notifications are still correctly suppressed for self).
* **Cloud Storage Cleanup:** Fixed an R2 bucket cleanup bug that caused user avatar and media artifacts to be orphaned upon account deletion.
* **Database Migration:** Upgraded the local `NyxDatabase` (IndexedDB) to version 4, gracefully migrating legacy `pqDrSessions` into `pqDrSessionsV2` using robust composite keys.
* **Group Ratchet State:** Added the `requiresImmediateRotation` flag to `GroupSenderState` and improved fallback logic for fetching older skipped message keys missing the `senderDeviceKey`.
* **Memory Leak Prevention:** Improved `MessageInput`'s file preview manager to strictly track and execute `URL.revokeObjectURL()` on deleted or modified attachments, preventing RAM bloat.

## 🔒 [2.6.4] - 2026-06-06

This major update introduces a high-performance networking architecture using WebTransport (HTTP/3), a secure hybrid storage system for attachments, and significant hardening of the anonymous Burner Chat experience.

### 🚀 Core Architecture
* **WebTransport & Rust Sidecar:** Migrated the real-time communication pipeline to WebTransport (HTTP/3 QUIC) powered by a dedicated Rust sidecar server. This provides lower latency, improved reliability in unstable networks, and better CPU efficiency.
* **Hybrid OPFS Storage:** Implemented a new secure storage system using the Origin Private File System (OPFS). Encrypted ciphertext blobs are now cached locally, drastically reducing bandwidth consumption and improving media load times while maintaining a Zero Trace model.

### 🔥 Burner Chat (Guest Mode) Enhancements
* **Anonymous Authentication:** Introduced a new anonymous guest authentication flow specifically for Burner Chat, providing temporary JWTs and seamless WebTransport token integration.
* **Encryption State Sync:** Resolved "Split-Brain" scenarios in guest sessions, ensuring both sides maintain consistent cryptographic states even after browser reloads.
* **Session Hardening:** Fixed several critical bugs in the burner flow, including socket crashes, Redis adapter leaks, and incorrect device fetching logic for ephemeral users.

### 🐛 Bug Fixes & Stability
* **E2EE Key Management:** Optimized key transaction queues and fixed multi-device key request loops. Corrected target device selection for system key requests and restored missing socket events.
* **UI Clean-up:** Fixed a regression where system control messages (like `GROUP_KEY`) were leaking into the chat UI.
* **API Optimization:** Prevented API call spamming on the frontend and fixed unsafe type assertions in the core message processor.
* **Message Logic:** Improved message deletion consistency and sender key distribution reliability for offline participants.

### 🎨 UI/UX Improvements
* **Media Interaction:** Added discreet download buttons to image bubbles, file attachments, and the voice message player. Redesigned the Lightbox with integrated download actions.
* **System Health:** Introduced a new System Status UI with a modern banner look and full internationalization (i18n) support.
* **Responsiveness:** Fixed layout overflow issues in the Voice Message Player and improved image rendering consistency.

### 🛠️ Infrastructure & CI
* **VPS Migration:** Successfully migrated production services to a new VPS infrastructure.
* **Deployment Pipeline:** Prepared new CI/CD workflows and enforced stricter git commit rules for codebase integrity.
* **Cleanup:** Standardized `.gitignore` rules and removed legacy untracked artifacts.

---

## Archive — pre-open-source history

Entries below this line describe versions released before the open-source
cleanup and are kept for history only. Features named there (paid tiers,
subscriptions, payment rails, hosted AI) no longer exist in this repository.

## 🔒 [2.6.3] - 2026-05-26

This release introduces new monetization features, seamless integrations, and addresses critical E2EE and infrastructure stability issues.

### ✨ New Features
* **Subscriptions & Pro Tier:** Integrated a comprehensive subscription feature with the first implementation of the Pro tier. Added new crypto payment methods and corresponding localization updates.
* **Integrations:** Introduced a new iframe integration and SDK initialization for embedded chat experiences.

### 🐛 Bug Fixes & Stability
* **E2EE & Offline Sync:** Enforced a fresh public key fetch for system key requests and improved offline key catch-up robustness for the sender key protocol.
* **Security & Type Safety:** Addressed essential bug and vulnerability findings, fixed CSRF vulnerabilities for Snap, tightened Auth SafeUser validation, and resolved leftover unsafe (`any`) types from previous implementations (e.g., Midtrans integration).
* **General Fixes:** Fixed message ordering logic on the web, corrected link preview typos on the server, and applied minor stability improvements to the iframe and SDK.
* **Infrastructure:** Wrapped the socket connect listener in a try-catch with silent token refresh on 401 Unauthorized errors, and added `.mjs` MIME type mapping to Nginx.

### 🛠️ Maintenance & Testing
* **Documentation & Policies:** Updated the refund policy and marketing page documentation.
* **Dependencies & Tooling:** Updated minor version dependencies across the web, marketing, and server workspaces. Migrated marketing pages to PostCSS and implemented a new development runner (`tsx` watch).

## 🔒 [2.6.2] - 2026-05-01

This update marks the completion of our transition to a fully Post-Quantum Hardened architecture. We have finalized the migration to `libsodium-wrappers` as our primary cryptographic provider and implemented rigorous security patches across the entire application layer.

### 🛡️ Security & Cryptography
* **Full Libsodium Migration:** Completed the migration of all cryptographic operations to `libsodium-wrappers`. Eliminated all remnants of the WebCrypto API (`crypto.randomUUID`, `crypto.subtle`) for core security functions to ensure a single, audited source of truth.
* **Post-Quantum Hardening:** Enforced ML-KEM-768 (X-Wing) hybrid key exchange across all messaging protocols.
* **Dynamic Sender Key Rotation:** Implemented a new smart rotation system for Sender Keys to maintain Post-Compromise Security (PCS), specifically hardening the unified Fan-Out architecture used for both 1-on-1 and group chats.
* **Cryptographic App Lock:** Strengthened the "App Lock" by moving auto-unlock keys to `sessionStorage` (ephemeral) and implementing a memory-level wipe that clears private keys from RAM when the app loses focus.
* **XSS & DOM Hardening:** Implemented specialized SVG sanitization for decrypted attachments and hardened the Markdown parser to block `javascript:` protocol execution in links.
* **Paranoid Mode (PQ-DR):** Introduced "Paranoid Mode" (Post-Quantum Double Ratchet) for 1-on-1 messaging, providing a higher tier of security against future quantum threats.

### ✨ New Features
* **Stable Burner Chat:** Released the first stable version of Burner Chat sessions, providing a highly ephemeral and anonymous communication channel via secure link-based handshakes.
* **Protocol Signaling:** Added dynamic protocol switch messaging to support seamless upgrades to PQC-hardened sessions.

### 🐛 Bug Fixes & Stability
* **Crypto Engine Reliability:** Fixed critical bugs in the PQC chain derivation and resolved race conditions in the key rotation sender state.
* **Optimistic UI Timeout:** Added a 15-second timeout to all message-sending socket events, ensuring the UI correctly transitions to a "FAILED" state during network interruptions.
* **Data Leakage Prevention:** Implemented `sanitizeErrorLog` to ensure that private keys, plaintext, or sensitive JSON metadata never leak into the browser console or UI toast notifications.
* **Force Device Revocation:** Fixed a loophole where revoked devices could remain connected via Socket.IO; the server now enforces immediate disconnection upon device removal.

### 🛠️ Maintenance & Testing
* **Deep Security Audit:** Completed a comprehensive E2E security audit covering the UI, Zustand stores, and the Web Worker-based crypto engine.
* **PQC Testing:** Integrated new cryptographic tests specifically for ML-KEM-768 and X-Wing constructs to ensure long-term stability and backward compatibility of keys.

## 🔒 [2.6.1] - 2026-04-24

This maintenance release focuses on absolute Zero-Knowledge integrity and Post-Quantum hardening. We have completely removed the server's role in cryptographic key generation, ensuring the backend remains a blind relay that never touches plaintext keys.

### 🛡️ Security & Cryptography
* **Pure Blind Relay Architecture:** Stripped all key generation (`sodium.crypto_secretbox_keygen`) and encryption (`crypto_box_seal`) from the server. The backend now only routes and stores opaque, client-encrypted blobs.
* **Client-Authoritative Key Distribution:** Key rotation is now managed exclusively by the client. The initiator client generates the `sessionKey` locally and distributes it to all group members via hybrid **ML-KEM-768 (Post-Quantum)** + X25519 (X-Wing construct).
* **Privacy Hardening:** Patched potential leaks of IP addresses and device names.
* **Network Security:** Implemented strict rate-limiting for WebRTC signaling and fixed zombie socket connection cleanup.
* **Database Integrity:** Migrated all key storage types in Prisma to `Bytes` (Buffer) for consistent binary handling.

### 🐛 Bug Fixes & Stability
* **Fatal Crash Prevention:** Replaced dangerous non-null assertions and unsafe `parseInt` logic in the local vault hex-parsing utility to prevent "White Screen" crashes during Argon2id verification.
* **UI Logic:** Fixed bugs in the UI reply bubble logic to ensure consistent rendering of message threads.
* **Socket Reliability:** Resolved race conditions in push notifications for multi-device environments.
* **Crypto Validation:** Hardened Zod schemas for cryptographic payloads to prevent malformed packet injection.

### 🛠️ Maintenance & Testing
* **E2EE Testing Framework:** Fully integrated **Playwright** for comprehensive end-to-end (E2E) cryptographic testing.
* **Localization:** Conducted a major update to the localization library, stores, and hooks to support expanded multi-language features.
* **Clean Up:** Removed obsolete unit tests that relied on legacy, non-PQC architectures.
* **Dependencies:** Bumped `axios` and various frontend/backend packages to resolve vulnerabilities and improve performance.

## 🚀 [v2.6.0] - 2026-04-11

This release brings one of the most significant architectural updates to Nyx Chat. We have completely rewritten the core cryptographic engine to support multiple simultaneous devices, ensuring you stay connected everywhere without compromising End-to-End Encryption (E2EE) privacy.

### ✨ New Features
* **Linked Devices (Multi-Device Support):** Your account can now be linked to multiple devices simultaneously. Each device maintains its own secure cryptographic identity, powered by our new *Fan-Out Sender Key* architecture.
* **History Sync & Vault Management:** Seamlessly synchronize your chat history across linked devices via E2EE, complete with a revamped export/import system for the Local Vault.

### 🐛 Bug Fixes
* **Cryptography & Synchronization:** Fixed decryption failures on group metadata and perfected Message Key distribution across multi-device environments.
* **Database / IndexedDB:** Resolved an issue where exporting/importing the vault and reloading messages resulted in empty chat bubbles.
* **WebRTC & Calls:** Fixed bugs during call initialization and ensured the wakelock feature (preventing the screen from sleeping) works correctly during active audio/video calls.
* **Notifications:** Push notifications are now strictly managed per-device to prevent conflicts or missing alerts across different active sessions.
* **Marketing Site:** Fixed multi-language routing (`lang` page) on the Astro marketing site.

### 🛡️ Security & Under the Hood
* **Security Patches:** Resolved severity findings from static analysis (CodeQL), including preventing multiple log injection vulnerabilities.
* **Type Safety:** Conducted a massive cleanup and refinement of TypeScript definitions to make the codebase more resilient against runtime errors.
* **Dependency Updates:** Addressed Dependabot security alerts by bumping Vite to a secure branch, along with ESLint and various other core backend and frontend dependencies.
* **Internal:** Cleaned up dozens of internal multi-device testing commits to keep the git history clean.

## [2.5.5] - 2026-04-04

### 🚀 Key Features & Architectural Changes
- **Pure Store-and-Forward E2EE Architecture:** Completely eliminated long-term message storage on the server. Messages are now strictly ephemeral on the backend, existing only to be routed, and are instantly destroyed once the recipient acknowledges delivery.
- **Unified Local Database (Dexie):** Refactored all raw IndexedDB usage to use `dexie`, vastly improving local query performance, code readability, and data integrity for the Shadow Vault.
- **Zero-Knowledge Default Avatars:** Removed the third-party dependency on `dicebear.com` for generating default avatars. Avatars are now generated locally on the client using initials and deterministic colors, preventing metadata leaks and improving UI load times.
- **Marketing Site Overhaul (Pure Astro):** Completely rebuilt the marketing pages (`/marketing`) using pure Astro. This drastically improves SEO, load speeds, and multi-language (i18n) handling.
- **TypeScript 6.x Upgrade & Strict Mode:** Upgraded the entire monorepo to TypeScript 6.x. Eliminated the usage of `any` across the stack, introducing a Single Source of Truth (SSOT) for shared DTOs, Socket payloads, and database mappers.

### 🛡️ Security & Privacy
- **DOM-Based XSS Prevention:** Patched a critical vulnerability in the Markdown parser. Raw HTML inputs (e.g., `<h1>`) are now safely converted to literal text rather than being stripped out or executed.
- **IDOR Prevention on View-Once Messages:** The server now strictly validates user participation before allowing `view_once_opened` socket events.
- **Strict WebRTC Payload Validation:** Added rigid runtime type checking for all WebRTC signaling payloads (`offer`, `answer`, `candidate`) to prevent UI crashes from malformed packets.
- **Legal & Compliance:** Removed inaccurate "HIPAA-ready" marketing claims to avoid compliance and legal risks, replacing them with accurate technical descriptors (e.g., *zero-knowledge, enterprise-grade security*).
- **Hall of Fame:** Added `faiqalfaruq` to `SECURITY.md` for responsibly disclosing the DOM-based XSS vulnerability.
- Updated multiple vulnerable dependencies including `serialize-javascript`, `lodash-es`, and `zod`.

### 🐛 Bug Fixes
- **E2EE Race Conditions:** Fixed a critical race condition where messages could be deleted from the server before being safely saved to the local IndexedDB.
- **Unsend Paradox:** Fixed an issue where the "Unsend" socket event failed to broadcast because it attempted to query a message that had already been deleted by the Store-and-Forward mechanism.
- **Story Viewer Timers:** Fixed bugs in the Story Viewer where the progress bar would run before the media was fully downloaded/decrypted. Video stories now correctly adapt their progress bar duration to the actual length of the video.
- **Edit Message Button:** Fixed a bug in Optimistic UI where the "Edit" button would disappear immediately after sending a message due to a mismatch in the `type` state.
- **Double Bubble & Desync:** Resolved various issues related to optimistic UI rendering, message bubble duplication, and read receipt (blue tick) synchronization between clients.
- **Tailwind Scanner in Astro:** Fixed an issue where Tailwind CSS v4 failed to scan utility classes within the new Astro marketing pages.
- **File Attachment Logic:** Improved file attachment handling for strict browsers (Firefox and Safari).

### ⚡ Performance & Optimizations
- **App Optimization Passes 1-6:** Conducted massive sweeps across the client application to reduce re-renders, optimize media loading, and improve React component lifecycles.
- **Offline Queue Reliability:** Enhanced the robustness of the offline message queue, ensuring precise retries and preventing duplicates upon reconnection.
- **Dependency Bumps:** Updated `pnpm/action-setup` to v5 and bumped various frontend and backend dependencies to their latest stable versions for better security and performance.


## [2.5.4] - 2026-03-24

This massive update brings a complete rewrite of our public-facing infrastructure, major architectural security enhancements ("The Grand Unification"), native WebRTC calls, the new Stories feature, and full internationalization. 

### 🚀 New Features
- **Next-Gen Marketing Pages (Astro):** Completely rewrote the landing, privacy, and help pages using pure Astro for zero-JS footprint, blazing-fast performance, and superior SEO/GEO.
- **Global Internationalization (i18n):** Added native multi-language support across the app and landing pages. Officially supporting Indonesian (`id`), Spanish (`es`), and Portuguese (Brazil) (`pt-BR`), complete with a dynamic Language Switcher.
- **Stories & Canvas Editor:** Introduced end-to-end encrypted Stories with complete privacy controls. Includes a native canvas image editor, dynamic crop modes, and attachment cropper.
- **WebRTC & TURN Server:** Implemented a dedicated TURN server and a new WebRTC P2P mesh topology for highly reliable, encrypted audio/video calls.
- **QR Connect:** New QR-based quick connect and peer discovery feature.
- **Manual State Sync:** Added a new "Desync" button for users to manually forcefully reconcile local and server message states.

### 🛡️ Architecture & Security ("The Grand Unification")
- **Full Strict Mode:** Enforced TypeScript `strict: true` across the entire frontend and backend monorepo.
- **Zod & Opaque Types:** Replaced loose types with Zod runtime shields and cryptographic opaque types to strictly validate all incoming/outgoing payloads.
- **Shared Package:** Extracted core types and validations into a new unified `@nyx/shared` package for flawless backend-frontend contract matching.
- **CodeQL Refactor:** Refactored GitHub CodeQL workflows for deeper security analysis.
- **Vulnerability Patches:** Resolved multiple critical/high severity findings, updated vulnerable dependencies via `pnpm` overrides (e.g., `flatted`, `undici`), and hardened socket payload shields.
- **Cryptography Enhancements:** Hardened X3DH protocol initiators and optimized cryptographic operations ordering via Proxy Web Workers.

### 💅 Polish & Improvements
- **SEO & IndexNow:** Implemented advanced SEO tags, GEO-hooks, and automated `IndexNow` pinging for faster search engine indexing.
- **Media Optimization:** Enhanced image loading logic (lazy loading, responsive sizing) and UI icon refinements.
- **Error Handling UI:** Redesigned error boundaries and fallback UIs for a smoother user experience during network failures.
- **Settings Expansion:** Added new dedicated UI toggles for Push Notifications within the Settings page.

### 🐛 Bug Fixes
- **Message State & Sync:** Fixed recurring issues with message desync, offline queue logic, and atomic increment errors between local IndexedDB and server state.
- **File Uploads:** Rewrote file upload sequence logic to prevent freezing and ensure proper metadata attachment.
- **Dynamic Island:** Fixed null message rendering bugs that caused the Dynamic Island navigation to crash.
- **Routing & Previews:** Fixed missing URL previews on reply messages and corrected React Router navigation edge cases in the Register flow.
- **Legal & Branding:** Corrected typos and formatting in the Privacy Policy, Licensing (AGPL/Commercial), and Trademark attributions.

## [2.3.0] - 2026-03-07

This release introduces the **"Tactical UX & Advanced Operations"** upgrade. It significantly elevates the user experience, media handling, and functional messaging capabilities while maintaining strict adherence to Zero-Knowledge and E2EE protocols.

### Advanced Messaging & E2EE Capabilities

* **E2EE Message Editing:** Users can now edit sent messages. Edits are transmitted securely as specialized encrypted JSON payloads (`{"type":"edit"}`) that retroactively overwrite the local IndexedDB state and append an `(edited)` label. The server remains completely blind to the edits.
* **Silent Drop (Ghost Messaging):** Long-pressing the send button reveals a "Send without sound" option. This feature uses a masked payload (`{"type":"silent"}`) to instruct the recipient's application to suppress ringtones and push notifications, allowing for discreet message delivery.
* **Expanded Tactical Reactions:** Upgraded the static reaction menu. Clicking the new "More" (`+`) button reveals a full Emoji Picker. This utilizes an isolated global event hijacking technique to map the dynamic emoji back to the specific E2EE message safely.
* **Tombstone Protocol (Ghost Placeholder Fix):** Fixed a critical E2EE synchronization bug where locally deleted messages would reappear as "Decryption failed" upon reload. Implemented a soft-delete tombstone pattern (`isDeletedLocal: true`) in the local vault to safely ignore server re-fetches.
* **Crypto Mutex Serialization:** Resolved a Double Ratchet race condition when bulk-sending files. Implemented a Promise-based Mutex queue (`acquireSendLock`) to strictly serialize concurrent E2EE operations, preventing Ratchet Counter (N) collisions.

### Media Handling & Staging

* **Media Staging Carousel:** Completely overhauled the file attachment flow. Selected files are now intercepted and held in a staging area (a horizontal carousel) above the text input. Users can review, cancel individual files, and add text before executing the final upload.
* **Dynamic HD Image Upload:** Added an "HD" toggle for media. Standard images undergo aggressive client-side compression (1MB/1080p limit), but enabling HD dynamically bypasses this constraint to allow high-fidelity image uploads (up to 10MB/4K).
* **Native Voice Note Compression:** Optimized the client-side `MediaRecorder`. Voice notes are now forced into the `audio/webm;codecs=opus` codec with a strictly throttled 16kbps bitrate, cutting audio file sizes by up to 80% with zero external dependencies.
* **SVG Structure Preserver:** Fixed a rendering bug where E2EE decrypted SVG blobs would collapse to zero dimensions in the Chat UI by enforcing structural aspect ratios and container constraints.

### Privacy & Security UX

* **Voice Anonymizer (Real-Time Distortion):** Introduced an "ANON" mode for Voice Notes. When toggled, it intercepts the microphone stream via the native Web Audio API, applying a real-time Ring Modulator (40Hz) and Lowpass Filter (800Hz) to deeply scramble and disguise the user's voice *before* encryption.
* **Privacy Cloak:** Added a tactical sensor toggle (Eye icon) in the main header. Activating it instantly applies a CSS blur and opacity filter over all chat list contents and message bubbles, physically protecting the screen from shoulder-surfers.
* **Biometric Identity Normalization:** Fixed WebAuthn initialization where authenticator prompts displayed random hex arrays. Normalized the User ID buffer for a cleaner OS-level biometric prompt and improved fallback routing when PRF keys desynchronize.

### Functional UX

* **Tactical Sweep (Bulk Delete):** Introduced a bulk selection mode. Users can enter "Select" mode via the context menu, tap checkboxes next to multiple messages, and execute a mass-deletion from their local IndexedDB via a dedicated tactical header.
* **Smart Message Truncation:** Extremely long text messages are now elegantly truncated to a maximum height. Instead of raw string slicing (which breaks Markdown), it utilizes CSS `mask-image` fade-out gradients and a "Read More / Show Less" toggle.

## [2.2.0] - 2026-02-26

This release introduces the "Pure Anonymity" architecture, completely decoupling the application from email and phone numbers. It establishes NYX as a Trust-Tier system with Zero-Knowledge principles at its core.

### The Great Decoupling (Pure Anonymity)
- **Email Removal:** Completely removed all email-related logic, columns, and dependencies from the database and backend. Registration and Login now use a **Blind Indexing** mechanism.
- **Blind Indexing:** Usernames are hashed client-side using Argon2id with a static salt before being sent to the server. The server stores only `usernameHash` and has no knowledge of the original username.
- **No PII Storage:** The server database no longer contains any Personally Identifiable Information (PII). `name`, `avatarUrl`, and `description` are encrypted client-side.

### Trust-Tier System (The Sandbox)
- **Sandbox Mode:** New accounts start in "Sandbox Mode" (Unverified) by default to prevent spam.
- **Gatekeeper:** Implemented strict server-side rate limiting for unverified users:
  - Max 5 messages/minute.
  - No group creation allowed.
  - Max 3 new private conversations per day.
  - Search results limited to 3 items.
- **VIP Upgrade:** Users can upgrade to "Verified" status (VIP) via:
  - **Biometric Verification:** Instant upgrade using WebAuthn (Fingerprint/FaceID).
  - **Proof of Work (PoW):** A privacy-friendly alternative where users solve a cryptographic puzzle (SHA-256 mining) in the browser to prove they are human.

### Security & Cryptography
- **Profile Encryption:** User profiles (Name, Bio, Avatar) are now encrypted client-side using a symmetric `ProfileKey`. This key is securely exchanged via the Double Ratchet header in the first message to a new contact. The server only stores `encryptedProfile`.
- **WebAuthn PRF (Biometric Vault):** Implemented the WebAuthn Pseudo-Random Function (PRF) extension. This allows users to decrypt their local key vault (containing the Recovery Phrase) using only their biometric authentication, enabling a true passwordless login experience.
- **Zero-Knowledge Recovery:** Account recovery now uses a cryptographic signature derived from the 24-word phrase to authorize password resets, without ever revealing the phrase to the server.
- **Device Migration Tunnel:** Added a secure, direct WebSocket tunnel for transferring account data from an old device to a new one via QR code, bypassing the need for cloud backups.

### Infrastructure
- **Cloudflare R2 Hardening:** Fixed critical CORS issues with AWS SDK v3 by disabling checksum calculation and enforcing path-style URLs for compatibility with Cloudflare R2.
- **Redis Integration:** Expanded Redis usage for PoW challenges, Sandbox rate limiting, and ephemeral state management.

### UI/UX
- **Settings Overhaul:** Redesigned the Settings page to display Trust Tier status (Verified/Sandboxed) and manage the new security features (Vault Export/Import, Biometric Setup).
- **Registration Flow:** Updated the registration process to offer immediate Biometric Verification for VIP status.
- **Visual Feedback:** Added visual indicators for Verified users in chat lists and profiles.

## [2.1.1] - 2026-02-22

### Privacy & Security
- **Reactions as Messages:** Replaced the legacy `MessageReaction` table with E2E encrypted messages. Reactions are now transmitted as secure messages and processed client-side, eliminating metadata leakage about user interactions.
- **Blind Attachments:** Implemented blind attachment protocol. File metadata (name, type, size, key) is now encrypted within the message payload. The server no longer stores `fileUrl` or file metadata in plaintext columns.
- **Backend Cleanup:** Removed `imageUrl`, `fileUrl`, `fileName`, `fileType`, `fileSize`, `duration`, and `fileKey` columns from the `Message` model in `schema.prisma`. Removed `MessageReaction` model.
- **Endpoint Hardening:** Removed legacy upload endpoints that saved file metadata. Updated `POST /api/messages` to reject file fields, accepting only encrypted content.

### Fixes
- **Reaction Deletion:** Fixed 404 errors when deleting reactions by ensuring the correct server-side Message ID is used instead of the local optimistic ID.
- **Decryption Reliability:** Fixed race conditions where messages appeared as "Legacy Message Unreadable" or "Waiting for key" by implementing robust re-decryption logic with a slight delay to allow key storage.
- **Chat List Preview:** Fixed issue where reactions appeared as raw JSON in the chat list preview. Now displays "Reacted [Emoji]" or the last actual message.
- **Frontend Refactor:** Unified upload logic in `messageInput.ts` to support blind attachments for both file uploads and voice notes.

### Infrastructure
- **Database:** Schema simplified by removing file-related columns and the reaction table. (Requires migration: `npx prisma migrate dev`).

## [2.1.0] - 2026-02-21

This release establishes NYX as a "Paranoia-Level" secure messaging platform. It introduces a Hardened Encryption protocol (XChaCha20), eliminates all forms of user tracking, and secures the application infrastructure against advanced attacks.

### Security Hardening (Paranoia Level)

-   **XChaCha20-Poly1305 Migration:**
    -   **Hard Migration:** Replaced the legacy XSalsa20-Poly1305 cipher with the modern, high-performance **XChaCha20-Poly1305** stream cipher for all new message encryption.
    -   **Mobile Optimization:** Leverages XChaCha20's superior performance on ARM-based mobile devices.
    -   **Clean Break:** Old messages encrypted with XSalsa20 are intentionally rendered unreadable to ensure a clean cryptographic state moving forward.
-   **Privacy-First Architecture:**
    -   **Zero Analytics:** Removed all tracking scripts (`Google Analytics`, `Vercel Analytics`, `Hotjar`) and dependencies.
    -   **Metadata Protection:** Disabled Service Worker API caching to prevent metadata leakage in browser storage.
    -   **IP Anonymization:** Server now **hashes IP addresses** (SHA-256) before storing them in the refresh token table, preventing long-term tracking of user locations.
-   **Frontend Defense:**
    -   **XSS Proofing:** Replaced the custom markdown parser with `react-markdown` and `rehype-sanitize`, strictly sanitizing all HTML output to prevent Cross-Site Scripting (XSS).
    -   **Strict CSP:** Implemented a rigorous Content Security Policy (CSP) that blocks all unauthorized scripts, analytics, and unsafe evaluations (except necessary WASM).
-   **Backend Defense:**
    -   **DoS Protection:** Implemented a **Split Body Parser** strategy. General API endpoints are now strictly limited to `100kb` payloads, while file uploads are isolated with a `15mb` limit.
    -   **Rate Limiting:** Added Redis-backed rate limiting to critical WebSocket events (`join`, `message`, `typing`) to prevent socket flooding.
    -   **Input Validation:** Enforced strict `Zod` schema validation on all critical message and reaction endpoints.

### Changed

-   **Nginx Configuration:**
    -   Updated `nginx.conf` for VPS deployment (Port 3000, Proxy to Localhost).
    -   Hardened security headers: `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy`.
    -   Disabled Gzip compression for `application/json` to mitigate BREACH attacks on encrypted API responses.
-   **Supply Chain:**
    -   Audited and fixed all critical NPM vulnerabilities via `pnpm.overrides`.
    -   Removed unused and bloated dependencies: `multer`, `crypto-js`, `@types/helmet`, `bcrypt`.

## [2.0.0] - 2026-02-10

This landmark release transforms NYX into a "Fortress of Privacy" with a completely re-architected security model, introduces AI-powered features, and achieves full compliance transparency. It represents the biggest leap in security and capability since the project's inception.

### Security Architecture Overhaul (The "Cloud Vault" Upgrade)

-   **IndexedDB Key Storage:** Migrated all cryptographic key storage from vulnerable `localStorage` to an isolated **IndexedDB** instance (`keychain-db-${userId}`). This mitigates XSS risks and allows for secure multi-user login on the same device.
-   **Encrypted Key Sync (Cloud Vault):** Implemented a "Zero-Knowledge" synchronization system. Encrypted private keys are now securely backed up to the server during registration and automatically restored upon login. This allows users to access their encrypted chats on new devices simply by logging in with their password, eliminating the need for manual manual restores while maintaining full E2EE.
-   **Argon2 Hashing:** Upgraded the backend password hashing algorithm from `bcrypt` to **Argon2id** for superior resistance against GPU-based brute-force attacks. Includes a seamless "lazy migration" system for existing users.
-   **Memory Wiping:** Implemented rigorous memory hygiene in the `crypto.worker.ts`. Sensitive variables (seeds, private keys) are now explicitly wiped using `sodium.memzero()` immediately after use to protect against RAM scraping attacks.
-   **Secure Logout:** The logout process now aggressively sanitizes the browser environment, wiping all local cryptographic material (Master Keys) while preserving the encrypted session database for future access.

### Added (New Features)

-   **AI Smart Reply (REMOVED in later releases):**
    -   A Gemini-powered smart reply suggestion feature existed in this version.
    -   It has since been fully removed in the name of maximum anonymity — no third-party AI service ever sees message content.
-   **Legal & Privacy Center:**
    -   Added a comprehensive `/privacy` page detailing the Data Policy, Terms of Service, and Security Architecture.
    -   Accessible from the Login/Register footer and the Settings menu.
-   **System Notifications:** Implemented persistent in-chat system banners to warn users about optimal security practices (e.g., ensuring both parties are online for the initial handshake).

### Changed

-   **Mobile Viewport Optimization:** Replaced `100vh` with `100dvh` (Dynamic Viewport Height) across the application (`App.tsx`, `index.css`). This finally resolves the notorious "floating address bar" issue on mobile browsers, ensuring the chat input is always visible.
-   **Profile Experience:**
    -   The Profile Page and User Info Modal now display **real-time** data, including the user's actual Public Identity Key (fingerprint) and online status.
    -   Email addresses are now visible on profiles if the user has opted to share them.

### Fixed

-   **CRITICAL: Key Rotation Signature Failure:** Fixed a major bug where rotating keys would break future conversations. The server now correctly updates the user's public `signingKey` during rotation, ensuring valid signature verification for new sessions.
-   **CRITICAL: Registration Race Condition:** Resolved a race condition where the application would attempt to bootstrap a session before the registration process completed, causing the newly generated keys to be wiped. Added safeguards to the `bootstrap` and `verifyEmail` flows.
-   **CRITICAL: Crypto Worker Type Errors:** Fixed deserialization issues in `crypto.worker.ts` that caused "unsupported input type" errors for `x3dh_initiator`, `crypto_box_seal_open`, and file encryption operations.
-   **Session Key Persistence:** Fixed a regression where logging out would delete session keys, making old chats unreadable upon re-login. The system now correctly preserves encrypted session keys locally.
-   **Verification UI:** Added a prominent notice to the Email Verification modal advising users to check their Spam/Junk folders.

## [1.9.0] - 2026-02-02

This major release focuses on "Performance & Polish". It introduces a complete visual overhaul to "Industrial Neumorphism", implements a rigorous "Crypto Quarantine" for faster initial load times, and resolves critical bugs in voice messaging and security.

### Added

-   **Performance: Crypto Quarantine (Lazy Loading):**
    -   Refactored the application architecture to **lazy load** the massive cryptographic libraries (`libsodium`, `crypto-worker`). The ~750KB crypto bundle is now only downloaded when a user logs in or performs an encrypted action, significantly improving the "Time to Interactive" on the Landing Page.
    -   Added visual loading states (`isInitializingCrypto`) to provide feedback while the security module initializes.
-   **Performance: Virtualized Lists:** Implemented `react-virtuoso` virtualization with optimized memoization for both the Chat List and Message Window. This resolves severe scrolling lag on mobile devices by only rendering items currently in view.
-   **SEO & GEO Optimization:**
    -   Added `robots.txt` and `sitemap.xml` to properly index the application.
    -   Injected rich JSON-LD schema (`SoftwareApplication`, `Organization`, `FAQPage`) into `index.html` to optimize for AI citation (GEO) and Google Rich Results.
-   **Security: Cloudflare Turnstile:** Integrated Cloudflare Turnstile on the Registration page to prevent bot abuse, complete with proper Content-Security-Policy (CSP) configuration.

### Changed

-   **UI Overhaul: Industrial Neumorphism:**
    -   **Design System:** Fully implemented a new "Industrial Neumorphism" design language featuring custom `neu-*` shadows, "Seam" separators, and "Trench" inputs for a tactile, physical feel.
    -   **Profile Page:** Redesigned into a "Personnel File" dashboard layout.
    -   **Modals:** Refactored `UserInfoModal` into a "Digital Identity Card" design.
    -   **Dynamic Island:** Updated with "Heavy Levitation" physics.
-   **Asset Diet:** Removed over **4MB** of unused background assets and moved documentation screenshots out of the production build, further reducing the initial download size.

### Fixed

-   **Voice Message Decryption:** Fixed a critical bug where voice messages failed to play with the error "Data provided to an operation does not meet requirements". The player now correctly decrypts the *file key* using the session key before attempting to decrypt the audio file.
-   **Voice Uploads:** Fixed `OpaqueResponseBlocking` errors by ensuring encrypted voice files are uploaded with the `application/octet-stream` MIME type to Cloudflare R2.
-   **Lightbox Z-Index:** Fixed an issue where the image lightbox was clipped by sidebars or modals. It now uses a React Portal to render at the top level of the DOM.
-   **Content-Security-Policy (CSP):**
    -   Hardened CSP to allow Web Workers (`blob:`) and Cloudflare Turnstile (`challenges.cloudflare.com`) while blocking unauthorized scripts.
    -   Aligned the backend `helmet` CSP configuration with the frontend meta tags.
-   **Bio/Profile Caching:** Fixed a bug where profile bio updates were not visible immediately due to aggressive API caching. Added `Cache-Control: no-store` headers to API responses.

## [1.8.0] - 2026-01-19

This is a major stability and architectural release focused on delivering a fully functional, robust, and user-friendly "Link Device" feature. It resolves a series of deep, interconnected bugs in the authentication, cryptography, and real-time state management layers.

### Added

-   **Fully Functional "Link Device" Feature:** Users can now seamlessly and reliably link a new device by scanning a QR code. The new device is set up automatically without requiring password entry, providing a modern and convenient onboarding experience.

### Fixed

-   **CRITICAL: Complete Overhaul of Device Linking Flow:** Diagnosed and fixed a cascade of critical bugs that previously made the feature unusable.
    -   **UI Stability:** Resolved a persistent crash on the QR scanner page (`DeviceScannerPage`) by correctly managing the camera lifecycle within React.
    -   **Race Condition Elimination:** Fixed a critical race condition where global application logic (`App.tsx`) would prematurely terminate the guest WebSocket connection or trigger unauthorized API calls during the linking process.
    -   **Cryptographic Integrity:**
        *   Resolved a fundamental data format mismatch between the client and the crypto worker, fixing an `incomplete input` error.
        *   Fixed a subtle key derivation mismatch, where the encryption key did not match the decryption key, resolving the `wrong secret key for the given ciphertext` error.
        *   Corrected the encrypted payload structure to match the exact format expected by the decryption function in the crypto worker.
-   **Authentication Flow Robustness:**
    -   **Registration:** Fixed a bug that caused the initial secure key upload (`setupAndUploadPreKeyBundle`) to fail after a user registered a new account.
    -   **Login:** Improved the login flow to immediately decrypt and cache local keys using the login password, removing a redundant password prompt.
-   **Build Stability:** Resolved multiple TypeScript syntax and type errors that were preventing successful production builds.

### Changed

- **Improved Help & FAQ:** The content of the Help page (`HelpPage.tsx`) and the security info modal (`ChatInfoModal.tsx`) has been completely rewritten to be more accurate, comprehensive, and to correctly explain the new "Link Device" feature as the primary method for adding devices.

## [1.7.1] - 2025-12-29

This is a massive stability, security, and architectural hardening release that resolves numerous critical bugs, race conditions, and security vulnerabilities, particularly within the End-to-End Encryption (E2EE) and real-time state synchronization systems.

### Changed

-   **Major E2EE Decryption Refactor:** Rearchitected the entire message decryption flow to eliminate critical race conditions. All decryption logic is now centralized in a single function (`decryptMessageObject`) which acts as the "single source of truth". It now robustly determines the message context (1-on-1 vs. Group) based on the message's `sessionId` rather than relying on potentially stale component state.
-   **Robust Key Rotation & Request Handling:**
    -   The key rotation process for groups is no longer "fire-and-forget". It now features an automatic retry mechanism with exponential backoff.
    -   Key requests for missing group keys now have a timeout and retry limit. If all retries fail (e.g., no other users are online), messages will now display a final "Key request timed out" error instead of being stuck in a "waiting" state indefinitely.

### Fixed

-   **CRITICAL SECURITY: Invalid Key Distribution Vulnerability:** Patched a critical vulnerability where any authenticated user could distribute encryption keys to any conversation, even those they were not a part of. The server now strictly validates that the key distributor is a member of the target conversation.
-   **CRITICAL SECURITY: Reply Chain DoS Vulnerability:**
    -   Hardened the client-side decryption logic to prevent infinite recursion or stack overflow crashes when processing messages with circular or excessively deep reply chains.
    -   Added server-side validation to reject new messages that would create a reply chain deeper than a set limit.
-   **CRITICAL SECURITY: History Leak on Re-join:** Fixed a major privacy leak where a user who was kicked from and then re-added to a group could see the message history from their original membership period after a page reload. The server now correctly resets the user's "joined at" timestamp upon re-joining.
-   **CRITICAL SECURITY: Key Material Leaked in Logs:** Removed multiple `console.log` statements that were insecurely printing sensitive cryptographic key material in the browser console.
-   **Real-time & State Synchronization Bugs:**
    -   Fixed a bug where the group member list in the UI would not update in real-time when a user was added or removed.
    -   Fixed an issue where a user kicked from a group would still receive notifications for new messages in that group. The client now correctly ignores events for conversations it has left.
    -   Fixed a bug where an Admin's special controls (e.g., "add member") would disappear after reloading the page. The server now consistently provides the user's role data.
-   **General Stability:**
    -   Fixed multiple `ReferenceError` crashes caused by missing imports or undeclared variables in the crypto and state management modules.
    -   Fixed a bug where the "retry send" feature would not work correctly for messages that were replies.

## [1.7.0] - 2025-12-27

This is a major architectural and stability release that introduces significant performance improvements for end-to-end encryption (E2EE) and fixes critical bugs in the group chat implementation.

### Added

- **Cryptography Offloading to Web Workers:** All heavy cryptographic operations (key generation, encryption, decryption) have been moved off the main UI thread and into a dedicated Web Worker. This prevents the UI from freezing during intensive crypto calculations, resulting in a significantly smoother and more responsive user experience, especially on lower-end devices.
- **Functional Group Chat E2EE:** Implemented the foundational layer for secure group conversations. This version uses a **shared group key** model where a single, securely distributed key is used by all members to encrypt and decrypt messages. This provides a robust and efficient E2EE baseline for group chats.

### Fixed

- **Critical Group Chat E2EE Bug:** Diagnosed and fixed a series of complex, interconnected bugs that prevented group chats from functioning correctly.
  - **Key Distribution Failure:** Fixed a critical flaw where group encryption keys were generated by the sender but never successfully distributed to other participants. This was traced to both a missing server-side socket listener and client-side logic that failed to trigger distribution at the correct time. The system now reliably distributes keys to all members before a message is sent.
  - **Missing Public Key Data:** Fixed a bug where the server would not send participants' public keys when fetching conversation data. This was the final root cause of the "Participant has no public key" error.
  - **Incorrect Encryption Path:** Fixed the underlying issue that caused the application to mistakenly use 1-on-1 encryption logic for group messages, which led to the "No session key available" error. The correct group encryption path is now always used.

## [1.6.0] - 2025-12-02

This is a massive stability and security release that resolves numerous critical bugs throughout the application, with a major focus on making the end-to-end encryption (E2EE) system and real-time features robust, secure, and reliable.

### Fixed

- **Critical End-to-End Encryption Overhaul:**
  - Resolved a persistent and complex bug that caused initial E2EE sessions to fail. The fix involved correcting the client-side key derivation logic, ensuring the server correctly stores all required cryptographic keys, and fixing database relationships (`PrismaClientValidationError`).
  - The client now correctly handles session keys generated by both client-side handshakes and server-side ratchets, fixing an architectural mismatch that led to `404` errors.
  - Corrected the client-side key generation and storage process to ensure all necessary private keys (`identity`, `signing`, `signedPreKey`) are deterministically created and stored, enabling the recipient-side key derivation to succeed.

- **Security & Data Integrity:**
  - Removed a silent fallback to non-encrypted conversations, which was a critical security risk. The application will now explicitly fail if a secure session cannot be established.
  - Fixed an authorization vulnerability where any user could react to messages in conversations they were not a part of.
  - Fixed another authorization vulnerability where users could fetch messages from conversations they were not a part of.
  - Ensured conversation and session key creation is now an atomic database transaction to prevent orphaned or inconsistent data.
  - Fixed a data integrity issue where a user's primary identity key (`User.publicKey`) was not being updated correctly in all scenarios.

- **Real-time & UI Functionality:**
  - **Read Receipts:** Fixed a bug preventing read receipts from working. The status of messages now updates in real-time when a recipient views them.
  - **Profile Updates:** Fixed a bug where user profile updates were not reflected in real-time for other users.
  - **Notifications:** Fixed both the "Dynamic Island" and Notification Bell features, which were not showing notifications for new messages in inactive chats.
  - **Message Bubble Deletion:** Fixed a UI rendering bug where deleting a message would cause its bubble to incorrectly display the content of the message below it.
  - **State Management on Logout:** Fixed a critical bug where logging out and logging back in without a page refresh would cause application errors. The logout process now fully and correctly resets all application state.
  - **Message Retry Logic:** Fixed a bug that would cause a message to become permanently unreadable if the "retry send" action was used.

## [1.5.0] - 2025-11-10

This is a quality-of-life and robustness release focused on polishing the user interface of newly implemented features and hardening the application against potential data inconsistencies.

### Changed
- **Polished Voice Message Player:** The UI for the voice message player has been significantly improved:
  - The play button now uses the main theme background color for better contrast against the message bubble.
  - A "thumb" indicator has been added to the progress bar, providing clearer visual feedback of the current playback position.
  - The overall layout and styling have been tweaked for a more refined and professional appearance.
- **Improved Error Handling for Missing Files:** All media components (`VoiceMessagePlayer`, `FileAttachment`, `LazyImage`, `Lightbox`) now provide a clear, user-friendly error message ("File not found on server.") when they fail to load a file due to a 404 error. This improves the user experience if files are cleaned up from the server.
- **Consistent Modal Language:** All text within the "Security Info" modal (`ChatInfoModal`) has been standardized to English to ensure consistency.

### Fixed
- **Incomplete Chat History:** Fixed a critical bug where opening a conversation would sometimes only show the most recent messages instead of the full history. The message loading logic now correctly fetches the complete history the first time a chat is opened.
- **Voice Message Bubble Width:** Fixed a UI bug where voice message bubbles would shrink, by enforcing a fixed, proportional width for all voice messages.
- **Voice Message Duration Bug:** Fixed a critical bug where the duration of all voice messages was incorrectly recorded as `0`. This was traced to a stale state issue within an event handler, which has been resolved by using a `useRef` hook to guarantee the correct duration is captured. This fix also corrected the progress bar indicator, which was stuck at the start.
- **File Deletion on Server:** Fixed a critical bug where deleting a message with a file attached would delete the database record but leave the physical file on the server. The backend logic now correctly reconstructs the file path and deletes the file from storage.
- **Lightbox Image Overflow:** Fixed a bug where very tall or wide images would overflow the screen in the lightbox view. The component now correctly constrains the image to the viewport while maintaining its aspect ratio and ensuring a consistent margin.
- **Reply Preview:** Fixed a bug where the reply preview UI would show incorrect information or raw encrypted text. The preview now correctly shows the sender's name and a proper summary for all message types (text, file, voice).
- **Build Failure:** Fixed a build failure caused by a dangling import to a deleted file (`sanitize.ts`) in `ChatList.tsx`.

### Reverted
- **Typing Indicator:** Reverted a change that attempted to fix the typing indicator. The implementation caused a regression in the user presence (online/offline) status and has been rolled back to restore the correct presence behavior. The typing indicator remains non-functional and is a known issue.

## [1.4.0] - 2025-11-10

This is a major security and feature release that implements a complete, end-to-end encrypted (E2EE) file sharing system, building upon the robust patterns established in previous versions. All user-uploaded content, including voice messages, images, and documents, is now fully encrypted.

### Added
- **E2EE for All File Uploads:** Extended the end-to-end encryption protocol to cover all file types. The application now follows a consistent and secure pattern for all uploads:
  1.  A one-time symmetric key is generated for the file on the client.
  2.  The file is encrypted with this key.
  3.  The file key is then encrypted with the conversation's session key.
  4.  The encrypted file is uploaded, and the encrypted file key is sent as part of the message payload.
- **E2EE Voice Messages:** Implemented a full-featured voice messaging system with E2EE.
- **Smart Media Components:** Refactored all components that handle file-based media (`VoiceMessagePlayer`, `FileAttachment`, `LazyImage`, `Lightbox`) to be "smart". They now accept the full message object, handle their own decryption logic, and manage loading/error states internally.

### Fixed
- **Critical E2EE Data Corruption Bug:** Diagnosed and fixed a persistent and elusive bug where encrypted keys were being corrupted before reaching the receiver. The root cause was traced to the database schema, where the `content` field had a default length limit that was silently truncating the long encrypted keys.
  - **Solution:** The `content` field's data type was changed to `Text` in the Prisma schema to remove the length limit. As a more robust, long-term solution, a dedicated `fileKey` field was added to the `Message` model to completely isolate file keys from the text `content` field, preventing any future conflicts.
- **UI Race Condition in Voice Recording:** Fixed a bug where the voice message duration was always recorded as `0` seconds. This was caused by a race condition where the recording timer was reset before the `onstop` event could capture its value.
- **E2EE Key Decryption Failures:**
  - Fixed a bug where the sender of a voice message or file would see a decryption error on their own optimistic message. This was resolved by making the media components "optimistic-aware" and preventing them from attempting to decrypt a raw, unencrypted key.
  - Fixed multiple instances where components would attempt to decrypt the wrong message field (e.g., `content` instead of `fileKey`).
- **Broken Lightbox:** Fixed a bug where the image lightbox failed to display images after the initial E2EE implementation. The `Lightbox` component was refactored to be "smart" and handle its own decryption.
- **UI Glitches:**
  - Fixed a bug where the raw file key (a random string) would briefly appear in the message bubble for voice messages.
  - Corrected placeholder text in reply previews for voice messages.

## [1.3.0] - 2025-11-10

This release introduces a comprehensive, professional landing page to serve as the application's public-facing "front door". It also includes numerous UI/UX enhancements and critical routing fixes.

### Added
- **New Landing Page:** Created a full-featured, animated landing page at the root (`/`) of the application, including:
  - A hero section with a call-to-action.
  - An interactive theme comparison slider to showcase light and dark modes.
  - A "Features" section with animated cards.
  - A "How It Works" section visually explaining the security flow.
  - A "Works Everywhere" section displaying the app on multiple devices.
  - A "Testimonials" section for social proof.
- **Scroll Animations:** Implemented "fade-in" and "slide-up" animations on all sections of the landing page, triggered as the user scrolls.
- **Hover Animations:** Added a more dynamic, spring-based "expand and lift" effect to the feature cards on hover.

### Changed
- **Root Routing:** The application's root route (`/`) now serves the public landing page. The main chat interface is now exclusively accessible via the `/chat` route.

### Fixed
- **Post-Login Redirect:** Fixed a critical bug where users were redirected to the landing page after logging in, registering, or restoring an account. All authentication flows now correctly redirect to `/chat`.
- **In-App Back Buttons:** Corrected multiple "back" buttons (e.g., from Settings) to navigate to `/chat` instead of the root landing page.
- **Landing Page Scrolling:** Fixed a bug where a global `overflow: hidden` style prevented the new landing page from being scrollable.
- **Component Rendering:** Fixed several React/JSX errors in the landing page that caused build failures or prevented components (like the theme slider and testimonials) from rendering correctly.

## [1.2.0] - 2025-11-08


This is a major architectural release focused on improving the long-term maintainability, stability, and performance of the application by refactoring core components and fixing critical real-time functionality bugs.

### Changed

- **Theming:**
  - Overhauled the color palettes for both light and dark modes to create a more authentic and cohesive Neumorphic aesthetic.
  - Dark mode now uses a neutral dark gray theme, removing all blue tints for a "true black" feel.
  - Light mode now uses a softer, off-gray background for both the main view and component surfaces, creating a more subtle "soft UI" effect.
  - Adjusted all shadow and border colors to complement the new palettes and enhance the 3D effect.

- **Major State Management Refactor:** The monolithic `useMessageStore` has been broken down into smaller, more focused stores (`useMessageStore`, `useMessageInputStore`, `useMessageSearchStore`) to improve separation of concerns and simplify state management.
- **Component Logic Extraction:** Refactored the `ChatList` component into a purely presentational component. All of its business logic, state selection, and side effects have been extracted into a new, dedicated `useChatList` custom hook.
- **Conversation Creation Flow:** Moved 1-on-1 conversation creation logic from a WebSocket event (`message:send`) to the `POST /api/conversations` REST endpoint, making the creation process more explicit and robust.
- **Centralized File Uploads:** Consolidated file upload logic into a new `apiUpload` helper function, removing direct `axios` usage from the stores and ensuring consistent authentication handling.

### Fixed

- **Real-time Connection for New Chats:**
  - Fixed a critical bug where the creator of a new group or 1-on-1 chat would not receive real-time messages until refreshing. The client now immediately joins the new conversation's socket room.
  - Fixed an issue where users added to a new conversation would not receive real-time updates. The client now correctly handles the `conversation:new` socket event and joins the room.
- **Server Race Condition:** Fixed a `P2003 Foreign key constraint violated` error on the server that occurred when marking a message as read too quickly. Message creation is now wrapped in a database transaction to ensure atomicity.
- **UI & Data Sync:**
  - Fixed a bug where deleting a group or conversation would not be reflected in the UI until a page refresh.
  - Fixed the user search functionality within the "Create Group" modal, which was failing due to an authentication issue.
  - Fixed a UI bug where the sender's name in group chats was invisible in dark mode by applying a theme-aware CSS filter.
- **General Stability:**
  - Fixed a bug where the initial page load would get stuck in a loading state indefinitely.
  - Resolved a Vite configuration error (`fs.allow`) that prevented `react-pdf` styles from loading.
  - Corrected multiple JavaScript `ReferenceError` and syntax errors (`Unexpected ")"`, misplaced `import`) that were introduced during the extensive refactoring process.

## [1.1.2] - 2025-11-08

This release addresses critical backend architecture and frontend user experience issues, improving application stability and robustness.

### Fixed

- **Online Status Race Condition:** Migrated the online presence tracking system from a local in-memory `Set` to a centralized Redis set. This resolves a potential race condition and ensures that the presence status and the E2EE key recovery mechanism work reliably across multiple server instances.
- **Conversation Load Error Handling:** Improved the user experience for data loading errors. The conversation list now displays a descriptive error message and a "Retry" button if conversations fail to load, allowing users to recover from network failures without a full page refresh.

## [1.1.1] - 2025-11-08

This release focuses on enhancing user experience with smoother UI transitions and a critical improvement to end-to-end encryption key recovery for offline messages.

### Added

- **Real-time E2EE Key Recovery:** Implemented a robust client-to-client key recovery mechanism via WebSocket. When a user comes online and encounters messages encrypted with a session key they don't possess (e.g., sent while offline), the client now securely requests the missing key from another online participant in the conversation.
  - Server-side Socket.IO now orchestrates key requests and fulfillment between clients.
  - Client-side Socket.IO handles emitting key requests and fulfilling requests from other clients.
  - Client-side cryptographic logic (`crypto.ts`) now non-blockingly requests keys and re-encrypts keys for other clients.
  - Client-side message store (`message.ts`) now re-decrypts messages after a missing key is successfully received.

### Changed

- **Animated Tab Indicators:** Refactored tab components (`GroupInfoPanel`, `UserInfoPanel`) to use a new `AnimatedTabs` component. The active tab indicator now slides smoothly between tabs using `framer-motion`'s `tween` transition, providing a more dynamic and responsive UI.
- **Backdrop Contrast Improvement:** Adjusted the styling of `backdrop-blur` elements to ensure better color contrast in both light and and dark themes, making blurred backgrounds darker in light mode and lighter in dark mode.

## [1.1.0] - 2025-11-08

This release introduces a complete and robust account restore flow, ensuring users can access their full, decrypted message history on a new device. It also fixes critical bugs related to the restore process.

### Added

- **Full History Sync on Restore:** When restoring an account with a recovery phrase, the application now automatically fetches, decrypts, and stores the entire history of message encryption keys. This allows users to seamlessly view their old, encrypted messages on a new device.
- **Backend Sync Endpoint:** Created a new, secure API endpoint (`/api/session-keys/sync`) to facilitate the secure transfer of historical keys to a newly restored device.

### Fixed

- **Failed Decryption on New Device:** Fixed the critical bug where messages in existing conversations would fail to decrypt after restoring an account.
- **Stuck "Syncing" Notification:** Resolved an issue where the "Syncing message keys..." notification would get stuck in a loading state. This was traced to a race condition in React's Strict Mode and has been fixed by preventing concurrent synchronization processes.

### Changed

- **Code Cleanup:** Removed an obsolete and unused encryption utility file (`web/src/utils/e2ee.ts`) to reduce technical debt and improve clarity.

## [1.0.9] - 2025-11-06

This release focuses on improving UI clarity and accessibility.

### Changed

- **Message Bubble Styling:** Adjusted the styling of self-sent messages. The chosen accent color is now applied to the message bubble's background instead of the text, improving visual distinction.

### Fixed

- **Accessibility:** 
  - Added descriptive `aria-label` attributes to all icon-only buttons across the application to improve screen reader compatibility.
  - Fixed color contrast issues in the light theme for the blue and purple accent colors to ensure text remains readable.
- **Performance:** Resolved a critical performance issue that caused high CPU usage when the onboarding modal was displayed by fixing a re-render loop.

## [1.0.8] - 2025-11-06

This release introduces a crucial onboarding experience for new users to familiarize them with the app's key security concepts.

### Added

- **New User Onboarding Tour:** Implemented a multi-step guided tour for first-time users that explains core security features like the Recovery Phrase and Safety Numbers.
- **Backend Support for Onboarding:** Added a `hasCompletedOnboarding` flag to the user model in the database and created a new API endpoint to track the tour's completion status.

### Fixed

- **Onboarding API Call:** Fixed a `TypeError` that occurred when finishing the tour by correcting the API call syntax.
- **Server-Side Rendering Issues:** Resolved an issue where a server restart was required for new backend changes to take effect.
- **Database Schema Validation:** Corrected multiple validation errors in the Prisma schema that were preventing database migrations.
- **Broken Registration Route:** Restored critical logic in the `/register` API endpoint that was accidentally deleted in a previous modification.

## [1.0.7] - 2025-11-06

This release introduces theme customization, allowing users to personalize the application by choosing their preferred accent color. It also includes several critical bug fixes for recently added features.

### Added

- **Accent Color Customization:** Users can now select their preferred accent color from a palette in the Settings page under the 'Appearance' section. The chosen color is applied across the entire application and is saved for future sessions.

### Fixed

- **Infinite Loop in Components:** Resolved a critical `Maximum update depth exceeded` error by wrapping function declarations in `useCallback` within `App.tsx` and `ChatList.tsx`, preventing infinite re-render loops.
- **Missing React Import:** Fixed a `ReferenceError` by adding a missing `useCallback` import in `App.tsx`.
- **Theme Picker UI:** Corrected a UI bug in the Settings page where color swatches were not displaying correctly. The implementation was changed to use inline styles for better reliability.

## [1.0.6] - 2025-11-06

This release upgrades the `Ctrl+K` shortcut into a full-featured Command Palette, allowing for quick execution of commands from anywhere in the application.

### Added

- **Command Palette:** Implemented a Command Palette (`Ctrl+K` or `Cmd+K`) for quick access to actions.
  - Includes initial commands: 'Settings', 'Logout', and 'New Group' (contextual).
  - Features include real-time filtering, keyboard navigation (Arrow keys & Enter), and a scalable command registration system.

### Fixed

- **Build Errors:** Resolved multiple build errors related to duplicate declarations and incorrect import paths that arose during the command palette implementation.

## [1.0.5] - 2025-11-06

This release introduces significant enhancements to file sharing, including a media gallery to browse all shared files in a conversation and rich previews for PDFs, videos, and audio files.

### Added

- **Media Gallery:** Added a 'Media' tab to the Group Info and User Info panels, allowing users to easily view all images, videos, and documents shared in a conversation.
- **Rich File Previews:** File attachments in chats now show rich previews:
  - **PDFs:** Display a preview of the first page directly in the chat.
  - **Video & Audio:** Embed a playable media player for video and audio files.

### Fixed

- **Backend API:** Fixed a 500 Internal Server Error on the new `/media` API endpoint by correcting the database query to use the proper schema fields (`fileType`, `fileUrl`, `imageUrl`).
- **PDF Preview Rendering:** Resolved a build error and a runtime warning related to the `react-pdf` library in Vite by correcting CSS import paths and self-hosting the required PDF worker script.

## [1.0.4] - 2025-11-06

This release introduces major keyboard navigation enhancements for a faster, more accessible user experience, and fixes bugs related to their implementation.

### Added

- **Keyboard Navigation:** Implemented comprehensive keyboard navigation features:
  - **Chat List Navigation:** Users can now navigate the conversation list using the `Arrow Up` and `Arrow Down` keys and open a chat by pressing `Enter`.
  - **Global Escape:** Pressing the `Escape` key now closes any open modal or side panel, providing a consistent way to exit views.
  - **Quick Search Shortcut:** Added a global `Ctrl+K` (or `Cmd+K` on Mac) shortcut to immediately focus the main search bar from anywhere in the app.

### Fixed

- **Keyboard Navigation Bugs:** Resolved several reference and syntax errors in the `ChatList` component that occurred during the implementation of keyboard navigation, ensuring the feature is stable.

## [1.0.3] - 2025-11-06

This release addresses a critical message loading bug and includes several UI refinements and fixes based on user feedback after the Neumorphic redesign.

### Changed (Improvements & Refactors)

- **Button Theme:** Reverted primary action buttons from a gradient to a solid accent color (`bg-accent`). This resolves a visual bug where the button and its text were not visible in light mode and improves consistency with the Neumorphic design.

### Fixed

- **Message Loading:** Fixed a bug where older messages would not load when opening a conversation for the first time. The app now automatically fetches additional message pages to ensure the chat history is scrollable.
- **Toggle Switch UI:** Corrected a visual glitch in the Neumorphic `ToggleSwitch` where the handle was not vertically centered within its track.

## [1.0.2] - 2025-11-06

This release completes the transition to a full Neumorphic design system, ensuring a consistent and tactile UI across the entire application. It also includes several configuration and bug fixes.

### Changed (Improvements & Refactors)

- **Neumorphic Design System:** Completed the full implementation of the Neumorphic design system, replacing all remaining standard UI elements.
- **Component Styling:** Refactored all major components to use `convex` (protruding) and `concave` (recessed) neumorphic styles, including: Modals, Panels, Cards, List Items, Message Bubbles, Buttons, and Input Fields.
- **Toggle Switch Redesign:** Rebuilt all Toggle Switches to be fully neumorphic, with a concave track and a convex handle for a more tactile feel.
- **Dark Mode Tuning:** Fine-tuned dark mode neumorphic shadows to be more subtle and visually pleasing based on user feedback.

### Fixed

- **Build Failure:** Fixed a build error caused by a missing `colors` definition in the Tailwind CSS configuration.
- **JSX Syntax Errors:** Corrected JSX parsing errors in `Register.tsx` and `Login.tsx` that prevented the application from loading.
- **Corrupted Component:** Repaired the `MessageBubble.tsx` component file which contained duplicate, conflicting code.

## [1.0.1] - 2025-11-06

This release focuses on a significant UI/UX overhaul, introducing a unique visual identity and advanced responsive layouts.

### Added (New Features)

- **"Aurora" Gradient Theme:** Implemented a distinctive Teal-to-Indigo gradient as the application's new accent color, applied to primary buttons and key UI elements.
- **"Command Center" Layout:** Introduced an adaptive three-column layout for ultrawide monitors, displaying ChatList, ChatWindow, and a contextual info panel (GroupInfoPanel or UserInfoPanel) simultaneously.
- **Hybrid Tablet Experience:** Implemented dynamic layout switching for tablets based on orientation (mobile-like in portrait, desktop-like in landscape).
- **`useOrientation` Hook:** Created a custom React hook to detect and respond to screen orientation changes.
- **`UserInfoPanel` Component:** Developed a dedicated panel to display user information in the three-column layout.
- **New `2xl` Breakpoint:** Added a `2xl` breakpoint (1920px) to Tailwind CSS for ultrawide screen optimization.

### Changed (Improvements & Refactors)

- **"Floating Glass" Sidebar:** Transformed the desktop ChatList sidebar into a semi-transparent, blurred panel (`backdrop-blur-sm`) that floats over the main content, creating a modern depth effect.
- **Dynamic Background Pattern:** Added a subtle SVG pattern to the ChatWindow background, visible through the transparent sidebar, enhancing the visual depth.
- **Unified Button Styling:** Standardized all primary buttons across the application (including Auth pages, Message Input, Create Group, Settings, and Modals) to consistently use the new "Aurora" gradient.
- **Improved Color Contrast:** Further refined color contrast ratios for secondary text in both light and dark themes to enhance accessibility.

### Fixed

- **Layout Overlap:** Resolved the issue where the floating sidebar obscured the ChatWindow content by adding responsive left padding to the main content area.
- **Solid Sidebar Background:** Fixed the bug where the ChatList sidebar appeared solid by removing an erroneous `bg-surface` class from individual chat items.
- **JSX Parsing Errors:** Corrected multiple JSX closing tag errors in `Settings.tsx`.
- **Gradient Application:** Fixed issues where the new "Aurora" gradient was not correctly applied to primary buttons on Auth pages and various in-app components.

## [1.0.0] - 2025-11-05

This is a massive overhaul release, focusing on security, new features, and a complete UI/UX redesign.

### Added (New Features)

- **Secure Device Linking:** Implemented a new, secure flow to link a new device using a QR code, eliminating the need to re-enter the recovery phrase.
- **Biometric Login:** Added support for logging in using platform authenticators (e.g., fingerprint, face ID).
- **Account Restore:** Created a new flow for restoring an account from the 24-word recovery phrase.
- **Session Management:** Added a new page where users can view and manage all their active sessions.
- **Group Chat:** Implemented full support for creating and managing group conversations.
- **E2EE & Security:**
  - Implemented the Double Ratchet algorithm for robust, self-healing E2EE session management.
  - Added Safety Number verification to allow users to confirm the identity of their contacts.
  - Strengthened the master key generation and storage process.
- **In-App Notifications:** Built a notification center and popup system for real-time, in-app alerts.
- **User Profiles:** Added user profiles with display names and descriptions.
- **Message Features:**
  - Implemented link previews for URLs shared in messages.
  - Added message search functionality.
  - Implemented read receipts and unread message counts.
  - Added an emoji picker to the message input.
  - Implemented message replies.

### Changed (Improvements & Refactors)

- **Major UI/UX Overhaul:**
  - Defined and implemented a new professional, HSL-based color palette with full light/dark mode support.
  - Redesigned all key components (`ChatList`, `MessageBubble`, `ChatWindow`, Modals) for a modern and consistent look.
  - Standardized all forms, inputs, and buttons across the application with clear `hover`, `focus`, and `disabled` states.
  - Added smooth CSS transitions and `framer-motion` animations for a more dynamic and responsive user experience (e.g., sidebar slide-in, message fade-in, list re-ordering).
  - Improved color contrast ratios for better accessibility.
- **Architecture & Performance:**
  - Migrated device linking state from server memory to **Redis** for improved scalability and reliability.
  - Refactored socket logic for more efficient real-time communication, including implicit 1-on-1 chat creation.
  - Replaced CSS-based animations with `framer-motion` for smoother, physics-based transitions.
  - Implemented `react-virtuoso` for efficient rendering of long message and conversation lists.

### Fixed

- **Server Stability:** Fixed a critical server crash that occurred during `typing` events by adding defensive checks for the user object.
- **Client-Side Errors:**
  - Resolved a `ReferenceError` in the `ChatList` component that occurred after a refactor.
  - Fixed a bug that prevented messages from being decrypted correctly on the client.
- **UI/UX Bugs:**
  - Fixed an issue where modals and dropdowns had a transparent background, adding a `backdrop-blur` effect for a modern look.
  - Corrected numerous visual and contrast issues across the app after the new theme was implemented.
- **Authentication:** Patched a token unauthorization bug.
- **General Stability:** Numerous miscellaneous bug fixes and stability improvements (as noted by commits like `stable`, `stable3`, `stable4`, `stable5`, etc.).
