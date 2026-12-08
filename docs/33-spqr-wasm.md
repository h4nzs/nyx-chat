# 33 — SPQR WASM: ratchet PQ with forward secrecy **and** post-compromise security

> **Status: COMPLETE (2026-10-14).** WASM wrapper + test + benchmark
> (2026-10-13), negotiation prerequisites/state (2026-10-14), and **path integration
> message** — wire v2 version + in-band version declaration + side by side state +
> rollback + E2E Chrome — all landed (§33.10). The v1 path remains frozen and
> keep default; v2 is only used after **peer proves** can read it.

Rencana & acceptance gate: `docs/30` §30.8. Pin: crate `spqr` v1.6.0
(SparsePostQuantumRatchet, commit `06959b4708f9`, AGPL-3.0).

## 33.1 Why SPQR

NYX's hybrid DR now has **PQ forward secrecy** from the KEM step
(`KEMs`/`KEMr`/`savedCt`, header `ct` 1120 bytes through `ackKem`) — compromising
the state today does not open past messages. What is missing: **post-compromise
security PQ** — once the state leaks, the ratchet never fully recovers because its
public ratchet part is still based on classic DH + a one-shot KEM.

SPQR replaces that part with **ML-KEM Braid**: a set of loss-tolerant chunks
(Reed–Solomon erasure coding) exchanged in both directions, so that
(a) an old state cannot read past messages (FS), and (b) after the next braid
exchange, an attacker who once stole the state **loses** access
(PCS). The `spqr` crate deliberately exposes only **message keys**, not the message
format — so the NYX symmetric chain (XChaCha20-Poly1305) does not need to change.

## 33.2 Artifacts

| File | Contents |
|---|---|
| `packages/spqr-wasm/src/lib.rs` | Rust wrapper: Primitive ABI, host injected entropy |
| `packages/spqr-wasm/build.sh` | build to `wasm32-unknown-unknown` (without `wasm-pack`), copying `Cargo.toml.in` → `Cargo.toml` |
| `vendor/signal/spqr/` | crate `spqr` **ter-vendor** (pin §30.2), sumber default `build.sh` |
| `packages/spqr-wasm/dist/spqr.wasm` | **committed artifact** (±507 KiB) from that vendored source — hash pinned in `packages/wasm-artifacts.json`, rebuilt every push by CI (job `wasm`) |
| `web/src/lib/spqrRatchet.ts` | TS wrapper: framing, result code, `SpqrError`, entropy injection |
| `web/src/lib/spqrBench.ts` | harness benchmark (gate §30.8 point 5) |
| `web/src/lib/__tests__/spqrRatchet.test.ts` | 10 property tests with real build modules |
| `web/src/lib/__tests__/spqrBench.test.ts` | runner benchmark (`NYX_BENCH=1`) |

Detail build & ABI: `packages/spqr-wasm/README.md`.

## 33.3 Contracts that are easy to go wrong

1. **Zero import.** The WASM module must not pull in any host functions
   (no `wasm-bindgen`). Guarded test (`WebAssembly.Module.imports` must
   empty) — this is what makes it unnecessary for clients to trust glue JS.
2. **Entropy injected after/before correct.** `spqr_seed_entropy` read
   scratch input that is **same** as state, so the sequence is: seed entropy →
   write state → call `spqr_send`. Wrong order = state overwritten.
3. **`memory.grow` releases the ArrayBuffer.** The first access to the Rust scratch triggers
   lazy allocation + `memory.grow`; The already held ArrayBuffer is finished
   ter-`detach` (in this jsdom/V8 environment even `memory.grow(0)` **not**
   fix it). Therefore the wrapper calls the memory getters
   (`spqr_in_ptr`/`spqr_out_ptr`/`spqr_out_len`) **first** and read
   `memory.buffer` at the end. The symptom was: `TypeError: Cannot perform Construct on a detached ArrayBuffer` on the second/next instance.
4. **`env` WASM must be empty on the Rust side.** Example "quick way" `wasm-pack`
   on this crate it will pull the browser backend `web-sys`/`rand`; we don't
   use that route.

## 33.4 Tests that lock behavior

`web/src/lib/__tests__/spqrRatchet.test.ts` (10 tests, build result module):

