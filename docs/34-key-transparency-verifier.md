# 34 — Verifier Key Transparency in the client

> **Status: client only recognizes v2 logs (2026-10-28).** Verified-search against
> real proof (2026-10-13), bundle + loop monitor + auditor + gossip (2026-10-14),
> then **retired KT v1** (`docs/38`): verifier module v1
> (`web/src/lib/keyTransparency.ts` + `keytrans.wasm`) and the test is removed from
> client, `ktBundleProof` always uses ABI 2 verifier (`keyTransparencyV2.ts` +
> `keytrans-v2.wasm`). Client wears
> (`web/src/lib/ktBundleProof.ts`, `web/src/lib/ktSubject.ts`,
> `web/src/lib/ktMonitoring.ts`, `web/src/lib/ktGossip.ts`), and **89 test** in
> nine KT files (`ktBundleProofV2`, `keyTransparencyV2`, `ktConfigPin`,
> `ktMonitoring`, `ktGossip`, `ktSubject`, `ktAvailability`,
> `ktIdentifierStorage`, `peerIdentityTrust`). Bundle peer
> **verified against the log before pinning** (§34.6a), the monitor loop is executed
> scheduler (§34.6b), third party auditor served `server/kt-query`
> (`audit.go`), and the tree head is gossiped between clients (§34.6c). Banner "KT no
> available" **landed 2026-10-24** (`web/src/lib/ktAvailability.ts`, wired to loop
> monitor).
>
> **V2 read cutover code-completed (2026-10-28).** Selfhost running
> `nyx-kt-query-v2` (:8089 read / :8087 write) and `nyx-kt-auditor-v2` (:8088),
> and `KT_QUERY_URL` designates v2. The API only passes the raw protobuf. Client
> **reject** non-v2 config: `abiVersion` empty/`1` or `valueFormat` other
> `nyx-kt-value-v2` produces the verdict `unavailable` (or `unverifiable` if
> ABI pin 2 already exists — potential downgrade), see `ktBundleProof.test` in
> `ktBundleProofV2.test.ts`. Since verifier v1 is no longer there, rollback to log
> v1 is only possible by **redeploying the previous release**; direct
> `KT_QUERY_URL` to v1 now fails visible instead of silently verified.
> **Second auditor + client interop (2026-12-20):** the upstream Java auditor is
> forked at `server/kt-auditor-java-v2` (ML-DSA-65 v2, own protobuf `state.pb`) and
> runs on a separate host `auditor-java` (`10.44.0.7`); upstream `cmd/kt-client` is
> ported to v2 as `server/kt-query/cmd/nyx-kt-client-v2` + `clientv2/`, and its
> fixture `search-upstream-client` is verified by the WASM client. The sim stack
> runs Go + Java auditors and proves both heads are accepted by the log
> (`scripts/sim/smoke.sh`); production installation on the new host stays manual
> (`ops/systemd/nyx-kt-auditor-java-v2.*`). The verifier requires a valid, fresh
> (≤7 days) signed head for **every** configured `auditorKeys` entry.

Plan & gate: `docs/32`. Log author side: `docs/32`. The v2 no-VRF residual is in
`docs/45` §45.4 G3.

## 34.1 What is closed

Prior to this NYX only **wrote** KT logs. Without a verifier, the server still can
presents a self-consistent false prekey bundle (TOFU).
Now clients can:

| Ability | It means |
|---|---|
| `verify_search` | log values ​​(identity key, PQ key, signing key, keyVersion) are proven against the tree + commitment (v2 index is a public SHA-256 hash, no VRF; see below) |
| `verify_distinguished` | The new tree head is consistent with the trusted distinguished tree head |
| `verify_monitor` | prove logs are still built correctly for monitored keys (split-view/rewrite detection) |
| `monitor_next` | Next monitor parameters (`next_monitor`, entries, largest version) of monitoring data |
| `condense_update` | `UpdateResponse` (NYX log author reply) → client verifiable evidence |

Everything runs **on the client**: the server just relays the bytes.

> **v2 has no VRF (verified 2026-12-19).** `packages/keytrans-v2/src/index.rs` derives
> the index as `SHA-256("nyx-kt-v2-index" || search_key)`. This follows the PQ-only
> rule; a holder of `search_key` can compute the index without the log service, which
> is recorded as a privacy residual in `docs/45` §45.4 G3. The VRF sentences in the
> fixture and test tables below describe the v1 stack; v2 rejects any response that
> carries a `vrf_proof`.

