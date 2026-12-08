# Pass 5 — New discoveries

Pass 1–4 findings were not repeated; see `10-delta.md` §A–B. Every finding below
comes from the code read during this pass and carries a `file:line` reference.

---

## N5-01 (Low, high confidence) — v2 path has no session era archive; v1 has

**Concise.** v1 uses three libsignal-style `previous_session_states` slots: messages
which comes from the old DH/X3DH era, still try with the previous archive state
declared failed (`crypto.ts:3007-3045`, comment "FALLBACK ERA ARCHIVE"). Line v2
**doesn't** have an equivalent: it just uses the current state braid, and that state
one line per conversation that is **deleted** every new session.

**Bukti.**

```ts
// web/src/utils/crypto.ts:509-521  (decryptSpqrMessage)
const state = await retrieveRatchetStateSecurely(input.conversationId);
if (!state) return { status: 'pending', reason: 'waiting_for_ratchet_state' };
if (!state.spqrAuthKey || !state.spqrDirection) {
  return { status: 'error', error: new Error('spqr: sesi ini tidak punya state braid (didirikan sebagai v1)') };
}
```

```ts
// web/src/utils/crypto.ts:2991-2997 (path selection, before v1 archive attempted)
const spqrHeader = parseSpqrHeader(drHeader);
if (spqrHeader) {
    return await decryptSpqrMessage({ … });   // ← never touch archives
}
```

```ts
// web/src/utils/crypto.ts:2184 and web/src/lib/messagePipeline.ts:430
await deleteSpqrState(conversationId);           // new session = new braid
```

`spqrState` stores one row per key (`nyx_spqr_state_v1:<conversationId>`,
`spqrState.ts:37,75`), so two eras cannot coexist like states
DR v1.

**Scenario.** A and B are already using v2. A pending v2 message (offline,
transport dropout) bypasses session rotation (A initiates a new X3DH, or B accepts
new handshake and `deleteSpqrState` runs). When the old message finally arrives
arrived: `parseSpqrHeader` recognizes it as v2, `decryptSpqrMessage` uses braid
era **new** → frames don't match → `error`, and v1 archive path doesn't I've tried
it because the function is `return`. In the same position, order v1 saved archive.

**Impact.** Cross-era v2 messages are missing (appears to be a decryption error, isn't it
silent). No leaks or counterfeiting; this is not data loss
symmetric to v1 and not covered by rollback documentation (`docs/33` §33.8
only promises braid state is maintained on rollback, not on new session).

**Repair (not a mechanical patch).** Select one: (a) save braid state
per `sessionId` and let readers try the available eras (v1 archive pattern),
or (b) document that session rotation disconnects unsent v2 messages,
and make sure the sender waits for confirmation before rotation. (b) cheaper, however
must be explicit — current behavior is (b) without documentation.

**Test that caught it.** Simulation of two eras: send v2, session rotation
(`deleteSpqrState` + new handshake), then apply the first era v2 message →
should read (or fail for documented reasons), not a generic
`error`.

---

## N5-02 (Low, high confidence) — document `spqrRatchet.ts` states the module has not been used in production

```ts
// web/src/lib/spqrRatchet.ts:26-28
 * Modul ini **belum dipakai jalur pesan produksi** (lihat `docs/33` §33.7):
 * format wire & state ratchet NYX saat ini beku, dan peralihan ke v2 harus
 * bergerbang kapabilitas + diuji end-to-end dulu.
```

In fact this module is imported by the worker (`crypto.worker.ts:38` `import { initSpqrSession, spqrRecvStep, spqrSendStep }`) and used on every v2 send/receive
(`crypto.worker.ts:1935,1979`), with version decision in `crypto.ts:2226-2231`.
`spqrNegotiation.ts` states integration is **on**. This document drift is dangerous
precisely because it is in the crypto file: reviewer the next could conclude the v2
line is dead and skip it.

**Fixed.** Replace that paragraph with the actual status (active behind
`ackV` + capability + kill switch) and refer to `docs/33` §33.10.

---

## N5-03 (Low) — crypto suite v2 silently skipped without WASM artifacts

```ts
// web/src/lib/__tests__/spqrSession.test.ts:63 (idem spqrRatchet:76, spqrMessagePath:227)
const withSkip = HAS_WASM ? describe : describe.skip;
```

If `packages/spqr-wasm/dist/spqr.wasm` is not present, the entire handshake/ratchet test
v2 **passed without failure** — output remains "passed" with more tests
little. This pattern is exactly what made `transport.spec` carry two bugs
never detected (AGENTS.md). On this machine the artifacts are there so
69/69 actually runs, but a CI that forgot to build WASM will appear green.

**Fix.** `describe.skip` → `describe` with `expect(HAS_WASM).toBe(true)`,
or a CI step that builds an artifact before vitest (and fails if it doesn't exist).

---

## N5-04 (Info) — comment N4-03 promised a rejection that did not occur

```rust
// server/transport-sidecar/src/main.rs:801-806
// ...Now read stops at header + maximum payload + 1 byte;
// excess bytes = frame too large (not silently truncated).
```

`parse_inbound_frame` only parses the **first frame** of the buffer; byte after
The declared payload was never read (`protocol.rs:228-250`). So
frame is `len = 32768` followed by a fixed additional byte `Forward` and byte
the addition was discarded without error. Not a security issue (the uni route is one though
frames per stream, and the second frame is never processed — old behavior), but
the correction comment stated something that was incorrect. Correct the comment, or
reject buffer leaving bytes (`end != buffer.len()`), as intended.