| # | Property |
|---|---|
| 1 | module without import + entire ABI exported |
| 2 | empty state vs initial state are different |
| 3 | version negotiation completed after first exchange (`NEGOTIATING` → `V1`) |
| 4 | `send`/`recv`: message key agrees, state advances, key changes per message |
| 5 | host entropy: fixed source → identical messages & state (module does not have its own RNG) |
| 6 | less entropy → `SpqrError(4)`, not trap |
| 7 | loses **1..N−1** messages → next message remains agreed, then ratchet heals (synchronous reverse direction) |
| 8 | sending **out of order** → the key for each message remains the same (skipped key) |
| 9 | loses **two-way alternation** → state remains in sync |
| 10 | fuzz: dozens of random inputs do not crash the instance (error = `SpqrError(1/3)`, not trap/abort) |

If `dist/spqr.wasm` is not present, suite **skips** (not fails) — same as
Another test convention that requires build artifacts.

### Honest coverage limits

Gate §30.8 point 2 reads "packet loss 1..N−1 **chunk** → messages can still be
reconstructed (erasure coding actually works)”. The chunk/erasure layer is present in
`spqr::v1::chunked` which is `pub(crate)` on the pinned crate — so it drops **per chunk**
cannot be triggered from the public ABI without forking the crate (forbidden §30.1). What
is tested here is the form that can be observed from the outside: **message missing** and
**exit sequence message**, and both recovered (tests 7–9). Evidence Chunk level erasure
coding now comes from the internal test crate on the pin the same thing, and the test is
**actually executed** (§33.6): the crate model is one step `send` = one chunk on the wire,
so dropping the message in the orchestrator the test = drops the chunk.

## 33.5 Benchmark (gate §30.8 point 5)

`NYX_BENCH=1 pnpm --filter nyx-web run bench:spqr` — 500 steps/direction, dev engine
(2026-10-13):

| Metrics | Value |
|---|---|
| WASM module size | 506.7 KiB |
| First message (negotiation) | msg 37 B, state 3.8 KiB |
| Established message | msg 37 B, state 3.8 KiB, key 32 B |
| `send` (full ratchet stroke) | p50 **0.26 ms**, p95 0.60 ms |
| `recv` | p50 **0,12 ms**, p95 0,41 ms |
| Bytes per step | wire **38.5 B**, state **3.8 KiB** |
| Heap peak during benchmark | 51.4 MiB |

Interpretation (which determines integration design):

- **Cheap CPU**: 0.1–0.3 ms per step on dev machine. On a production VPS (4 cores,
  `docs/10` §10.1) is still orders of magnitude faster than the budget
  per-message encryption, so the PQ ratchet is not a CPU bottleneck.
- **Small wire, large state.** Order braid only 37 B in steady state (chunk
  erasure is sent when needed), but **state 3.8 KiB is rewritten every time
  step**. Architectural consequence: state must be stored in a sealed keychain
  (`ENC1:`) with debounced/coalesced writes per batch of messages—instead of one storage write per message.
- **State size grows** if skipped keys accumulate (missing messages in a row
  holding key), so store v2 needs the same retention limit as DR now.

Numbers are what they are; the regression guard threshold is at `SPQR_BENCH_BUDGET`.

## 33.6 Proof of pinned crate — **PASS (2026-10-14)**

Plan: run internal test crate `spqr` on crate pin
(now available in repos: `vendor/signal/spqr`; `scripts/vendor-signal.sh`
copied it from checkout `~/signal/SparsePostQuantumRatchet`) as proof
second. Before this step
recorded as "not yet executed" due to time budget; now run and
the results are recorded as is:

| Command | Results |
|---|---|
| `cargo test --release --lib` (stable 1.95.0) | **failed to compile**: `error[E0658]` — `std::assert_matches` is still unstable (used `src/lib.rs`) |
| `cargo +nightly test --release --lib` (nightly 1.101.0) | **57 passes; 0 failed; 0 ignored** in 12.5 s, exit 0 |

