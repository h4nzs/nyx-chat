# STATUS — machine-checked facts

> This file is **not** a narrative document. It holds only facts that can be
> proven from the code, and `node scripts/check-status.mjs` (CI job `lint`) fails
> if any fact does not match. Other documents refer here instead of copying the
> status.
>
> If you add relay capabilities, install a new privacy route, or add a privacy
> switch, change this file **and** the code in the same commit.

## Version

- app: 3.0.0

## Relay capabilities (SERVER_CAPABILITIES)

- hello-v1
- spqr-ratchet
- pq-v2
- receipt-batches-v1

## Privacy routes (installed in server/src/app.ts)

- /api/keys/kt
- /api/keys
- /api/call-tokens
- /api/presence
- /api/pir
- /api/ohttp
- /api/mailbox

## PIR

- suite: `xor-pir-v1`
- route: `GET /:server/manifest`, `POST /:server/query`

## Privacy switches

| Flag | Default | Effect when off |
|---|---|---|
| `PIR_ENABLED` | on | Explicit `0` only (tests): `/api/pir` is not installed (404); boot fails without `PIR_SERVERS`/keys; production rejects off |
| `OHTTP_ENABLED` | on | Explicit `0` only (tests): the OHTTP relay/gateway is not installed; boot fails without keys; production rejects off |
| `MAILBOX_PUSH_WAKEUP` | on | No content-free push wake-up on mailbox post (the payload is always generic and never contains identity/message data) |
| `PRIVACY_STRICT_MODE` | off | `1` disables the mailbox push wake-up even when VAPID keys are configured |
| `KT_QUERY_URL` | required | Server fails to boot without it; `/api/keys/kt/*` serves KT v2 verification |
| `KT_V2_SERVER_URL` | required | Server fails to boot without it; KT v2 log writes stay active |
| `VITE_OHTTP_ENABLED` | on | `0` makes search, group sync, KT search, PIR, presence, sealed mailbox post/pull/credential/push and token-scoped metadata calls go straight to the API (the API/edge sees the IP). The compiled default is on; a failed envelope is an error, never a direct retry. JWT-only routes stay outside the OHTTP allowlist |
| `VITE_PIR_ENABLED` | on | Explicit `0` only: search falls back from PIR to the direct OPRF + database path |
| `VITE_PIR_OPRF_ENABLED` | on | Explicit `0` only: the raw identifier is used as the query instead of the OPRF index |
| `PREVIEW_TOKEN_SECRET` | required for preview | Missing/under 32 chars: `/api/previews/token` answers 503 and link previews are unavailable (no direct API URL route exists) |

## Production profile

- `deploy.yml` injects `VITE_OHTTP_ENABLED=1`, `VITE_OHTTP_TOKEN_MODE=on`, `VITE_PIR_ENABLED=1` and `VITE_PIR_OPRF_ENABLED=1` into the production web build.
- `deploy.yml` requires `VITE_PIR_MANIFEST_KEYS` (two different 1952-byte ML-DSA-65 server keys) and `VITE_PIR_RELAYS` (two different relays) secrets, and asserts them before building.
- The VPS env guard runs the real `loadOhttpConfig`/`loadPirConfig` validators before `pm2 delete`, requiring `OHTTP_ENABLED=1`, `PIR_ENABLED=1`, `PIR_OPRF_ENABLED=1`, valid OHTTP keys, at least two PIR servers, and valid PIR manifest/signing keys (docs/10 §10.19).
- Repo defaults are on too: boot fails without OHTTP/PIR/KT/VAPID config (`validateRequiredFeatureConfig`), and explicit `0`/`off` is a test-only kill switch that the production guard rejects.

## What is intentionally NOT here

The number of tests, artifact sizes, and per-feature "landed / not yet" status are
not hardcoded here — those numbers change with every commit and would drift from
the source. For test counts, run the suite; for feature status, read the matching
document and `docs/38` for the old version path.
