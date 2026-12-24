# 32 — Key Transparency (KT): NYX log writer

> **Status (2026-11-05): log v1 has been retired (`docs/38`); the only log is
> v2 (ML-DSA-65).** Sections below are **v1 era design notes** — write path,
> verifier, and the name mentioned here (`key-transparency-server`,
> `packages/keytrans-wasm`, `web/src/lib/keyTransparency.ts`, 18 tests) is no longer there
> is in the repo; v2 equivalents are in `docs/34` §34.6 and `docs/36`.
>
> **Historical status (2026-10-13): write side + read side landed; Client integration not yet.**
> The **author** side (server → log) is running and verified against the Go binary
> the real `key-transparency-server`
> (`server/tests/keyTransparency.test.ts`). The **read** side is on
> `server/kt-query` (§32.8) — sole owner of database, presenter of evidence for
> search/monitor/distinguished — and its **proxy** in `/api/keys/kt/*`. Side
> **client verifier** (now `keytrans-wasm-v2` + `keyTransparencyV2.ts`; v1 path
> deleted, `docs/38`) and have verified proof of this production line (`docs/34`).
> Calling of verifiers on bundle paths, automatic monitor loops, auditors, and
> gossip **all landed** — see `docs/34` §34.6a–§34.6c. Auditor/
> `SetAuditorHead` operated since 2026-10-16
> (`server/kt-query/cmd/nyx-kt-auditor`, mode 3) — see §32.4 point 4. Log v1
> has been **retired** (`docs/38`); ML-DSA-65 (Scope B) v2 log is
> the only logs and readings have been cutover to v2.

Reference pin (`NOTICE`): `key-transparency-server` commit `836eac7b4b35`,
`libsignal/rust/keytrans` `ed4fb2a9f2d5`.

**SHA-256 index residual (v2, verified 2026-12-19).** v2 has no ECVRF: the log
index is `SHA-256("nyx-kt-v2-index" || search_key)`. This follows the PQ-only
policy. The privacy residual: anyone who knows a peer's username can compute
that peer's log index and watch which entries exist or change without asking
the log service. OHTTP hides the network requester of a KT search, not the index
sent to the log. The trade-off is recorded in `docs/45` §45.4 G3 and `docs/34`
§34.8; do not reintroduce ECVRF.

## 32.1 What is NOT changed

KT logic is used **as is**: no protocol changes, no forks.
All NYX adds is how to fill in the log, the values written, and (**§32.8**)
how to read proof.

> **Amendment 10-13-2026 — who runs the database.** Original sentence
> this section says "the KT server is used as is; what is running is
> binary `kt-server` upstream". That's untenable: query service
> upstream rejects NYX log values (§32.8 finding 1), and LevelDB cannot be shared
> two processes (§32.8 finding 2). From now on **process owner of KT database
> is `nyx-kt-query`** (`server/kt-query`, Go) — upstream binary no longer
> run. Code tree, SHA-256 index (v2 has no VRF), commitment, and **persistent** storage of the package
> pinned upstream; all that belonged to NYX were two thin wrappers
> (log writer in TS, proof renderer in Go). **unchanged** write protocol:
> `KT_SERVER_URL` the author still points to `KeyTransparencyTestService.Update`.

Facts verified directly in the server code (not assumptions):

| Fakta | Lokasi |
|---|---|
| Search key type `UsernameHashPrefix = 'u'` (0x75) already exists | `cmd/shared/constants.go`, used in `cmd/kt-server/util.go:205` |
| The length of the search key is not limited; validate only the first byte | `cmd/kt-server/util.go:195` |
| `Update` is **test service** (not query service) | `cmd/kt-server/pb/key_transparency_test.proto`, registered at `main.go:281` |
| Duplicate update → server returns `(nil, nil)` (silent success) | `cmd/kt-server/kt_update_handler.go` (`ErrDuplicateUpdate`) |
| `consistency` **must attend** (can be blank) | live error: `invalid argument for field consistency: consistency cannot be nil` |
| Backend default: local LevelDB | `db/leveldb.go` |

Consequence: search key NYX = `0x75 || usernameHash(32 byte)`, and because
`usernameHash` is a 64 MB Argon2id output (not a phone number), log **no
becomes a new dictionary**.

## 32.2 Log values ​​(NYX v1, FROZEN format)