The checked checkout is the **same pin** that compiles to WASM for the path
v2: HEAD `06959b4708f9` = v1.6.0 (pin §30.2), working tree without code changes
(the contents are now stored intact in `vendor/signal/spqr`, so `cargo +nightly test --release --lib` can be repeated from this repo).
Also passing was the property test proptest crate (`random_balanced`,
`random_balanced_out_of_order`, `chaos`, `onlineoffline_healing`,
`random_slow_alex_healing_auth_bidir`, `hybrid_ratchet`). Honest notes about the matter
wording gate: what is executed is **target native**, because of the Rust test harness
(`#[test]`) cannot be executed on `wasm32-unknown-unknown` without a party harness
third; the behavior of the **WASM build** module itself is locked separately by 13
test `spqrRatchet.test.ts` + 13 running tests `spqrSession.test.ts` (§33.10)
against `packages/spqr-wasm/dist/spqr.wasm`.

### Loss per chunk (gate point 2) — evidence from inside the crate

The crate model is **one step `send` = one chunk on the wire**
(`v1/chunked/states.rs`: `send_hdr_chunk`, `send_ek_chunk`, `send_ct1_chunk`,
`send_ct2_chunk`), and the test orchestrator drops the messages one by one
(`orchestrator::drop_message_at`, probability at `chaos`/`onlineoffline`). So
drop in orchestrator = drop **per chunk**, exactly as the gate sounds. Who passed
and relevant:

- `v1::test::chaos` — 10,000 ticks: 70% out of sequence, 10% of messages (=chunks) lost.
- `v1::test::onlineoffline_healing_unidir` — 100,000 ticks with 4–5% chunk lost.
- `v1::test::balanced_healing`, `random_balanced`, `random_balanced_out_of_order`,
`random_slow_alex_healing_auth_bidir` — healing after random loss.

(`v1::test::*` uses `v1::chunked::states::States` — chunked path, right
unchunked.) The remaining limit is therefore no longer "no evidence", but rather
**granularity of observations**: the tests prove ratchet **healing** (key
the next epoch agrees after the chunk is gone), not a separate statement
"message X is reconstructed from N−1 of its N chunks", cause
`chunked::states::recv` returns the secret epoch, not the message payload.

## 33.7 Message path integration (landed 2026-10-14 — see §33.10)

> **Reverified 2026-10-17 (M8 line `docs/30`):** three "Remaining" points in
> the bottom is indeed closed, and now has a guard that can be run on
> machine without Postgres/Redis: `web/src/lib/__tests__/spqrMessagePath.test.ts`.
> What **still** can't be run on this machine is E2E itself
> (guardrail `reset-test-env.ts`, see §33.10 "Frank limits").

Plan §30.8 points 2–3 call for move `KEMs/KEMr` in
`web/src/workers/crypto.worker.ts` is replaced with braid SPQR, **selected through
capability** `spqr-ratchet` (already declared in
`packages/shared/src/transport.ts`, intentionally **not** advertised by client), with
The old peer remains path v1 and state v1 remains `ENC1:` in the keychain.

**Remaining previously recorded** — point 1 (new wire version in header DR + ack) and
point 4 (gate E2E) — **done** (§33.10): v2 header `{v:2,b:[…]}`,
declaration `ackV` in the sealed payload, and the E2E spec `web/e2e/spqr.spec.ts`
prove the envelope on the server is really `dr.v === 2`.

What makes it not just an API call (that's all taken care of, in detail
in §33.10):

1. **The wire format has also changed.** The DR header now carries `ct` (1120 bytes)
to `ackKem`; replacing generator `KEMs/KEMr` changes header contents and
   hence **protocol frozen** `docs/04` — needs a new version, not a patch.
2. **State of both paths must coexist.** Negotiate SPQR version
   (`NEGOTIATING` → `V1`) is a *protocol* state, not a flag; transfer must be
   idempotent and can be rolled back without losing reading ability
   old message.
3. **Anti-downgrade.** The v2 path should only be active if **both** clients
   advertise capabilities; the server never determines the primitives. This
   requires a mandatory handshake (`transport hello`/capability) change
   diuji end-to-end.
4. **Verification gateway.** No E2E (client↔real client via sidecar + Redis),
   header changes cannot be proven non-regressive — and `docs/30` §30.1
   forbid touching frozen crypto trails without it. (Note 2026-10-17:
   Postgres/Redis on this machine **is** — `pg_isready` accepts connections and
   Redis answers `PONG`; blocking E2E is guardrail `NODE_ENV`,
   see §33.10 "Honest limits".)