## 34.2 Artifacts

| File | Contents |
|---|---|
| `packages/keytrans-wasm-v2/src/lib.rs` | ABI verifier v2 (ML-DSA-65) + framing + re-tag protobuf |
| `packages/keytrans-wasm-v2/build.sh` | build to `wasm32-unknown-unknown` (without `wasm-pack`) |
| `packages/keytrans-wasm-v2/dist/keytrans-v2.wasm` | committed artifact, the only client-loaded verifier |
| `web/src/lib/keyTransparencyV2.ts` | TS ABI wrapper 2: frame, configuration, state update, error |
| `web/src/lib/__tests__/keyTransparencyV2.test.ts` | test ABI 2 (real proof, tamper, fuzz, `monitor_build`) |
| `packages/keytrans-wasm-v2/testdata/*` | real proof fixtures (`search-first`, `search-anchored`, `search-audited`) |
| `packages/keytrans-wasm/` | **frozen, not used by client** (ABI reference 1; see `docs/38`) |

## 34.3 Real interop (not mock)

The fixture is created by running the actual Go binary:

1. `kt-server` with `test_config.yaml` (key remains in config) → test-update
   service at `127.0.0.1:8081`.
2. Two NYX entries are written via the NYX log writer (`buildKtLogEntry`+
`return_update_response = true`) → server returns `UpdateResponse`
contains `FullTreeHead` + `vrf_proof` (80 B) + `search` + `opening`.
3. `UpdateResponse` is saved **as is** as a fixture (53–62 KB; size
   proof grows with the tree).

Test then: `condenseUpdate` (re-tag protobuf in Rust) → `verify_search`
with log public key derived from kt-server config seed → value
return must be equal to the value written. Measurable when manufacturing the fixture:
`tree = 63 → 64`, `vrf_proof = 80 B`.

Two traps when **regenerating** fixture (found 10-17-2026, when
re-verify the interop against the constructed binary pin `836eac7b4b35`
locally):

1. `VERIFY_NOW` in `keyTransparency.test.ts` is pegged to the old fixture time.
   The tree head is only “now” old, so verify rejects it if `now` tests
   more than 24 hours behind (upstream verifier limit) — symptoms appear
   as error proof, not a “time” message. Fixture regeneration **mandatory**
   updating that constant.
2. `kt-fixtures.ts` writes `mode: 1` (ContactMonitoring) as is. Run
   `kt-server` **no** block `api.auditors` — empty map (`auditors: {}`) still makes
   `TreeConfig()` select ThirdPartyAuditing (`auditorConfigs != nil`),
   so the fixture does not match the `mode` written.

## 34.4 Tested (12 basic tests + 6 from NYX read path)

| Property | Results |
|---|---|
| Zero-import module + exported ABI | ✅ |
| KeyVersion 1 proof accepted; value = `version|keyVersion|pqIdentityKey|signingKeyV2|day` | ✅ |
| Proof of key rotation (keyVersion 2) received with new identity key | ✅ |
| State updates can be reused (monitoring data → `monitorStep`) | ✅ |
| **MITM**: value replaced (fake identity key) → rejected | ✅ |
| `vrf_proof`/`opening` changed → rejected (even without anchor) | ✅ |
| With anchor: `search`/`tree head` changed → rejected (split-view) | ✅ |
| Incorrect VRF key (other operator) → rejected | ✅ |
| Search key does not match → rejected | ✅ |
| Unknown deployment mode / wrong length key → error, not trap | ✅ |
| Fuzz 200 random inputs → all `KtVerificationError`, instance remains healthy | ✅ |
| Tree head garbage → rejected before value is used | ✅ |

## 34.5 Key findings: **anchor is mandatory**

When testing byte changes, there are differences that should be noted for what they are:

- **No anchor** (first search, no trusted tree heads yet):
  changes in `vrf_proof` and `opening` **rejected** (values bound to proof),
  but changes in `search` and `tree head` are **not** detected —
  because without a comparative root there is nothing to compare with.