```
offset  size   field
0       1      version            = 0x01
1       1      keyVersion         1 = registration, 2 = account recovery
2       32     identityKey        X25519 (base64url 32 byte)
34      1216   pqIdentityKey      ML-KEM-768
1250    32     signingKey         Ed25519
1282    4      updatedAtDay       uint32 big-endian, days since epoch
------------------------------------------------------------
total   1286 byte
```

No userId, IP, name, or device metadata. Values are written canonically
(fixed field order) so that two writes with the same meaning produce the same bytes —
it's what makes dedupe & audit possible.

Code: `server/src/utils/keyTransparency.ts` (`encodeKtValue`/`decodeKtValue`,
`KT_VALUE_V1_BYTES`), tested round-trip + false length rejection.

## 32.3 Transport (no new dependencies)

`transparency.UpdateRequest` is coded **hand** (minimal protobuf) and sent
as unary gRPC via `node:http2`:

- `:path = /kt_test.KeyTransparencyTestService/Update`
- `content-type: application/grpc+proto`, framing 5 bytes (flag + length BE)
- status is read from **header and trailer** (`grpc-status`, `grpc-message`
  in-`decodeURIComponent`)

Reason not to use `@grpc/grpc-js`: one unary call with three fields is not
comparable to adding gRPC/protobuf dependencies on the server that must be persistent
small (custom from the 1 core/1 GB VPS era — specs now at `docs/10`
§10.1).

`consistency` **always sent** (can be empty) because server rejected `nil` —
These findings come from live tests, not from documents.

## 32.4 Write points

| Flow | When | keyVersion | Location |
|---|---|---|---|
| Registration | after successful `prisma.user.create` | 1 | `server/src/routes/auth.ts` (`publishKeyTransparencyEntry`) |
| Account recovery | after new device transaction | 2 | `server/src/routes/auth.ts` (`/recover`) |

Protected properties:

- **Idempotent** — in-memory dedupe (`searchKey, keyVersion, value digest`).
  The digest value is also calculated so that **key changes are still written** even though
  the version is the same (two consecutive restores); this is tested explicitly.
- **Fail-visible, non-blocking** — failure does NOT fail registration
  (availability), but calculated at `nyx_kt_writes_total{result}` + is logged
  with a hashed search key. Dashboard/alerts capture it (§32.6).
- **Disabled by default** — no `KT_SERVER_URL`, no-op module.
- **Invalid form skipped** — e.g. `usernameHash` is not 32 bytes
  (`updatedAtDay` uses daily bucket `dayBucket()`, precision seconds not included).

### 32.4b Form of identifier that the client MUST send (2026-10-15)

Search log key is `0x75 || Argon2id(username)` (32 bytes). Server **cannot**
derive it from the ter-pepper blind index (64 hex = `HMAC(pepper, …)`, one way),
so the client has to send his Argon2id form. This is especially important in recovery
account**, because recovery exchanges identity keys — exactly the event that should be
seen in the log:

| The client sent | Results |
|---|---|
| Argon2id 32 bytes base64url (`hashUsername(username)`) | entry is written (keyVersion 2) |
| Peppered 64 hex ID hash (server displayed/shared) | **entry skipped** — calculated `nyx_kt_writes_total{result="unsupported_identifier"}` |
| Other broken forms (wrong length/alphabet) | skipped — `result="invalid"` |

The client has normalized recovery page input
(`resolveRecoveryIdentifierInput`): hash ID is sent as is, while username
hashed Argon2id first. The two "skipped" results were deliberately **separated** in
metrics so that log-lost recovery is seen as an event
on its own, not mixed with defective input.

## 32.5 Env

| Var | Arti | Default |
|---|---|---|
| `KT_SERVER_URL` | gRPC test-update endpoint (e.g. `http://127.0.0.1:8081`) | empty = disabled |
| `KT_TIMEOUT_MS` | timeout unary call | `5000` |

Deployment (since 2026-10-13, see §32.8): **`nyx-kt-query`** executed
side by side `nyx-api`; it holds the local LevelDB and serves the write side
gRPC **nor** HTTP read side — both in loopback (`server/kt-query/README.md`
load complete flags/env). The NYX server is directed via `KT_QUERY_URL` to read and
`KT_SERVER_URL` for write. LevelDB Snapshot → Fixed daily R2 **residual**:
The snapshot key is in the box, as in note `docs/32`.