The above points used to make WS-D stop at verifiable limits
static + unit tests. Everything is now covered (§33.10) with the new wire version,
not a patch on a frozen trail.

**Point 3 completed for both transports (2026-10-16).** Capability
`spqr-ratchet` used to only be able to come from the WebTransport sidecar — so the client
who are forced to use WSS (the network blocks QUIC, which actually happens a lot)
**always** seen as legacy and the v2 path is practically never used,
even though both peers have mutually stated that they are capable via `ackV`. Now the WSS path
negotiating its own capabilities: the client advertises its listings on
`handshake.auth.capabilities`, gateway reply event `capabilities` contains
slice with `SERVER_CAPABILITIES`, and the client closes both paths via one
function (`finishCapabilityNegotiation`) so that the two transports cannot deviate
about "when will the negotiations be finished". Details + parity table: `docs/29` §5.6.

An important note that still applies: relay capabilities are only **gates
rollout**. Which allows sending v2 fixed in-band peer proof (`ackV` in
sealed payload, AEAD authentication) — relay never knows the version of any peer,
and should not be given that authority.

## 33.9 Landed integration prerequisites (2026-10-14)

The two things that §33.7 calls integration barriers are already done **outside**
crypto path is frozen, so can be tested without E2E:

### `web/src/lib/spqrNegotiation.ts` — version decision (pure, 21 tests)

Coded rules, all consequences of costly transition errors:

1. **Capabilities are only read when a session is ESTABLISHED.** A session that is already running
maintains its version (`reason: 'established'`) despite capability news
the next is different — rematching mid-session is the easiest way
   lose message history. The legitimate capability comes from **handshake transport
   authenticated**, not from the message payload.
2. **Anti-downgrade:** v2 only when BOTH sides advertise `spqr-ratchet`.
   Peer legacy → v1, not “try v2 and hope”.
3. **Single switch `SPQR_INTEGRATION_ENABLED`** determines whether the client
advertises capabilities (`advertisedCapabilities()`). The value is **current `true`**
(v2 path can already process messages, §33.10); the reason this switch exists remains
in effect as the only place where “can advertise” is decided — capabilities
implementation without lead peers to choose versions that cannot we read.
4. **Explicit rollback:** `planRatchetRollback('v2')` → `{ version: 'v1', preservedVersion: 'v2' }`. The caller MUST maintain state v2 (window
   read old messages); this module does not delete anything.

The capability name is taken from `CLIENT_CAPABILITIES.SPQR_RATCHET` (`@nyx/shared`),
applies the same parity as the Rust sidecar (`transportCapabilities.test.ts`).

### `web/src/lib/spqrState.ts` — braid state per session (9 tests)

Benchmark §33.5 gives two numbers that determine the design: cheap ratchet stroke
(p50 0.26 ms) but **state 3.8 KiB is rewritten every step**. So module
it's not just a storage wrapper:

- **Sealed `ENC1:`** (masterSeed), same as state DR v1 — state braid contains
  ML-KEM chunks that have not been exchanged, and leaking them = losing PCS.
- **Write coalescence** 250 ms (`SPQR_STATE_WRITE_DEBOUNCE_MS`): message burst → one
  write. `flushSpqrState()` force write (tab hidden/exit), ` discardPendingSpqrState()` discards the queue without writing (wipe).
- **64 KiB limit** (`SPQR_MAX_STATE_BYTES`, ~16× steady state) checked **before**
  queued — state that is bloated due to skipped keys accumulating is rejected
  with looks, instead of writing 8 KiB every step.
- **Fail-closed when read:** cipher that cannot be opened (locked vault, row
  broken) results in `undefined` — the caller must start a new session, right
  uses an empty state that breaks the chain without sound.
- **Byte opaque:** WASM module's fixed state format (`spqrRatchet.ts`); module
  I don't know what's in it.

## 33.10 Messaging path integration — truly landed (2026-10-14)

### Wire: new version, not a patch