- **With anchor** (`lastTreeHead` + monitoring data from verification
  previous): change in `search`/`tree head` **rejected**
  (`root is different but tree size is the same`).

Design consequences (not bugs, but protocol consequences): **KT security
depends on the monitor loop**. Client must (a) verify *distinguished*
tree head once, (b) save it, and (c) verify the monitor periodically.
Without it, KT only narrows (not closes) the server's serving capabilities
false value. Therefore §34.6 places monitoring as the next step
mandatory before the send gate is activated.

Other residuals recorded honestly:

1. **Mode `ContactMonitoring` (mode 1) does not verify the auditor's signature.**
   Bytes in the auditor's signature slot that are not used this mode are not
   checked; To make it meaningful, the deployment must use mode 3
   (third-party auditing) + `SetAuditorHead`. **Closed 2026-10-16:** log NYX (self-host)
runs mode 3 with a real auditor (`cmd/nyx-kt-auditor`, §34.6c), so the auditor
   head really exists and is checked by the verifier.
2. **`condense_update` relies on wire compatibility** between servers
   `transparency.proto` and `signal.keytrans` (fields 1–4 are the same). It was tested through
   real fixture, but if the server changes the field layout, test this
   will catch him.
3. **`keyVersion` still flow label** (registration / recovery / rotation, see
   `docs/32` §32.7) — enough to dedupe & detect changes, not enough
   to infer the version order from the logs alone. The author's side **has been
complete** since 2026-10-17: two rotation paths (`POST /keys/prekey-bundle`,
re-sync key `POST /auth/login`) writes entry via
   `utils/ktIdentityLog.ts`, so the verifier no longer sees `mismatch`
   for valid rotation on devices that have sent raw identifiers
   (old clients keep bypassing → `no_identifier`). Key change detection
   **does** depend on that byte `keyVersion`: `ktMonitoring` uses
   `greatest_version()` = `PrefixProof.counter` KT prefix tree (whoever
   writes, counter goes up) — `vendor/signal/libsignal-keytrans/src/lib.rs:385` +
   `verify.rs:982`.
4. **Proof size grows with tree** (fixture is already 53–62 KB for tree 64
   entry). This is a real bandwidth cost: verification must use *condensed*
   response (two reads: 3 condensed + 1 tree head in Signal protocol)
   and should not be executed on every message.

## 34.5a Evidence source: `nyx-kt-query` + proxy `/api/keys/kt/*` (2026-10-13)

The verifier above needs proof. The source is **not** the upstream query service —
that service rejects NYX log values (full empirical proof in `docs/32` §32.8).
The one serving is `server/kt-query`, and the NYX server passes it through
`/api/keys/kt/{search,distinguished,monitor,config}` (byte protobuf base64url
as is; the parser is in WASM, not in JS).

Since audit N7-01, clients collect evidence via **`POST /api/keys/kt/search`**
with JSON body `{hash,last,distinguished}` — username hash and tree size
no longer appears in the URL. If OHTTP is active, this line enters the OHTTP envelope with
scoped token (allowlist `packages/shared/src/ohttp.ts`); GET `/search` fixed
is there just for legacy client compatibility.

Fixture `web/src/lib/__tests__/fixtures/kt/query-*.pb` is generated
`server/scripts/kt-query-fixtures.ts` through that path, and tests 13–18
verify it with real WASM:

| Property | Results |
|---|---|
| `GET /search` for NYX v1 value (1286 bytes) | ✅ exact return value |
| Key rotation **with anchor** from previous proof | ✅ `consistency` verified |
| `GET /distinguished` as the first anchor | ✅ contains Unix seconds |
| Values ​​are changed on the production line | ✅ rejected (`KtVerificationError`) |

One behavior the caller is **required** to remember: the client must send the size
the tree he had trusted (`last`). Without it the server does not turn on the evidence
consistency, and verification with anchor fails as `Malformed proof`
(findings when first running the life path).

## 34.6a Bundle path integration (landed 2026-10-14)

The initial plan in this document is a new op worker (`kt_verify_search`) that
called from `processPreKeyBundle`. What's actually done is **deviant
of that plan**, and the reasons are technical:

- KT verification requires **network** (`/api/keys/kt/*`) and **saved state**
  (tree head, monitoring data, anchor distinguished) — two things it doesn't have
  crypto workers; moving it to worker means worker saves state + calls
  `fetch`, even though `docs/04` prohibits splitting/adding that line's responsibilities;
