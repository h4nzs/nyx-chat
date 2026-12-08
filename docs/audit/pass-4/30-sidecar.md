# Pass 4 — Focus verification: Rust transport & sidecar

This layer is **never read** on passes 1–3 (all three states so in
`00-scope.md` respectively). Checked: `server/transport-sidecar/src/protocol.rs`
(502 lines, including the entire test) and `src/main.rs` on the auth line (ticket + BWH),
bidi, uni, datagram, session, as well as QUIC/certificate configuration. Which **isn't**
checked: `metrics.rs` (976 lines) in detail, `fuzz.rs` (campaign not
executed), and `packages/spqr-wasm`.

## 1. Autentikasi — OK

- **Required secret, no backup.** `JWT_SECRET` is read as `.context(...)`
  so the sidecar refuses to boot if empty (`main.rs:120-122`). Comments
  mentions old incident (literal backup `"secret"`) — no longer exists.
- **Algorithm pinned to HS256** on both lines, not `Validation::default()`
  (`main.rs:485-487` ticket, `:603-605` BWH). This closes `alg: none` and
  algorithm-confusion.
- **`exp` mandatory** (`validate_exp = true` + `required_spec_claims.insert("exp")`,
  same line). Tokens without `exp` are rejected, not accepted forever.
- **Token length limited before allocation** (`auth_length > 4096` → reject,
  `main.rs:583-588`), so a 5-byte header cannot force large allocations.
- **Broken UTF-8 does not pass auth:** `String::from_utf8(...).unwrap_or_default()`
  → empty string → `decode` failed → `Unauthorized` (`main.rs:602-620`).
- **Required identity:** `id` or `sub`; without both → reject
  (`main.rs:621-627`).

## 2. One active device — OK (with unverified records)

After auth, all sessions with the prefix `"<user_id>:"` are removed from the folder and
the connection is closed `Logged in on another device`, then a new session is entered
(`main.rs:641-679`). This is consistent with the side's single-active-device policy
Node (`isActiveDeviceAllowed`).

**Not verified:** two concurrent connections for the same user. Iteration
`DashMap` + `insert` are not atomic, so in theory they could be mutually exclusive
kick and leave two live sessions. I didn't track this any further and
not running `cargo test`; noted as a verification gap, not a finding.

## 3. Framing — OK in bidi, gap in uni (N4-03)

- `[opcode][len u32 BE][payload]` format is identical in Rust (`protocol.rs:56`) and
  client (`web/src/workers/transport.worker.ts:79-83`) — wire contract maintained.
- **bidi:** decisions are taken from the header only, before the payload is allocated
  (`main.rs:697-720`). `TooLarge` → `return` without `vec!`. CHAFF → calculate metrics,
  `return`. HELLO → negotiations, not continued.
- **uni/datagram:** CHAFF, HELLO, and truncated frames are never forwarded
  (`protocol.rs:170-190`; `main.rs:841-880`). HELLO on the wrong path calculated
  `HelloWrongPath` — syncs with `docs/29 §5.6`.
- **uni:** the entire stream is read to `Vec` without a stamp, then parsed with
  `usize::MAX` → **N4-03**. This is the only place where the "32 KB limit" is not
  applies, and no test closes it (test `classify_orders_chaff_before_size_and_hello`
  instead asserts `usize::MAX` = "no limit" for uni).
- **Datagrams** are size safe because QUIC limits the datagram size, however
  keep using `usize::MAX`; no memory issues due to one package.

## 4. Parser HELLO — OK

`parse_transport_hello` rejected: empty, >4096 bytes, not UTF-8/JSON, `v` in
outside `1..=65535`, `caps` >32, blank stamp or >64 characters
(`protocol.rs:66-84`). `negotiate_capabilities` only returns slices
list servers and remove duplicates; unknown capabilities never kick in
results. `hello_reply_payload` falls to `{"v":1,"caps":[]}` when serialization fails
(not panic). Replies use the opcode HELLO (0x0B) — not ACK (0x06) — and this
locked test because using 0x06 will break the client ACK path.

**Design notes:** `SERVER_CAPABILITIES` in Rust **copied** from
`packages/shared` (not read from there). Comments mention synchronization
manual; there is no cross-language test comparing the two. Not a finding
(AGENTS.md documents it as a contract), but this is the drift point
not detected automatically.

## 5. Local certificate — OK, and silent fallback reason closed

`local_cert_is_usable` rejects certificates with a range of >14 days (limit
`serverCertificateHashes` Chrome), which is not yet valid, which has expired, or
whose remaining validity period is <24 hours (`main.rs:44-78`) — then issue a new one
(10 days). Without this check, the stored certificate will be used after it expires
and **every** WebTransport connection is rejected by Chrome, with the client silently crashing
to WSS. This is exactly the silent failure pattern that docs/29 §5.6 calls for; now
closed on the server side.

## 6. Sessions & cleansing

- `sessions.remove(&session_key)` after `conn.closed()` (`main.rs:920-922`),
  and opcode 99 is published to the Node on disconnect — so presence/`online`
  not hanging.
- `sessions` is `DashMap<String, Arc<Connection>>` with key
  `user:device:uuid`; no leakage of reference `Connection` after close.

## 7. Concise: what I didn't check

- **`cargo test` / `clippy` / `audit` not executed** — all of the above are
  code reading. No compilation claims.
- `metrics.rs` (exporter loopback 9465, label enum) not read details; claim
  The only "loopback-only" I see from `parse_metrics_addr` is called with
  `TRANSPORT_METRICS_ADDR` (`main.rs:245-255`), not from the entire file.
- `fuzz.rs` and `fuzz-framing` are not executed; determinism property (xorshift)
  I didn't verify it myself.
- `packages/spqr-wasm` (SPQR braid in Rust) and `spqrRatchet.ts` still not
  read — this is the largest remaining coverage debt on the client side.
- Interaksi sidecar ↔ `redisBridge` Node (format `UpstreamMessage`, opcode 99,
payload restrictions on the Node side) are not traced; N4-03 mentions the consequences in
  Redis path, not consumer behavior.