| | v1 (beku) | v2 (braid SPQR) |
|---|---|---|
| Header | `{kemPk, ct, n, pn}` | `{v: 2, b: [frame…]}` |
| Ratchet material | `ct` KEM 1120 B (+`ackKem` for omit-ct) | frame braid 37 B established |
| Message key | DH + X-Wing move | `spqr_send`/`spqr_recv` (ML-KEM Braid) |
| The rest of the path | pad 8 KB + nonce 24 B + XChaCha20-Poly1305 | **same** (identical ciphertext form) |
| Declaration | `ackKem` | `ackV: 2` (unlockable version) |

- `web/src/lib/spqrWire.ts` — bentuk header v2 + parse fail-closed (batas frame,
long, base64url) + `ackV` (write/read from sealed payload).
- `web/src/lib/spqrSession.ts` — step orchestration: **one user message = one wire message** even if the crate goes through a keyless state (frames are collected),
  and `SpqrSessionError` if the key never exists (fail-closed, not writing
  message that cannot be opened).
- Op worker `spqr_ratchet_init` / `spqr_ratchet_encrypt` / `spqr_ratchet_decrypt`
load WASM **lazy** (asset URL fetched when v2 is first deployed) and use
  same padding/AEAD as v1.

### Who decides v2 (layered anti-downgrade)

1. **Integration switch** (`SPQR_INTEGRATION_ENABLED`, kill switch
   `VITE_SPQR_FORCE_V1=1`, plus kill switch **runtime** `localStorage['nyx_spqr_force_v1']`
which is only active in DEV builds) — the operator forces all submissions & ads to
   v1; state braid is not removed and **v2 read path remains alive**, so the message
   v2 that has been sent does not change to become unreadable. The switch reads **per
   delivery** (`spqrSendingEnabled()`), so rollback takes effect without reloading;
   the old decision of reading build-time constants (e.g. read gates) was intentional
   does not also turn off decryption.
2. **Transport capability** `spqr-ratchet` (client ∩ sidecar). The sidecar now
advertises it (`SERVER_CAPABILITIES`) as a **deployment** switch; without
   the client remains on v1 even though it is both new.
3. **Peer declaration** `ackV: 2` in the sealed payload — the only evidence
   considered valid. **Without it no v2 messages are ever sent.** Consequences:
   legacy clients never accept headers they can't read.

The decision is in `spqrNegotiation.resolveOutboundRatchetVersion` (pure,
idempotent, 7 tests): v2 only if all three are met; sessions that are already v2
**sticky** (capabilities lost when reconnect does not downgrade),
and rollback returns `preservedVersion: 'v2'` so the caller doesn't
remove state braid.

### State berdampingan & rollback

- State DR v1 remains in its old row (never overwritten) — rollback path
  always available.
- Braid state is stored per session in `kvStore` (`nyx_spqr_state_v1:<conv>`, sealed
  `ENC1:`), write in-coalescence 250 ms, read from pending queue if not already
  flushed (important correction: without it the next step reads the old state),
  is flushed when the tab is hidden, and flushed when wiped (`nukeProtocol`).
- Braid roots = secret X3DH `sk` (same on both sides); braid role `A2B`
  (initiator) / `B2A` (recipient). Both ride on the DR state line
  (`spqrAuthKey`/`spqrDirection`) so that the state braid remains **born lazy**.
- Incoming v2 messages for old sessions (established before v2 existed) → error
  visible, not the v1 line trial.

### Executed evidence (not claims)

- `web/src/lib/__tests__/spqrSession.test.ts` (13 test, real WASM module +
scripted fake ratchet): key agreement via step API, real sequence
  "B2A sent v2 first", message lost/out of sequence, host entropy, duplicates
  rejected crate (→ MK cache must be checked first), loop without key →
  `SpqrSessionError`.
- `web/src/lib/__tests__/spqrWire.test.ts` (8 test): round-trip header, header v1
never considered v2, parse limit, `ackV`.
- `spqrNegotiation.test.ts` (21 test) + update `transportCapabilities.test.ts`:
full v2 rules + Rust sidecar parity.
- **`spqrMessagePath.test.ts` (8 tests, added 2026-10-17)** — closing the distance
between a single module unit test and E2E: a series of **message paths** that
  actually (v1 first → `ackV: 2` of peer → v2 `{v:2,b:[…]}` without
  `kemPk`/`n`/`pn` → peer opens it via real braid + real XChaCha20 →
  rollback maintains braid state while v2 peer messages remain read),
  plus **source guard** which locks the call sequence in `utils/crypto.ts`,
  the third is the op worker, and the proxy. The reason is there: E2E cannot be run on
  each machine (see limits below), while three items were recorded
  as "Remainder" (§33.7) is guarded only E2E.