- worker path only has `pqIdentityKey` bundle, no peer username;
- verification runs **once per peer** (cached), not per message, so the cost is
  paid on an otherwise unrelated thread.

Therefore verification lives in the main thread, and the change in the bundle path
is only a **pin decision point**:

| File | Role |
|---|---|
| `web/src/lib/ktBundleProof.ts` | retrieve evidence → verify WASM → compare log key with bundle key → **verdict** (`confirmed`/`mismatch`/`unverifiable`/`unavailable`/`unknown-subject`) |
| `web/src/lib/ktSubject.ts` | derive peer username (search key `0x75‖Argon2id(username)`) from E2EE profile: RAM cache → participant → decrypt `encryptedProfile` conversation → contact |
| `web/src/lib/peerIdentityTrust.ts` | call verification **before** mining the key, noting `ktVerifiedAt`/`ktKeyVersion`/`ktMismatch` |
| `web/src/store/verification.ts` + `web/src/components/ChatWindow.tsx` | alert brings `source: 'kt'` and displays special copy ("key conflicts with public log") |

Behaviors that change (and are worth remembering):

1. **Even the first contact can be blocked.** Previously the first pin was always trusted (TOFU);
   now if the log evidence is valid but contains OTHER keys, `trustedKey` is not
   treated as verified: send gate (`hasPendingPeerIdentityChange`)
   and the banner lights up until the user verifies the safety number via another route.
   **This** is a case of targeted MITM that no one previously detected.
2. **Verification is not an absolute prerequisite (visible fail-open).**
   `unavailable` (KT dead/network), `unverifiable` (anchor stale/evidence rejected),
   and `unknown-subject` (unknown peer username) **not** blocking —
   respectively recorded in the pin row (`ktLastVerdict`, `ktCheckedAt`) and in the log,
   because blocking sending due to a service outage will make it impossible for NYX
   used. Only `mismatch` is blocking, and that can only be declared by
   **verified proof**.
3. **Frank limitations:** peer usernames come from shared E2EE profiles
   peers, so peers who have never shared a profile (without contact/conversation)
   fixed `unknown-subject` → TOFU. The server never provides a username
   plaintext (`docs/14`), and that's intentional.
4. **Cost:** one verification = Argon2id (memory-hard) + 1–2 proof requests
(can be tens of KB) + WASM ≈293 KiB (loaded once, dynamic import). Results
   `confirmed` is stored with a 24 hour TTL (`KT_CONFIRMATION_TTL_MS`) so
   repeated observations do not call the log again. **Failed** username drop
   held `KT_SUBJECT_MISS_RETRY_MS` (60 seconds) to allow the message processing path
   does not attempt profile decryption on any messages from peers for which the profile is not yet available
   we have; KT service failure itself already has a 5 minute backoff on
   `ktBundleProof`.

Verification: `peerIdentityTrust.test.ts` (+5 test: first contact mismatch,
user acceptance, confirmation TTL, source `kt` in pending list, unknown-subject),
`ktSubject.test.ts` (8 tests: source priority + fail-open), and — added
2026-10-17 — `ktBundleProof.test.ts` (6 integration tests calling
`checkBundleAgainstKeyTransparency` with proof `search-v1.pb` from kt-server
real + WASM verifier; what is faked is only the network boundary). Final test
locking things that were previously only tested via the primitive: `confirmed` + state
saved, `mismatch` for MITM bundle, `unverifiable` when `vrf_proof` is changed,
`unavailable` + backoff, and `unknown-subject` without network call.

## 34.6b Loop monitor (landed 2026-10-14)

Endpoint `/api/keys/kt/monitor`, WASM op `monitor_build`, and state storage
saved (`ktMonitoring`) has existed since 2026-10-13; which is added now
is **the caller**:

- `monitorKeyTransparency()` (`ktBundleProof.ts`) — bridge to network: verifier
  + config + `POST /api/keys/kt/monitor` → `runKtMonitorOnce` (fail-closed).
- `startKtMonitorLoop()` (`ktMonitoring.ts`) — scheduler: first step after
  pause 30 seconds, then every 6 hours; one step at a time (next timer
  only installed after the previous step is completed), failure does not stop
  loop, `stop()` is safe to call double.
