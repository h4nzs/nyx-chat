# Pass 5 — Delta report

Basis: `537c432b`. Pass 1: `docs/audit/AUDIT_REPORT.md`. Pass 2: `pass-2/`.
Pass 3: `pass-3/`. Pass 4: `pass-4/`. New discovery: `20-findings.md`.
SPQR focus verification: `30-spqr.md`.

## One paragraph summary

Third pass 4 finding **closed in code**: `POST /api/conversations` now
validate `initialSession` with guard ratchet rule (cap 500, base64 ≤8 KB,
device owner must be participant) **inside transactions**, anchors now include
maker device (`includeSelf`), and the sidecar uni line stops reading at
`header + 32 KB + 1` then parses with the same limits. No findings
Critical/High. New focus — SPQR braid line — **found no weaknesses
crypto**: v2 transcript remains the same X3DH, read-only version declaration from
payload that passes AEAD, v2 header is never read as v1, and parser
fail-closed header with clear frame boundaries. What was found was
**recovery asymmetry**: v1 path has old era state archive
(`previous_session_states`), whereas the v2 path does not — the v2 message is from the session era
previously became unreadable after a new session (N5-01, Low), plus drift
documents in `spqrRatchet.ts` (N5-02) and the SPQR suite which **silently skip** if
WASM artifacts are missing (N5-03).

## A. Fixed and verified (with code proof)

| ID | Claim repairs | Proof | Verdict |
|---|---|---|---|
| N4-01 | `initialSession` validated: stamp 500, `deviceId` 1–128, standard base64 ≤8 KB, duplicates merged, device owner ∈ `userIds ∪ pembuat`, empty → 400 | `sessionKeyRelayGuard.ts:180-253` (`authorizeInitialSessionKeys`), `routes/conversations.ts:204-236` (called **inside** `$transaction`, `ApiError` throw → void creation), `conversationSchemas.ts:35-49` (zod stamp before transaction) | **Closed.** Third party `deviceId` is now `403 SESSION_KEY_FOREIGN_DEVICE`; ghost device `403`; no row is written if it is rejected (transaction). |
| N4-02 | Anchor includes creators | `crypto.ts:1018-1026` (`participants = unique([...userIds, myId])`, `{ includeSelf: true }`), `sealSessionKeyForParticipants` bypass own device only for rotation (`:975-979`) | **Closed.** 1:1 builders now have line `issuedByServer`; The claim "not yet called automatically" has been corrected in CHANGELOG. |
| N4-03 | Uni line restricted | `main.rs:801-821` (`uni_read_limit = FRAME_HEADER_BYTES + MAX_BIDI_PAYLOAD_BYTES + 1`, read stops when full) and `:832-834` (`parse_inbound_frame(&buffer, MAX_BIDI_PAYLOAD_BYTES)`) | **Closed** for memory and for forwarding payloads >32 KB. One comment inaccuracy was noted in `20-findings.md` N5-04. |
| N4-04 | Half ticket = no ticket | `main.rs:554-560` (unchanged, indeed fail-closed) | **Closed as documentation.** |

## B. Still open

| ID | Status | Notes |
|---|---|---|
| F-13 | **Not verified** since pass 1 | `pnpm audit --prod` needs network; 0/5 passes run it. |
| CSP `style-src 'unsafe-inline'` | Open, deliberate | Not a script execution vector. |
| Race single-active-device sidecar | **Not verified** | Noted pass 4; not traced, not changed. |
| Coverage | Open | `routes/auth.ts`, WASM KT, `metrics.rs` detailed, Rust/fuzz execution. |

## C. New regression

There is no regression that I can prove. Validation changes simply reject input
who previously wrote the line without rights; legitimate clients send
`encryptedKeyBase64` (standard base64) so it passes the regex, and
`initialKeysPerDevice` empty only occurs if the client fails to seal — on
in that case `startConversation` did not send `initialSession` at all
(`store/conversation.ts:594-602`), so line 400 `INITIAL_SESSION_EMPTY` is not
touched by normal clients.

## D. New findings

| ID | Level | Concise |
|---|---|---|
| N5-01 | Low (High confidence) | **The v2 path has no session era archive.** v1 tries 3 slots `getArchivedRatchetSessions` when messages arrive from the old era; direct v2 line `error` if the braid/authKey state doesn't match that era, and the braid state is just one line per conversation that is removed on a new session. V2 messages that are delayed past session rotation become unreadable, even though v1 in the same position is saved to the archive. |
| N5-02 | Low (High confidence) | `spqrRatchet.ts:26-28` still says "this module **has not been used in the production message line**", even though it was imported from `crypto.worker.ts:38` and used every v2 delivery. Contrary to `spqrNegotiation` (integration on) and CHANGELOG. |
| N5-03 | Low | The SPQR suite uses `const withSkip = HAS_WASM ? describe : describe.skip` (`spqrSession`, `spqrRatchet`, `spqrMessagePath`). On machines without `packages/spqr-wasm/dist/spqr.wasm` the entire crypto test path v2 **passed silently** — misleading green, same pattern as `transport.spec` before pass 1. |
| N5-04 | Information | N4-03's fix comment states "excess bytes = frame too large (not silently truncated)", but `parse_inbound_frame` only reads the first frame; bytes after the declared payload are ignored without error. Not a security issue (the second frame is never processed on the uni path anyway), but the comments promise behavior that doesn't exist. |

## E. Test & checks this pass

- `npx tsc --noEmit` server **exit 0**; web **exit 0**.
- `npx oxlint server/src web/src`: **0 error**, 230 warning.
- `pnpm --filter nyx-server run test`: **779 tests, 777 passes, 0 fails, 2 skips**
  (up 4 from pass 4 — new test `authorizeInitialSessionKeys`).
- `vitest run` 6 file SPQR: **69/69 pass** (wire 8, session 6+9, ratchet,
  state 9, negotiation 21, messagePath 8 — everything runs, not skip, because
  WASM artifacts are present on this machine).
- Not executed: `cargo test` (spqr-wasm/sidecar), E2E `spqr.spec.ts`,
  `pnpm audit --prod`.

## F. Recommended follow-up sequence

1. **N5-01** — decide whether cross-era v2 messages need to be saved: save
   braid state per `sessionId` (not per conversation) and let the reader
   select the era, or document that session rotation breaks the v2 message
   not yet sent. This is a protocol decision, not a patch.
2. **N5-03** — change silent skip to explicit fail (or CI gate
   ensure `dist/spqr.wasm` exists before vitest), so that the crypto suite does not
   ever green because it doesn't run.
3. **N5-02/N5-04** — correct comments to not promise behavior that does not
   there is.
4. F-13: run `pnpm audit --prod` before release.