- `cargo test` sidecar: `server_advertises_spqr_ratchet_as_deployment_switch`.
- **E2E** `web/e2e/spqr.spec.ts` (real Chrome, server + 2 clients): order v1 more
  first → peer says capable → next message v2 → **peer reads plaintext**
  → the envelope on the server is checked: there is `dr.v === 2` with `b` and without `kemPk`.
  Run local without sidecar:
  `VITE_SPQR_FORCE_V2=1 pnpm --filter nyx-web dev` ago
  `npx playwright test --project=chrome e2e/spqr.spec.ts` (skip with reason
  written if the v2 line is indeed not active in that environment).
- **E2E rollback (§33.8) — two real clients, passed 2026-10-14:** after v2 session
  standing in either direction, one client is forced back to v1 via the kill switch
  **runtime** DEV (because `VITE_SPQR_FORCE_V1` build-time can't tell the difference
  two clients from one dev server). From a real envelope on the server:
  rolled back client **sends v1 again** (`kemPk`, no `v`), peer (v2 session)
  read it anyway (v1 state is never overwritten), and v2 messages from peer **remain
  read** on the rolled back client. State braid after rollback is still there
  (`loadSpqrState` → `version: 'v2'`) — rollback does not delete anything.

### Honest limits

- **E2E cannot be run on all machines:** `web/e2e/global.setup.ts`
  calls `server/scripts/reset-test-env.ts`, and the script **refuses**
  (exit 1) if `NODE_ENV=production` — the machine whose `server/.env`
  `NODE_ENV=production` (includes this repo's working engine, verified
  2026-10-17 without touching data) can't run any spec. Don't
  bypassed by changing `.env`; run it with a separate test env.
- Gate §30.8 point 1 **closed on the same pin** (§33.6): 57 internal tests
  crate lulus (`cargo +nightly test --release --lib`, HEAD `06959b4708f9`,
exit 0); stable couldn't compile it (`assert_matches` unstable).
- Gate point 2 (loss per chunk) now relies on chunked tests in the crate
  (§33.6); the only remaining limit is the observational granularity of the public ABI
  (§33.4).
- ~~WASM module not precache~~ **Precached (2026-10-14):**
`injectManifest.globPatterns` in `web/vite.config.ts` now contains `**/*.wasm`, so
`spqr-*.wasm` **and** `keytrans-*.wasm` join the manifest (verified at `dist/sw.js`).
Measurable costs: PWA installs increase by **818,678 bytes ± 0.8 MB** uncompressed
(spqr 518,832 B + keytrans 299,846 B) — intentionally accepted so that v2 path is
available offline from install, not dependent on HTTP cache which can be revalidated.
If the module still cannot be loaded, delivery falls to v1 (safe, peers can read).

## 33.8 Rollback

**[AUDIT PASS 8 — N5-01 CLOSED] Braid era archive, same pattern as v1.**
Pass 5 notes an honest limit: the v1 path saves old session era messages
via three archive slots, the v2 line does not — `spqrState` only has one line per
those conversations and lines are deleted when a new X3DH session is born, resulting in v2 messages
pending ones (peer offline, transport disconnected) become permanently unreadable.

Now every rotation session **archives** the braid state first
(`rotateSpqrStateForNewSession`): active row is shifted to
`nyx_spqr_state_v1:<conversationId>#era_0..2` (FIFO, three slots, newest in slot
0, sealed `ENC1:`), then the active line is deleted. Reader tries state
current era; if the frame is rejected, it tries archive slots sequentially
(`loadArchivedSpqrStates`). Archives **never promoted** and no
saved forward — writing the old era state to the active row will rewind the braid
current era — so the active era remains the sole owner of the active row, exactly
like `previous_session_states` in v1.