- Wiring `web/src/App.tsx` (separate effect, active only when `user && hasRestoredKeys`,
  dynamic import so WASM is not included in the initial bundle); `keyVersion` is up
  brings up toast `chat:banners.kt_key_rotation` (4 languages).

11 tests in `ktMonitoring.test.ts` (scheduling order, not stacking, no
stop on failure, reporting `changed`, and no state → not calling
network). This loop does not change the trusted key: the result is a new state +
notification; the block decision remains on the pin line (§34.6a). Every step too
refresh gossip anchor via `GET /api/keys/kt/head` (§34.6c).

Since audit N7-02, the primary key `ktMonitoring` is not a raw search key: it is the value
HMAC-SHA-256(searchKey, subkey masterSeed), and the original search key is only saved
in the sealed value `ENC1:`. Old rows are migrated lazily when vaulting
open; IndexedDB dumps without masterSeed can no longer be used for
guess the monitored contact. A regular logout also clears the state monitor and pins
config KT (N7-04).

## 34.6 Remaining work

1. ~~Integration into bundle path~~ — **landed**, see §34.6a.
2. ~~Loop monitor + scheduling + notification~~ — **landed**, see §34.6b.
Note: the new loop has data after the first search verification is successful, and
   verification requires the peer's username (§34.6a point 3), so the peer's profile must be
   have been decrypted before.
3. ~~**Auditor + gossip**~~ — **landed 2026-10-14**, and auditor **operated
   2026-10-16**: third party auditor served by `nyx-kt-query-v2` (mode 3,
   `TreeSize`/`Audit`/`SetAuditorHead` via upstream verification), the Go auditor is
   `server/kt-query/cmd/nyx-kt-auditor-v2` on `pir-b-ops`, and gossip tree head live on
   `ktGossip.ts` (§34.6c). **Updated 2026-12-20:** the second independent auditor is
   the forked upstream Java implementation `server/kt-auditor-java-v2` on
   `auditor-java` (`10.44.0.7`), and upstream `cmd/kt-client` is ported to v2 as
   `server/kt-query/cmd/nyx-kt-client-v2` (fixture `search-upstream-client` verified
   by the WASM client). Both auditors run in the sim and their heads are accepted
   by the log (`scripts/sim/smoke.sh`); production install of the Java unit is
   manual. Both auditors expose the same `nyx_kt_auditor_*` loopback metrics
   (`:9469`); the Java host still needs the manual agent scrape file.
4. ~~**Degradation visible**~~ — **banner landed 2026-10-24.** When KT dies:
   road clients with TOFU; The verdict is stored in the pin row (`ktLastVerdict`)
   and every request for evidence is counted in
   `nyx_kt_queries_total{result="disabled"|"error"}`. Monitor loop on `App.tsx`
   now calls `reportKtUnavailable()` on failure and `reportKtAvailable()`
   on recovery (`web/src/lib/ktAvailability.ts`): global banner warning, no
   overwrites other admin/personal banners, ignores `KT_QUERY_DISABLED`, and you can
   dismissed per day via the existing `SystemBanner` mechanism. 5 tests in
   `ktAvailability.test.ts`.
5. **Rollback** — since verifier v1 removed (`docs/38`), rollback to v1 log
   **no** anymore just redirecting `KT_QUERY_URL`: the client will reject the config
   ABI 1 (`unavailable`, or `unverifiable` if ABI pin 2 is already present). The path
   still available: **empty `KT_QUERY_URL`** (endpoint 503, all verdicts
   `unavailable` = TOFU) or redeploying a previous release. `KT_LITE` capabilities in
   `packages/shared/src/transport.ts` **declared but never
   advertised/read** — used to be called a rollback gate here, but it's not.
6. **KT path E2E verification** — cannot be run on NYX E2E suite (requires
   service `nyx-kt-query` + live log writer; with empty `KT_QUERY_URL`,
   each verdict is `unavailable` and the pin remains TOFU). Which can be verified
   now: units/properties (**89 tests** across nine KT files, incl
   `ktBundleProofV2.test.ts` and `keyTransparencyV2.test.ts`) + manual lifeline
   (`docs/32` §32.8).
