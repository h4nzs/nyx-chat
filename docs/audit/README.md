# External crypto audit — engagement and findings tracker

Scope and reviewer questions are in `docs/36-external-crypto-review-packet.md`.
This file is the source of truth for engagement status, findings, and closure
evidence. Do not mark an item closed without a link to the fix and the test or
proof that re-runs it.

## Engagement

| Field | Value |
|---|---|
| Status | Not sent; no reviewer engaged |
| Packet revision | 2026-12-20 (refreshed after Phases 1–6) |
| Provider / reviewer | Pending |
| Engagement date | Pending |
| Receipt date | Pending |
| Final report | Pending |
| Scope | `docs/36` §36.2 (NYX-specific Tier A surfaces: OHTTP, PIR/OPRF, Privacy Pass/conversation tokens, at-rest, media, backup, KT v2 fork, SPQR) |

## Findings

| ID | Severity | Area | Summary | Status | Fix / evidence |
|---|---|---|---|---|---|
| — | — | — | No findings received (review not started) | — | — |

## Triage states

- `open` — reported, not yet triaged.
- `accepted` — confirmed; fix or mitigation is planned.
- `fixed` — patch merged with a re-executable test or proof.
- `won't-fix` — accepted risk; rationale and owner decision recorded in `docs/45`.
- `duplicate` — linked to the original ID.

## Pre-review engineering checks (not external findings)

- Supply-chain baseline: `.github/workflows/supply-chain.yml` runs
  `cargo audit -D warnings` weekly for six Cargo.lock files; local
  `cargo-audit 0.23.0` run on 2026-12-20 passed with the advisory IDs documented
  in the workflow. Details and residual upstream vendored-lock advisories are in
  `docs/41` §41.9.
- Local performance evidence (PIR and OHTTP added latency) is in `docs/41` §41.9
  and `docs/42`. It is not production-capacity evidence.
- ASN/NAT shadow field data is blocked pre-launch; the collection procedure is in
  `docs/10` §10.16.
