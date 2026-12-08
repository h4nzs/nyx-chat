# Pass 5 — Focus verification: ratchet v2 (braid SPQR)

This path is **never read** on passes 1–4 (everything says so in
`00-scope.md` respectively). Checked: `spqrWire.ts` (157),
`spqrNegotiation.ts` (289), `spqrSession.ts` (131), `spqrRatchet.ts` (230),
`spqrState.ts` (265), `packages/spqr-wasm/src/lib.rs` (340), op worker
`spqr_ratchet_*`, send/receive integration in `crypto.ts`, and session initialization in
`messagePipeline.ts`. What **isn't** checked: `spqrBench.ts`, Rust executable
(`cargo test`), and example benchmark statistics in `docs/33`.

## 1. Version declaration of only the sealed payload — OK

`versionDeclaration` writes `{ ackV: 2 }` **inside** `sealedPayload`
(`crypto.ts:2214`), and the reading is only from the decrypted plaintext:

```ts
// crypto.ts:3095-3096 (v1) and crypto.ts:552-553 (v2)
const peerVersion = extractVersionDeclaration(decryptedPlaintext);
```

`extractVersionDeclaration` demands a JSON object with exactly `ackV === 2`;
string `"2"`, other numbers, arrays, or legacy text → `null` (`spqrWire.ts:130-139`,
locked `spqrWire.test.ts`). So relay can't claim "peer capable v2"
without spoofing AEAD, and can't delete the declaration without breaking the tag.

## 2. The v2 header is never read as v1 — OK

`parseSpqrHeader(drHeader)` is called **before** skipped-key and before
`worker_dr_ratchet_decrypt` (`crypto.ts:2991-2997`). Invalid v2 header
(`b` is empty, >16 frames, empty frame, not base64url, >4096 characters) → `null`
→ treated as v1 header. This is **on purpose** and safe: a valid v1 header
doesn't have `v`, and `isSpqrHeader` only accepts `v === 2` exactly
(`spqrWire.ts:67-89`). What should never happen — guessing v2 from another form —
nothing.

Noted consequence: because the header is **outside** AEAD (only
sealed `ciphertext`), the relay can change `dr` and make decryption fail.
It's the same as v1 (header `{kemPk, ct, n, pn}` is also outside AEAD) and only
resulted in a DoS, not a forgery — not reported as a new finding.

## 3. Kill switch stops send/ad, not read — OK

- `spqrSendingEnabled()` = build-time `VITE_SPQR_FORCE_V1` **and** kill switch
DEV runtime, read **per submission** (`spqrNegotiation.ts:141-150,220-226`).
- `advertisedCapabilities(enabled)` only advertises `spqr-ratchet` at the moment
  sending permitted (`:172-174`).
- `decryptSpqrMessage` **doesn't** check the switch at all
  (`crypto.ts:509-524` explicit comment) — fixed sent v2 messages
  read, as per docs/33 §33.8.
- Override `VITE_SPQR_FORCE_V2` is only honored when `import.meta.env.DEV`
  (`:104-112`), so there are no additional production knobs.

## 4. State braid transactionality — OK with one question (below)

- `encryptSpqrMessage`: header built **before** `saveSpqrState`
  (`crypto.ts:463-476`), so invalid frames fail to send without
  saves the forward state.
- `decryptSpqrMessage`: `saveSpqrState` only after `worker_spqr_ratchet_decrypt`
  success(`crypto.ts:533-546`); worker throws on AEAD fails **before**
  returns state (`crypto.worker.ts:1979-2003`), so the ciphertext
  Damaged relay does not advance braid.
- `spqrSendStep`/`spqrRecvStep` returns the new state only if all
  series complete; step limit = frame limit (16), and failure → throw
  (`spqrSession.ts:74-111`).
- State >64 KiB rejected **before** scheduled (`spqrState.ts:131-140`), and
  `loadSpqrState` returns the state that is still waiting for debounce (the most recent),
  not the old one from the disk (`:170-181`).

## 5. Batas wire frame braid — OK

`SPQR_MAX_FRAMES_PER_MESSAGE = 16`, `SPQR_MAX_FRAME_B64_CHARS = 4096`,
non-blank, `[A-Za-z0-9_-]+`; `buildSpqrHeader` throws when fouled
(`spqrWire.ts:43-52,91-105`). `spqrRecvStep` also rejected >16 frames
(`spqrSession.ts:118-120`) — multi-layered defense against network headers.

## 6. WASM ABI & entropy — OK

- Module without import (`WebAssembly.Module.imports` checked and rejected if
  exists), memory is taken before `memory.buffer` (grow releases ArrayBuffer) —
  `spqrRatchet.ts:196-224`.
- Host injected entropy via `getrandom` custom backend; `spqr_seed_entropy`
  limits 1..4096 bytes and is **required** before `send` (`lib.rs:157-172,268-277`).
  `spqrSend` returns `ERR_ENTROPY` if the host forgets to inject.
- 256 KiB Scratch with length-rejecting `write_output`/`read_input`
  exceeded buffer; output framing is read strictly (`readFramed` throws when
  melebihi buffer) — `lib.rs:113-121`, `spqrRatchet.ts:130-148`.

## 7. Questions that require maintainer answers (UNVERIFIED)

**Send failed after braid state advanced.** `encryptSpqrMessage` save state
braid (`saveSpqrState`, `crypto.ts:469-473`) **before** caller sends
payload to transport. If the delivery then fails (transport is interrupted, tab
closed, quota IndexedDB), braid has advanced one step while peer has not
receive the frame. For v1, losing one message is safe because of the message key
the next one is dropped off the chain and the peer can skip (MAX_SKIP 1000). For
braid, I **found no evidence** that one missing step always works
saved — SPQR was designed for lost/out-of-order messages, but
I didn't test that claim, and `docs/33` doesn't state it for the "frame
never sent."

Which will confirm: one two-sided test where A `spqrSendStep` then **no**
sends its frame, then A sends the next message and B should still be able to
reading. If it fails, it becomes a Medium discovery (losing the message after
network interference) — not now, because I haven't proven it.

## 8. Concise: what I didn't check

- `cargo test` for `spqr-wasm` and sidecar; no compilation claims.
- `spqrBench.ts` and `docs/33` benchmark numbers (p50 0.26 ms) are not verified.
- E2E `spqr.spec.ts` (two real clients + rollback) does not execute.
- `packages/spqr-wasm/dist/spqr.wasm` is not re-hashed against the manifest
  (`scripts/check-wasm-artifacts.sh` is not executed).