7. **V2 population backfill — none.** Pre-launch does not have pre-v2 accounts,
   so path `backfillKtV2IdentityOnLogin` (and flag `KT_V2_BACKFILL_ON_LOGIN`)
   removed in pass-19, not left as a bridge.

## 34.6c Auditor + gossip (landed 2026-10-14)

**Third party auditor (mode 3).** NYX logs run `ContactMonitoring` during no auditor yet: the
evidence presented contains the auditor's signature byte, but zero head auditor means no one
is checking it. What was added: `server/kt-query` serves upstream auditor services in a
separate listener (`NYX_KT_AUDITOR_ADDR`, default `127.0.0.1:8082`) — `TreeSize`, `Audit`, and
`SetAuditorHead`. Verify the signature is **not** ours: `SetAuditorHead` forwards to upstream
`tree.SetAuditorHead`, so the crypto rules are identical to Signals. The auditor name is
carried in the metadata `x-nyx-auditor-name` (deployment loopback without mTLS); The public
key is still `api.auditors` in config, and the name is not configured rejected early
(`PermissionDenied`). `audit_test.go` shows core mode 3: upstream verifier **rejects**
evidence "auditor tree head not provided" before the head, and **accept** after; changed
signature, attacker keys, and non-third-party modes are all denied.

**Real auditors (Go 2026-10-16, Java fork 2026-12-20).** The Go process is
`server/kt-query/cmd/nyx-kt-auditor-v2` — port line-by-line
`org.signal.keytransparency.audit.{Auditor,CondensedPrefixTree, CondensedLogTree}`
from `signalapp/key-transparency-auditor` (AGPL-3.0, auditor reference). The
second, independent implementation is `server/kt-auditor-java-v2` — a modified
fork of the same upstream Java repository at NOTICE §4 pin, using ML-DSA-65
(BouncyCastle) and its own signed protobuf `state.pb`. Both retrieve `/config`
for the log public key, verify stream `Audit` (old tree root prefix must match
before an update is accepted, leaf log tree added, root recalculated), sign the
v2 tree-head TBS with ML-DSA-65 (context `NYX-KT-V2-AUDITOR`), then persist state
**only after** `SetAuditorHead` succeeds, and **stop signing** when they discover
inconsistencies. What proves the Go port: Signal's official vector
(`testdata/katie_test_vectors.pb`) — 10 successful updates (root hash of log
tree matched each step), five failure vectors, byte-by-byte signatures — plus
unit tests tree/state/runner. The Java fork's tests check ML-DSA seed/TBS
interop with Go and state round-trips; the sim stack (`docker-compose.yml`)
runs both auditors on different hosts and verifies in `scripts/sim/smoke.sh` that
both signed heads are accepted. Details: `server/kt-query/README.md`,
`server/kt-auditor-java-v2/README.md`, `docs/32` stage C, `docs/45` G3.

**Gossip tree head.** Split-view (log serves different trees to different clients)
cannot be detected one client alone — each is consistent with
himself. `ktGossip.ts` closes it without a new data path: anchor `(treeSize, root)` travels in the **sealed payload** (field `ktG`, as with `ackV`), read from
payload that has passed AEAD, then compared with the local anchor. The rules
one fact that does not need additional proof: for one `treeSize`, trees only
has one root → same size + different root = **split-view** (toast
`chat:banners.kt_split_view` in 4 languages); Different sizes are just noted
(`peer-ahead`/`peer-stale`) and **not** be used to conclude anything without evidence
consistency. The root is taken from `GET /api/keys/kt/head` (small JSON from
`kt-query`): root cannot be read from byte `FullTreeHead` without a parser
protobuf, and the protobuf parser should only be in WASM (`§34.2`). State (anchor +
head peer per session) stored sealed `ENC1:` in `KvStore` SQLite (prefix
`ktGossip:`, one line), loaded when app is ready, and cleared `executeLocalWipe`. 17 tests
(`ktGossip.test.ts`) includes corrupted peer payload, write dedup, 64 peer limit,
older/newer peer heads, and fail-open when the table does not exist.

## 34.7 Privacy

The verifier does not add to the data sent to the server: it only verifies the bytes
which already exists. Search key remains `0x75 || usernameHash(32)` (memory-hard), without
userId/IP in the log value and in the verification request (audit `privacy-dump-audit.ts`
unaffected).