Proved: `spqrState.test.ts` (rotate flush write pending, FIFO,
sealed, `clearSpqrStates` participates in cleaning archives) and
`spqrEraArchive.test.ts` with real WASM module — state era 2 **rejected**
frame era 1, state era 1 of the archive produces the same message key as
sender, and decryption of the archive does not change the active row. Fixed limits
there is: session rotation removes the old era key from the DR state, so the contents of the old era message
which **just** received after the archive was wasted (more than three rotations) still cannot be opened; archives extend the window, not replace delivery
ulang.

**[AUDIT PASS 9 — N9-03] Rotation without progress does not shift files.** Session
New X3DH can be born repeatedly without a single v2 message in between (retry
handshake, both sides set up a close session). It used to be every writing rotation
reset an almost identical state to slot 0 and shift the remaining era
needed, so the "three eras" window could run out much faster than
promised. Now `rotateSpqrStateForNewSession` compares state
active with slot 0 first: if the version and bytes are the same (era never
forward), the archive **is not** shifted and the active row remains deleted as usual.
Locked two tests in `spqrState.test.ts` — non-forward rotation does not add
slot, and rotation after the forward state still shifts to `[new, old]`.

**[AUDIT PASS 10 — N10-04] Progress marker, not byte comparison.** Guard
above only recognizes states that are **byte-identical** to slot 0. Initial state
the new X3DH session is always different because the `authKey` is different, so two eras without
a single v2 message still takes up two slots — probe pass 10 with `spqr.wasm`
the build results show two different 118 byte initial states and an archive
filled with 2 slots. Now the state line carries the marker `advanced` (field `a` on
Sealed JSON): `saveSpqrState({ advanced: true })` is used **only** by
real ratchet step (`encryptSpqrMessage` and decrypt path in
`utils/crypto.ts`), while the initial state of the era does not set it. `rotate…`
archives **only** eras that were ever advanced; no traffic era v2 removed
without shifting FIFO. Old lines that do not have markers are considered to have progressed
(it's better to keep epochs that may contain traffic than to throw them away).
**[AUDIT PASS 11 — N11-01/N11-02/N11-03] Default reversed, test numbers corrected.**
The default marker `false` creates a new caller who forgot to mark
**quietly** ditching the old era — the N5-01 bug class returns silently. Now
`saveSpqrState` treats state as advanced **except** the caller
write `advanced: false` explicitly; only the initial state of the era has not
carries a message that may use that value, and there is currently no author
such production (both lines in `utils/crypto.ts` mark `true`). Numbers
correct: two eras without traffic are **marked** `advanced: false` →
archive **zero** slots (old era discarded, new era removed on rotation); that era
move forward to `[new, old]` and the marker is carried over. Locked
`spqrState.test.ts` (“rotate new era without traffic does not shift archives”,
“save without bookmarks is considered advanced: old eras remain archived”) and
`spqrEraArchive.test.ts` (old era frame remains open from archive after
rotation, including the case of the new era without traffic).

Two paths, both of which **do not delete** any state:

1. **Peer stops asserting v2** (`ackV` is missing) → delivery returns to v1.
2. **Kill switch operator** — `VITE_SPQR_FORCE_V1=1` (build-time, applies to
   entire deployment) or `localStorage['nyx_spqr_force_v1'] = '1'`
   (runtime, **DEV build only**; used by E2E to rollback one client only).
   The effect: ship v1, stop advertising capabilities, stop writing
   `ackV: 2`. **V2 read path is not disabled** — see §33.10.

What E2E proves (§33.10) and cannot prove unit tests: in v2 sessions
real, the rolled back client actually sends the v1 header again, the peer remains
can read that message, and incoming v2 messages remain readable on that client
rolled back.

- `spqr-ratchet` capability not advertised → still no v2 client on
  production; removing this module does not change any client behavior.
- WASM artifacts are not imported from `main.tsx`/app bundle (no charge
  parse/eval on boot): it is lazily fetched when v2 is first used. **What
  changed 2026-10-14:** it now joins **precache SW** (`**/*.wasm`), so cost
  the only thing is the PWA install size (±0.8 MB for spqr + keytrans).
- If the v2 line is later activated and then cancelled: capability is turned off →
  negotiation falls to v1 and state v1 (which is never overwritten) directly
  reused.
