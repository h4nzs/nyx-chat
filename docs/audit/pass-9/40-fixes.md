# Pass 9 — Perbaikan

Three findings from `20-findings.md`. There were no findings of passes 1–8 being reopened.

## N9-01 — anonymous KT proof via OHTTP sharing one bucket: **CLOSED**

**Root of the problem.** Gateway calls API via loopback, so `req.ip` = `127.0.0.1`
for all OHTTP users. The N8-02 fix uses an OHTTP token subject, however
KT proof path intentionally without token (N7-01) → `clientIpTag('127.0.0.1')` for
everyone, one counter 240/minute. Relay limits 120/minute per client, so
two reasonable clients was enough to drain it, and the failure was mapped to
`unavailable` + backoff — contact verification stops for everyone.

**Fix.** Relay becomes client identity signer, not IP forwarder:

- `server/src/ohttp/clientTag.ts` (new) — `relayClientTag(secret, alamat)` =
  `HMAC-SHA256(secret, 'nyx-ohttp-client-tag-v1:' + alamat)`, base64url; bentuk
tag validated (`^[A-Za-z0-9_-]{16,128}$`). This module **does** import
  `atRestSecrets`/Prisma/sodium, because separate process relays use them.
- `server/src/ohttp/relayApp.ts` — if `internalToken` exists, sends
  `x-nyx-ohttp-internal` + `x-nyx-ohttp-client-tag`. Fixed client header no
  ever forwarded; the address only lives inside the relay process.
- `server/src/ohttp/relay.ts` — reads `OHTTP_INTERNAL_TOKEN` (≥32 characters),
  warns on start if empty (tag off → shared bucket again).
- `server/src/routes/ohttp.ts` — `/relay` in-process installs the header pair
the same; `/gateway` only passes the tag if `trustedRelayClientTag(req)` passes
(internal token matches + valid tag form).
- `server/src/ohttp/gateway.ts` — klaim `x-nyx-ohttp-internal` /
`x-nyx-ohttp-client-tag` from **in envelope** is always discarded; relay value
  installed after sanitation.
- `server/src/utils/clientIp.ts` — `ohttpRelayClientTag()` ago
  `clientRateLimitTag = tag relay ?? subjek token ?? IP`.
- `server/src/ohttp/config.ts` + `server/src/app.ts` —
`OHTTP_INTERNAL_TOKEN` is now also resolved at `OHTTP_TOKEN_MODE=on`
  (explicit only; the relay does not hold `JWT_SECRET`), and `app.ts` sets it
  to the tag module at boot time.

**Why it can't be faked.** Tags are trusted only with an internal token
compared to timing-safe. Without it, the attacker calls the gateway directly
simply create a new tag per request for unlimited buckets; now he falls
to the IP tag as before.

**Test.** `rateLimitIdentity.test.ts` (+2): two different relay tags → different buckets
and not IP tags; tag without/wrong value token → IP fallback; tokenless process
doesn't trust any tags. `ohttp.test.ts` (+2): tag relay forwarded once
and the claim from the envelope is discarded; without `clientTag` both headers do not appear.
`clientIp.ts` no longer changes the behavior of non-OHTTP traffic (old tests still pass).

**Observabilitas.** `nyx_ohttp_client_tag_total{status}` (`utils/metrics.ts`)
dihitung per request gateway: `tagged`, `untagged`, `untrusted`, `no-token`.
`no-token` is an empty `OHTTP_INTERNAL_TOKEN` flag in the API process (or relay);
previously that state was only visible as `unavailable` + backoff on the client.
Labels are just enums, without addresses/tag values/account ids. Locked test in
`rateLimitIdentity.test.ts` (klasifikasi + eksposisi Prometheus). Alert
`NyxOhttpClientTagMissing` (warning, `for: 10m`) lights up when >50% requests
gateway status `no-token|untagged|untrusted` — ratio, so that one probe or
a direct call to the gateway does not raise an alarm. Drill: one case firing
+ two cases do not turn on in `ops/prometheus/tests.yml`; `SKIP_LIVE=1 scripts/drill-alerts.sh` pass (44 rules, 44 drilled).

**Limits remain.** Tags are per **address** identification, not per account —
multiple accounts on one IP share a bucket. Operation without `OHTTP_INTERNAL_TOKEN` in
both processes return to the shared bucket (relay alerted, documented in
`docs/10` §10.18 and `docs/34` §34.7).

## N9-02 — "none" and "unknown account" pins are not differentiated: **CLOSED**

**Fix.** `web/src/lib/ktConfigPin.ts` adds `resolveKtConfigPin()` with
four states: `pin`, `empty` (TOFU), `unknown-account`, `unreadable` (line exists
but cannot be opened/parsed). `loadKtConfigPin()` persists as a shape
old (`pin` or `undefined`).

`resolveConfig` (`web/src/lib/ktBundleProof.ts`) only accepts `pin`/`empty`;
`unknown-account` and `unreadable` throw plain errors resulting in a verdict
`unavailable` and try again later — not accepted without comparison, and not
`unverifiable` (no evidence of attack).

**Test.** `ktConfigPinScope.test.ts` (+1): `empty` → `pin` → `unknown-account`
after logout → `unreadable` for JSON is corrupted and for ABI pin 2 is not shaped
legal. Existing N8-03 tests continue to pass without changes.

**Limit.** Local TOFU fixed pin: attackers who take control of IndexedDB and
`masterSeed` when the vault is open can still write pins. That's the limit
declared in the module header, not the one closed this pass.

## N9-03 — each rotation shifts the era archive: **CLOSED**

**Perbaikan.** `rotateSpqrStateForNewSession` (`web/src/lib/spqrState.ts`)
compares active state with archive slot 0 (version + bytes) before shifting.
If identical — the era has never advanced because the X3DH session was reborn without the v2 message —
archives are **not** shifted and not rewritten; the active row remains deleted as is
normal. Rotation after the forward state behaves exactly as before.

**Test.** `spqrState.test.ts` (+2): rotation without progress does not add a second slot
and keep the active row blank; rotation after the forward state results
`[terbaru, sebelumnya]`.

**Limit.** Byte comparison means the state changes and then returns to form
originally still considered advanced (not dangerous: just adds one slot). How much
often nascent sessions in the field remain unmeasured — these improvements close
the loss, not measuring the frequency.

## Executed check

| Check | Results |
|---|---|
| `npx tsc --noEmit` (server) | **exit 0** |
| `npx tsc --noEmit` (web) | **exit 0** |
| `npx oxlint server/src server/tests web/src/lib` | **0 error**, 66 warning |
| `tsx --test` ohttp + rateLimitIdentity + envExample + ktQuery | **42/42 lulus** |
| `vitest run` spqrState + ktConfigPinScope + ktBundleProofV2 + spqrEraArchive + spqrMessagePath | **39/39 lulus** |
| `npx oxlint` changed test file | **0 warnings, 0 errors** |

Not run: E2E Playwright, fuzz, 58 tests Go KT, drill DR/restore KT, DR
oracle, full vitest web suite, real OHTTP load test (N9-01 impact calculated from
code, and now proven at the unit level).