## 32.6 Observability

| Metric | Meaning |
|---|---|
| `nyx_kt_writes_total{result="ok"\|"error"\|"invalid"\|"unsupported_identifier"\|"no_identifier"\|"identifier_mismatch"}` | log writing per result (`unsupported_identifier` = identifier not of the 32 byte Argon2id form, i.e. peppered ID hash — §32.4b; `no_identifier` = legacy client does not attach identifier in rotation path; `identifier_mismatch` = identifier does not belong to caller account — §32.7 point 2) |
| `nyx_kt_last_success_timestamp_seconds` | Unix timestamp last successful write (lag) |

`unsupported_identifier`/`identifier_mismatch`/`no_identifier` are intentionally separated from
`invalid`: first = form of identifier cannot be used (old client / hash ID
ter-pepper), the second = valid identifier but **does not belong to the caller's account**
(attempt to write to someone else's search key — see §32.7 point 2), the third =
rotation client does not attach any identifier at all.

Alert (`ops/prometheus/alerts.yml`):
`NyxKeyTransparencyWriteFailing` (there was an error in 15 minutes) and
`NyxKeyTransparencyStalled` (there was an error within 1 hour **and** no success
in 1 hour). Both do not fire on quiet instances.

## 32.7 Residual (honest)

1. ~~**Client verifier does not yet exist.**~~ **Already exists (2026-10-13)**: Spike-1 succeeded
   (`libsignal/rust/keytrans` → WASM, zero import) and client verifier + **18 tests**
   real proof-based from kt-server (v1 era) is at `docs/34`; v2 line now **89 test**
   in nine KT files. Verifier call on
   bundle path (`processPreKeyBundle`) and automatic **loop monitor**
   (`verify_monitor` + `monitorStep` + endpoint server) is also **already landed**
   (`docs/34` §34.6a–§34.6b). The important findings in `docs/34` §34.5 remain valid:
   without saved anchor, `search`/tree head change not detected —
   so the monitor is not optional.
2. **`keyVersion` is still a flow label**, not a counter that increments automatically per
   key rotation. Three labels: **registration**, **recovery**, **rotation**
   (`KT_KEY_VERSION_*` in `keyTransparency.ts`) — so no more magic numbers,
   but the log cannot be used to conclude the sequence of its own version.
   A real counter is not held because the v1 value format only provides one
   bytes and their values must persist between restarts (need new DB columns —
   schema change, `docs/28`).

**Rotation path ALREADY writing to log (2026-10-17).** Two overriding paths
   `Device.publicKey` — `POST /keys/prekey-bundle` (`routes/keys.ts`) and
   re-sync key `POST /auth/login` (`routes/auth.ts`) — use
   `utils/ktIdentityLog.ts`. `PUT /users/me/keys` deleted 12-07-2026 due
   accept the key without ML-DSA proof and duplicate the bundle path:

- **Filter:** Entries are only written if the identity material is correct
     changed (`identityKeysChanged`). Re-upload the same bundle (auto-heal,
     regular login) does not produce entries — dedupe alone is not enough, because
     its dedupe lives 10 minutes.
- **Identifier from client:** server cannot derive search key from
     stored ter-pepper identifier (§32.4b), so the client attaches
     identifier **raw** (Argon2id 32 bytes, base64url) in upload bundle;
stored sealed `ENC1:` scoped per user (`web/src/lib/keyStorage.ts`).
- **Ownership verified:** `identifierLookupCandidates(submitted)` must be
     contains the caller's `User.usernameHash`. Without this, anyone who logs in
     can write entries to other accounts' search keys (log = public space). It instead shows up
     as: `nyx_kt_writes_total{result="identifier_mismatch"}`.
- **Old clients** that do not send identifier: skipped with reason
     `no_identifier` (not writing wrong entry) — so this gap stays in
     a device that hasn't been updated, and its operations see it in the metrics.
   - **Remaining aware:** the comparison is line `Device`, not a log entry.
     So the rotation that occurred **before** this fix (the log already contains the lock
     old, `Device` already loaded the new key) is not "recovered" by subsequent uploads
     that sends the same key — new logs are synced when the key changes
     again or through recovery. Fixing it requires reading the log entries on the side
     server before writing (compare log lock vs bundle lock), and that is a
     separate decision.

Which **never** relies on byte `keyVersion`: change detection
   key. `ktMonitoring` uses `MonitoringData.greatest_version()` =
   `PrefixProof.counter` **KT prefix tree** (increases on each write, regardless
   from byte `keyVersion` NYX) — code proof:
   `vendor/signal/libsignal-keytrans/src/lib.rs:385`, `verify.rs:982`
(`VersionExtractor` takes `counter` from `ProofStep.prefix`), and proto
   `transparency.PrefixProof.counter`.

Runnable guard: `server/tests/keyTransparency.test.ts` (`wiring: registration… + recovery …`, `wiring: path override Device.publicKey …`) and
`server/tests/ktIdentityLog.test.ts` (**10 test**: identifier ownership,
`no_identifier`, rotation label, filter `identityKeysChanged`, source guard
three rotation lanes, and guard gate opt-in test live).

**Live write testing is opt-in** (`NYX_KT_LIVE_WRITE=1` + `KT_SERVER_URL`) — see
   `docs/11` §11.1. 2026-10-17 old gate (`skip: !process.env.KT_SERVER_URL`)
   makes `pnpm test` write two test entries to the self-host log
   (`127.0.0.1:8081`) because `.env` always fills that variable; KT log
   append-only, so the orphan entry remains there and can only be explained, right
   deleted.
3. **Update service = test service.** Signal uses its own provisioning flow
   to write a log; NYX uses test endpoints provided by the repo (and
   label it as test in the server log). Long term alternative: writer
   Separate internal gRPC with its own authorization.
4. ~~**Audit chain/auditor not yet installed.**~~ **Already (2026-10-16).**
   `SetAuditorHead` served `server/kt-query` (`:8082`) and real auditor process
   is in this repo: `cmd/nyx-kt-auditor` (Go port of Signal reference auditor,
   tested against the official vector + systemd unit `ops/systemd/nyx-kt-auditor.*`).
   Running log **mode 3**: once `api.auditors` is populated, upstream verifier
   requires a fresh head auditor — so the "log" can no longer be rewritten by
   operator without being discovered by the auditor. To be honest: this auditor runs on the host
   which is the same as logs (**process** independence, not organization).
5. **`/recover` with peppered identifier** cannot derive the search key
(server can't reverse pepper) → entry skipped with warning. Client
   which sends a secure 32 byte raw Argon2id.

## 32.8 Read side: `nyx-kt-query` (2026-10-13)

Before this NYX **only wrote** logs. Providing a reading side is apparently not possible
uses an upstream query service, and cannot be run as a second process.
Those two findings (both from testing, not reading the document) were decisive
new service form `server/kt-query`.

### Finding 1 — upstream query service cannot serve NYX log values

Run against a real Go binary (`kt-server`, config test),
with controlled UUID/ACI and usernameHash:

```
== A) SEARCH without an ACI entry in the log (today’s NYX log condition) ==
search permission denied
== B) SEARCH with a Signal-format value 0x00||aci16 ==
ACI search response:            Value: 1111…(identity key)
Username hash search response:  Value: 1111…(aci16)
== C) write an NYX-format value (1286 B) to the same search key ==
NYX entry written: {"treeSize":"4","vrfProofLength":80,"hasUpdateProof":true}
== D) SEARCH after the NYX-format value ==
search request: rpc error: code = Unavailable desc = unexpected error
```

The reason is in `cmd/kt-server/kt_query_handler.go`: `aciSearch()` **required** and
returns `PermissionDenied` if entry `'a'||aci` does not exist, then
`usernameHashSearch()` rejects any value that is not `0x00||aci16` — and
not just not answering, but `errInternal` which thwarted **the whole thing**
`SearchV2` (step D). `MonitorV2` also uses `req.Aci` as the first key,
whereas NYX does not have ACIs.

### Finding 2 — LevelDB cannot be split into two processes

Initial plan: open the same database **read-only** on the side
`kt-server`. Fail:

```
open read-only alongside the writer: resource temporarily unavailable
```

`leveldb/storage.newFileLock(path, readOnly=true)` takes **`LOCK_SH`** in OS
level, while the author holds **`LOCK_EX`**. goleveldb did release its
*in-process* lock when read-only (`fileStorage.Lock()` returns lock no-op) and
replay the journal (`recoverJournalRO`) so it will see latest writing — but
the flock is not removed, so the two handles still clash. This regression is
guarded by the `TestLevelDBTidakBisaDibagiDuaProses` test.

### That was built

`server/kt-query` — **one process that has a database** and serves three
lump sum role (operational details: `server/kt-query/README.md`):

| Role | Endpoint / protocol |
|---|---|
| Read proof (NYX) | `GET /search`, `GET /distinguished`, `POST /monitor`, `GET /config` — framing `u32 len ‖ FullTreeHead ‖ u32 len ‖ CondensedTreeSearchResponse` |
| Write (old writer compatible) | gRPC `KeyTransparencyTestService.Update` — `KT_SERVER_URL` author **unchanged** |
| Key `distinguished` | Unix timestamp, interval `api.distinguished` |

Important design decisions for readers next:

- **Search key limited** to `0x75||hash(32)` and `distinguished`. this service
  not a free search oracle for other Signal namespaces.
- **No protobuf parsing in JS**: NYX server only passes bytes
  base64url; parser and verification are in WASM `libsignal-keytrans`.
- **Tree built per request** from the same store (query handler pattern
  upstream), so that the head presented is always the newest — that's important
  because this process is also what writes.
- **Update serialized one mutex**; Duplicate update answered `(nil, nil)` like
upstream so that writers who repeat entries (after restart) remain idempotent.
- **Consistency is only requested when the client sends `last`/`distinguished`.**
  Findings when running lifepath: without it, proof of key rotation **no**
  can be verified against the previous anchor (`Malformed proof`) — so the client
  must send the size of the tree that he trusts.

### Evidence (not claims)

| Evidence | How to |
|---|---|
| 63 green Go tests (including upstream `VerifySearch`/`VerifyMonitor`, ported v2 client interop, and second-auditor init) | `server/kt-query/build.sh test` |
| Java auditor fork: ML-DSA-65 seed/TBS interop with Go + signed state round-trip | `cd server/kt-auditor-java-v2 && ./build.sh test` |
| v2 lifepath: TS writer → adapter → HTTP → WASM v2 verifier, incl. ported client fixture | `web/src/lib/__tests__/keyTransparencyV2.test.ts` + `ktBundleProofV2.test.ts` (part of **89 test** KT) |
| Proxy server NYX + metrics + visible degradation | `server/tests/ktQuery.test.ts` (13 test) |

### Honest leftovers

1. ~~**Client monitor loop not running.**~~ **Already running (2026-10-14)**: ABI WASM
   has `monitor_build`/`verify_monitor`, state stored `ktMonitoring` (sealed),
   and scheduler `startKtMonitorLoop` running in a shell app — see `docs/34`
   §34.6b. Note: the loop only has data after the first search verification
successful (requires peer username).
2. ~~**Third party auditor not yet operational.**~~ **Already 2026-10-16**
   (`server/kt-query/cmd/nyx-kt-auditor-v2` + systemd unit; mode 3 on, `/config`
   reports `mode=3` + auditor keys). The auditor now runs on `pir-b-ops`, a host
   separate from the log, and `nyx-kt-v2-init` can generate a second auditor key.
   **Updated 2026-12-20:** a second, independent implementation is the forked
   upstream Java auditor `server/kt-auditor-java-v2` (ML-DSA-65, own `state.pb`)
   on host `auditor-java` (`10.44.0.7`), and upstream `cmd/kt-client` is ported to v2
   as `server/kt-query/cmd/nyx-kt-client-v2` (fixture `search-upstream-client`
   verified by WASM). The sim runs both auditors on separate `nyx.host` labels and
   `smoke.sh` proves the Go log accepts heads from both. Residual: production
   install of the Java unit is manual (not shipped by `deploy.yml`), and its
   loopback `/metrics` exporter (`:9469`, same names as Go) still needs the
   manual agent scrape file. The verifier requires a fresh
   (≤7 days) signed head for every configured `auditorKeys` entry (tested with two
   auditors, a missing head, and a stale head).
3. **`keyVersion` is still a flow constant** (§32.7 point 2).
4. ~~**LevelDB Snapshot → R2**~~ **Already exists (2026-10-14)**: `kt-query/snapshot.go`
   creates **verified** daily archives (tree head + root copies compared
   with live tree) and `server/src/jobs/ktSnapshot.ts` uploads it to R2
   with 30 day retention. **Remainder:** running on VPS (directories + credentials)
   and prove recovery from archives.
