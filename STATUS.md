# STATUS — machine-checked facts

> This file is **not** a narrative document. It contains only facts that can be proven
> from the code, and `node scripts/check-status.mjs` (CI job `lint`) fails if any
> which doesn't match. Other documents refer here instead of copying the status.
>
> If you add relay capabilities, install new privacy routes, or
> add privacy switch, change this file **and** the code in the same commit.

## Versi

- app: 3.0.0

## Kapabilitas relay (SERVER_CAPABILITIES)

- hello-v1
- spqr-ratchet
- pq-v2

## Privacy routes (installed in server/src/app.ts)

- /api/keys/kt
- /api/keys
- /api/call-tokens
- /api/pir
- /api/ohttp

## PIR

- suite: `xor-pir-v1`
- rute: `GET /:server/manifest`, `POST /:server/query`

##Privacy switch

| Flags | Default | Effects when dead |
|---|---|---|
| `PIR_ENABLED` | dead | `/api/pir` not installed (404); PIR client failed visible |
| `OHTTP_ENABLED` | dead | OHTTP relay/gateway not installed; OHTTP client fails, without the usual HTTP fallback |
| `KT_QUERY_URL` | empty | `/api/keys/kt/*` 503; all verdicts KT `unavailable` (TOFU), banner appears |
| `KT_V2_SERVER_URL` | empty | no KT v2 log writing; unaudited key rotation |
| `VITE_OHTTP_ENABLED` | dead | User searches are sent directly to the API (IP visible API/edge) |
| `VITE_PIR_ENABLED` | dead | search uses direct OPRF+database lines, not PIR |
| `VITE_PIR_OPRF_ENABLED` | dead | raw identifier used as query (not OPRF index) |

## Which is intentionally NOT here

The number of tests, artifact size, and "landed/not yet" status per feature do not
hardcoded here — that number changes with each commit and becomes the source instead
drift. For test numbers, run the suite; for feature status, see the docs
respectively and `docs/38` for the old version path.