**Pass 8 audit notes (2026-11-02).** Three previously unwritten limits:

1. **KDF monitoring index.** PK table `ktMonitoring` = HMAC(searchKey) with
   subkey `crypto_kdf_derive_from_key(32, 1, 'nyx-kt01', masterSeed)`
(`keychainDb.ts`). The JS call form is different from the C API: it **returns**
   subkey, instead of writing to the first argument. I never made any form errors
   all KT state writes failed (N8-01); now locked test that wears
   real libsodium, not mock.
2. **Configuration pin per account.** Line `ktConfig` has PK `kt-config:<userId>`.
   Logging out **does** delete it (TOFU continuity across sessions), and other accounts in
   the same device never reads it. `clearKtConfigPin()` only for
   deliberate key rotation/wipe and delete all rows.
3. **No OHTTP fallback.** Every envelope failure is an error, 4xx included: a
   retry outside the envelope sends the contact's hash with the account cookie,
   which is the link OHTTP exists to hide. `404 KT_NOT_FOUND` is a valid service
   answer and is returned as such. The direct path needs a build with
   `VITE_OHTTP_ENABLED=0`; a blocked `/api/ohttp/config` makes the request fail
   instead of downgrading it (docs/44 §44.17).

Rate limiting across OHTTP clients: gateway calls API via loopback, so tags
limiter uses OHTTP token subject (per account) instead of shared `127.0.0.1`
(audit N8-02, `server/src/utils/clientIp.ts`).

**Proof of KT without account (N7-01, closed).** `POST /api/keys/kt/search` is no longer
requires authentication, and the client picks it up **no cookies**
(`fetchKtProofAnonymously`, `credentials: 'omit'`) — also without tokens inside
OHTTP envelope (`withToken: false`). The reason: KT log evidence is public data,
whereas what is protected is the association "this account checked that hash";
as long as the route is still reading the session, moving the hash to the body is just moving
leaks from URL logs to account→hash pairs on the server. The consequences
intentional: clients no longer accept "nothing in log" as `unavailable`
because it's a 401, and that endpoint can be called by anyone.

Limits remain, stated honestly: (1) without OHTTP, the server still sees
**IP** requesting a specific hash — account anonymity, not network anonymity;
(2) other routes (`/monitor`, `/config`, `/head`, `/distinguished`) remain
authenticated because it is not a contact lookup. **Full** anonymity (server no
know IP) still need OHTTP on or PIR.

