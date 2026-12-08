# Pass 6 — Scope, method, constraints

Date: 2026-11-01. Base: `537c432b` + unfinished **working tree** changes
committed (fix pass 5 for N5-02/N5-03/N5-04).

The previous report is read first (`AUDIT_REPORT.md`, `pass-2`…`pass-5`).
Pass 6 does not repeat findings already covered, and prioritizes:

1. verify fix pass 5 is in the working tree (not just the one that was committed);
2. the area that the previous five passes stated **unread**: `routes/auth.ts`
   (1875 lines) — register, login, refresh, recovery, device linking, logout,
   PoW, WebAuthn;
3. special focus of this pass: **session cycle & account recovery** (session creation,
   rotation refresh, revocation, recovery, device linking) — part with
   the biggest consequence if it's wrong and the only auth file that hasn't been
never read it in full.

## Method

- `auth.ts` reads **full** (1875 lines, not grep), then every gate
  matched with the helper it calls (`sessionUtils`, `refreshReplay`,
  `deviceLinking`, `powIdentity`, `sessionKeys`, `atRestSecrets`).
- Each "revocation" path is compared with each other (`/logout`,
  `/logout-all`, `DELETE /api/sessions/:jti`) due to a bug pattern in this repo
  repeats: token is revoked but socket remains alive.
- The five most risky "Verified-OK" claims are re-examined: refresh + rotation
  replay classification, recovery signature, linking flow, WebAuthn UV,
  PoW identity.

## Which is executed on this pass

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | see `10-delta.md` §E |
| `npx tsc --noEmit` (web, including the SPQR working-tree fix) | see `10-delta.md` §E |
| `npx oxlint server/src web/src` | see `10-delta.md` §E |
| `pnpm --filter nyx-server run test` | lihat `10-delta.md` §E |
| `vitest run` 6 SPQR file (after modified working-tree test) | see `10-delta.md` §E |

## What is NOT executed (limitations)

- E2E Playwright/WebTransport, `cargo test` (spqr-wasm & sidecar), `pnpm audit --prod` (F-13), Go KT test, drill, fuzz, DR oracle.
- `routes/auth.ts` **already** full read, but WebAuthn real behavior
  (hardware authenticator), Turnstile, and attestation are only verified from
  code — no real ceremony is performed.
- `packages/keytrans-wasm-v2`, detailed `metrics.rs`, and `web/src/components/*`
  (XSS sink already swept pass 1) not repeated.