**Bucket limiter anonymous path (N9-01, closed).** All anonymous requests through
OHTTP arrives from `127.0.0.1`, so `ktProofLimiter` (240/min, store
separate `rl:ktproof:`) used to share **one** counter for all users —
two reasonable clients was enough to drain it, and because of the failure it was mapped
to `unavailable` + backoff, contact verification stops for everyone
(attackers don't need an account). Now it's the relay — the only party watching
client address — sends `HMAC(secret, address)` in internal header, gateway
throwing those header claims out of the envelope and installing relay values, and APIs
using that tag after being peppered again (`server/src/utils/clientIp.ts`,
`server/src/ohttp/clientTag.ts`). Tags without a valid internal token **no**
trusted, so it cannot be fabricated via a direct gateway. That limit
remaining: tags are identity per address, not per account (multiple accounts on one
Bucket sharing IP), and operation without `OHTTP_INTERNAL_TOKEN` in both processes
back to the shared bucket — expressed via the start relay warning, right
silently.

**Another limiter on the same line (N10-02, closed).** N9-01 only closes
`ktProofLimiter`; the other two 120/minute limiters on the OHTTP line are still in use
`req.ip`: `ohttpLimiter` gateway (called relay via loopback → `127.0.0.1`
for everyone) and limiter relay (called nginx without XFF → nginx address
for everyone). Probe pass 10 with real router: 140 requests from two tags
Legitimately still hit 429 at #121. Both now assume the client identity — the gateway
`clientRateLimitTag(req)` (tag relay → token subject → IP), relay
`HMAC(OHTTP_INTERNAL_TOKEN, client address)` so that the key is in the relay memory too
not a raw address. The controls remain: the same tag/client is still restricted
120/min.

**Relay identity header (N10-03, closed).** `CF-Connecting-IP` used to be trusted
unconditionally, even though nginx only sets `Host` for the relay block — headers
from other clients are forwarded as-is, so a client reaching the origin directly
could pick its own tag. The header is now used only when the hop is **direct** and
present in `OHTTP_TRUSTED_PROXIES` (default loopback; IPv4/IPv6 CIDR supported,
malformed entries fail closed); otherwise the socket address is used. nginx also
overwrites the header with `$remote_addr` (the result of restoring `real_ip`) in
both the relay block and `/api`.

**Monitor sequence (N10-01, N9-02 regression).** Due to pin fail-closed, tick monitor
throws when the account isn't yet hydrated — before fast track `{checked:0}` has a chance
checked. `monitorKeyTransparency` now plans ahead
(`planKtMonitor`); without a ready state it immediately returns `{checked:0}`
without reading the config. Fail-closed on the path that actually verifies
unchanged.

**Pin when account is unknown (N9-02, closed).** `resolveKtConfigPin`
distinguish `pin`, `empty` (TOFU), `unknown-account`, and `unreadable`. Two ones
final **fail-closed**: `resolveConfig` throws, caller line reports `unavailable`
and try again, instead of accepting the config as is. Windows logout/hydration
no longer turns off TOFU for a single verification session.

## 34.8 Phase 3 decisions (2026-12-19)

- **No VRF stays.** `packages/keytrans-v2/src/index.rs` derives
  `SHA-256("nyx-kt-v2-index" || search_key)` (PQ-only rule). A holder of the
  peer username can compute the index without querying the log; this is a
  privacy residual, not a verification failure. OHTTP hides the network
  requester, not the query index itself.
- **Fail-open stays, visibly.** Only `mismatch` blocks sending. `unavailable`
  (KT down/network), `unverifiable` (stale anchor or rejected proof), and
  `unknown-subject` (no peer username yet) remain non-blocking so a KT outage or
  a missing profile cannot stop messaging. Each verdict is recorded on the pin
  (`ktLastVerdict` / `ktCheckedAt`). `unavailable` and `unverifiable` show the
  KT banner; `mismatch` uses the identity-change banner; `unknown-subject` is
  recorded without a banner. The decision is also written next to `checkLog` in
  `web/src/lib/peerIdentityTrust.ts`.
- **KT search through PIR/OPRF: not adopted now.** OHTTP already hides the
  network requester and `/api/keys/kt/search` is anonymous (`credentials: omit`),
  while KT evidence is public. An OPRF-wrapped index would change the index
  derivation used by the Go log, Rust verifier, fixtures, and auditor, and would
  add an online OPRF dependency to every lookup. PIR sidecars currently serve a
  snapshot of the user-directory index, not append-only KT updates with
  consistency proofs. Revisit only if the PIR snapshot can carry KT entries or
  if hiding the index from the log operator becomes a launch requirement.
- **Second auditor and upstream client interop: ported instead of blocked.**
  Upstream `key-transparency-auditor` pin `34e6c4a` is v1 Ed25519+VRF and upstream
  `cmd/kt-client` is v1 gRPC+VRF, so neither binary can talk to a v2 ML-DSA log.
  We forked the Java auditor (`server/kt-auditor-java-v2`, ML-DSA-65 + NYX TBS +
  own `state.pb`) and ported the client surface
  (`server/kt-query/cmd/nyx-kt-client-v2` + `clientv2/`, including fixture
  export). `nyx-kt-v2-init` generates the second auditor key/name (and
  `-add-second-auditor` adds it to an existing config without changing the log
  identity); `ops/systemd/nyx-kt-auditor-java-v2.service` + env template run the
  Java fork on `auditor-java` (`10.44.0.7`). The sim topology has the seventh
  host, and `scripts/sim/smoke.sh` verifies both distinct keys/volumes and that
  the Go log accepts heads signed by both implementations; the
  `search-upstream-client` fixture from the ported client verifies through the
  WASM client (`keyTransparencyV2.test.ts`). The Java fork exposes the same
  `nyx_kt_auditor_*` loopback Prometheus metrics as Go (`:9469`), but the
  production host install and its agent scrape file are manual and not done by
  this change. Adding a second `auditorKeys` entry changes the pinned
  config tuple, so existing clients become `unverifiable` (fail-open, not
  confirmed) until they reset/re-pin the KT config.
