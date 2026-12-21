# 42 — PIR two servers + sharding (replacement for ChalametPIR)

**Status:** WP1–WP9 complete in code (`chalametpir-v1` removed; `STATUS.md` notes suite
`xor-pir-v1` + route `/api/pir/:server/{manifest,query}`). WP8 proves E2E two real servers
(hit, miss, no fallback) and vector cross-implementation; tamper/desync injection remains at
unit level because the sidecar verifies `dbRoot` during rebuild. Written November 9, 2026;
refreshed with 2026-12-20 benchmark measurements.
**Replaces:** PIR line `chalametpir-v1` (`server/pir-sidecar`, `packages/pir-wasm`). **Cross
reference:** `docs/37` §P7, `docs/41` §6.7 and §41.9, `docs/10` §10.19, `docs/03` (threat model).

This document answers one question: how can a PIR search be **proven not lying** without
waiting for vPIR research, and without maintaining a single host. The answer: replace
single-server PIR with **XOR-based two-server PIR** (information-theoretic, without proof)
and **sharding** from the start.

Underlying decision (9 Nov 2026):

1. All PIR servers are operated by NYX in the initial phase — but the code contracts do not
   assume one operator (manifest key and URL per operator).
2. **No users, no migration.** Wire and record formats may change completely; old paths are
   deleted, not maintained side by side.
3. **Sharding from day one**, not retrofit.

## 42.1 Resolved issues

State before replacement (`chalametpir-v1`):

| Problem | Cause | Consequence |
|---|---|---|
| P1 — answer cannot be verified | ChalametPIR has no proof; `process_response` only decrypts | "user does not exist" and "server lies" are indistinguishable (`PIR_RECORD_MISS` for both) |
| P2 — epoch churn | full rebuild every ≤3 minutes increases epoch | client redownloads params (code comments: ±11 MB) every epoch |
| P3 — params leak | `pirParams.ts` used the direct cookie `fetch`, not OHTTP | epoch + `entryCount` recorded with client IP/cookie |
| P4 — symptoms are masked | corrupted/trimmed record = `PIR_RECORD_MISS` | failure looks like a legitimate search result |

The design below covers all four with **less cryptography**, not more: no hint, no new LWE
scheme, no proof.

## 42.2 Threat model and claims that may be made

**Assumption.** Two servers (`A`, `B`) store identical snapshots and **do not collude**.
One of them is honest.

**Guaranteed:**

- **Index privacy from one server** (information-theoretic, not a computational assumption):
  the server sees a random bit vector; the information does not contain the searched index.
- **Fake answer detection** with one honest server: failed record checksum/version is rejected
  as `PIR_TAMPERED`, never displayed as "not found". A mismatched `ix` is not tamper — it is a
  slot owned by another key, and the client moves on to the next candidate.
- **Inter-server desync / split-view detection:** both servers' manifests must be identical in
  data fields and signed (`operator`/`keyId` per server).

**Not guaranteed (state as is):**

- If **both** servers collude (or both belong to NYX and NYX lies), false answers are not
  detected. In the initial phase all servers belong to NYX, so this claim only becomes a real
  guarantee when one server is run by another party.
- The selected shard leaks `log2(shardCount)` bits about the index (anonymity set = shard
  size, §42.3). This is a knob, not a hidden leak.
- The correctness of "not found" depends on both servers returning a zero share; one lying
  server is always detected, two colluding servers are not.

## 42.3 Scheme: XOR-PIR with two servers

Database shard = `S` slots, each record slot has a fixed size of `R` bytes. Empty slots are
`R` zero bytes.

**Query.** The client wants slot `i`:

```
q1 ← {0,1}^S   (uniformly random)
q2  = q1 ⊕ e_i        (e_i = basis vector)
```

**Answer.** Server `l` returns `a_l = ⊕ { record[j] : q_l[j] = 1 }`.

Wire share: `ceil(S/8)` bytes, **bit `j` = `j`-th LSB in the byte**
(`share[j/8] >> (j%8) & 1`). Bits beyond `S` are ignored, so clients may fill the last byte
with random bits.

**Recover.** `a_1 ⊕ a_2 = record[i]`.

Cost per query (per shard, per server): query `S/8` bytes, response `R` bytes, computation
≈ `S/2 · R` bytes XOR (memory-bound). For `S = 4096`, `R = 2048`: 512 B queries, 2 KB response,
±4 MB XOR — under 1 ms with SIMD.

**Sharding.** `shard = H(oprfIndex) mod shardCount`. Clients ask the shard itself directly; the
server learns the shard, not the slot. With `S = 4096`, anonymity set = 4096 users.
`shardCount = ceil(N / S)`, minimum 1, and `shardCount` is published in the manifest.

Sharding was chosen early because it is cheap now and expensive to retrofit later: rebuild per
shard (not the whole DB), limited memory per host, and capacity growth does not change the
client protocol.

**Keyword layer.** XOR-PIR works on the slot, while the client holds `oprfIndex` (32 bytes).
Index mapping to slots uses **3-choice cuckoo**: `pirRecordCandidates()` derives three slots
from `H(oprfIndex)`; the builder places the record in one of them (failed placement = add
`slotCount` and rebuild, not a hidden stash). The client asks for **all three slots** and
selects records whose `ix` matches — so no filters need to be downloaded, and there are no
placement tables that could leak or go wrong. Cost: 3 queries per server, 512 B each.

## 42.4 Record v2

Fixed padding `R` bytes (default 2048, same as before). Layout:

| Offset | Contents |
|---|---|
| 0 | version (1 B) = `2` |
| 1..33 | `ix` = first 32 bytes of `SHA-256(oprfIndex)` |
| 33..35 | body length (u16 BE) |
| 35.. | JSON body (profile) |
| rest | zero padding |
| `R-16..R` | `ck` = first 16 bytes of `SHA-256(record[0..R-16])` |

The client rejects the record if `ix` ≠ the index it calculated, `ck` is wrong, the version is
unknown, or the body length is outside the limit. The four failures are `PIR_RECORD_INVALID` —
**not** `PIR_RECORD_MISS`.

`ix` is what makes forgery impossible for a single server: the server does not know which
index is being queried, so it cannot select the record whose `ix` is suitable. Any other user's
record returned fails immediately. Since the client asks for three candidate slots, `ix` also
becomes the selector: a slot owned by another key produces a record whose `ix` does not match
and is ignored.

## 42.5 Manifest and freshness

Per shard, signed with **ML-DSA-65** (`@noble/post-quantum` 0.7.1, already a dependency of
`server` and `web`; no new classical algorithm):

```json
{
  "suite": "xor-pir-v1",
  "shard": 3,
  "shardCount": 8,
  "slotCount": 4096,
  "recordBytes": 2048,
  "epoch": 41,
  "entryCount": 3187,
  "dbRoot": "<sha256 over ordered slots>",
  "operator": "nyx-a",
  "keyId": "<sha256 of the ML-DSA public key>"
}
```

Client rules:

1. Verify A and B signatures with pinned keys during build/configuration.
2. `A.manifest == B.manifest` for all data fields (`suite`, `shard`, `shardCount`, `slotCount`,
   `recordBytes`, `epoch`, `entryCount`, `dbRoot`). `operator` and `keyId` may differ because
   each server has its own key; both remain signed. Different data fields = `PIR_DESYNC`.
3. `epoch` must not go backwards from the client's last seen value (stored in `localStorage`,
   cheap) — this prevents snapshot rollback.

`dbRoot` binds the manifest to the shard contents, so the server cannot serve an old shard
with a new epoch (or vice versa) without detection.

## 42.6 Client flow

```
identifier → OPRF (unchanged, /api/users/search/oprf) → oprfIndex
  → shard = H(oprfIndex) mod shardCount
  → GET manifest A, B (OHTTP, separate) → verify + compare
  → slots = pirRecordCandidates(oprfIndex, slotCount)   (3 slots)
  → for each slot: random q1, q2 = q1 ⊕ e_slot
  → POST /query to A and B (two different OHTTP relays)
  → r = a1 ⊕ a2 → the record with the matching ix wins
```

Verdicts (all fail-closed, **never** fall back to `/api/users/search`):

| Condition | Verdict |
|---|---|
| All three candidates are zero | `PIR_RECORD_MISS` (user does not exist) |
| Checksum/version fails on any candidate | `PIR_TAMPERED` (metrics + alerts) |
| Valid candidate but `ix` belongs to another key | not a verdict — continue to next candidate |
| Manifest differs | `PIR_DESYNC` |
| One server failure/timeout | `PIR_UNAVAILABLE` (no downgrade to one server) |
| Epoch moves backwards | `PIR_ROLLBACK` |

There is no WASM worker: the client only needs `crypto.getRandomValues` and XOR of two 2 KB
buffers. `packages/pir-wasm` and `web/src/workers/pir.worker.ts` are removed.

## 42.7 Configuration

Server (API):

- `PIR_ENABLED=1` — without it `/api/pir/*` returns 404.
- `PIR_SERVERS` — JSON array `[{ "id":"a", "url":"http://127.0.0.1:9470", "relay":"/api/ohttp/relay-a" }, ...]`.
  Length must be ≥ 2 when active; fewer than 2 = boot failure (not degraded mode).
- `PIR_MANIFEST_KEYS` — `{ "a": "<base64url ml-dsa-65 pubkey>", ... }`, used by the proxy to
  verify the manifest before forwarding (layered defense; the client still verifies it itself).
- `PIR_SIGNING_KEYS` — `{ "a": "<path>", "b": "<path>" }`, ML-DSA-65 private key files (0600),
  used by the builder.
- `PIR_SHARD_DIR` — local artifact directory (`<dir>/<id>/shard-<n>.{bin,json}`).
- `PIR_ADMIN_TOKEN` — `x-nyx-pir-internal` header for `/admin/rebuild`.
- `PIR_RECORD_BYTES` — record size (default **2048**); the client refuses answers with a
  different length.
- `PIR_DIRTY_REFRESH_CRON` — rebuild schedule when new writes exist; default `*/3 * * * *`.
  The E2E stack uses `*/5 * * * * *` so new users enter a snapshot immediately; 04:15 remains
  the daily full rebuild.

Sidecar (one process per role, env `pir-a.env` / `pir-b.env`):

- `PIR_BIND=127.0.0.1:9470` (role a) / `:9471` (role b), `PIR_SHARD_DIR` (that server's shard
  directory), `PIR_ADMIN_TOKEN` (**same** as server).
- `PIR_ROLE` is filled with the unit instance (`Environment=PIR_ROLE=%i`), not from the
  environment — instance `@a` cannot answer as `b`.
- No metric exporter in the sidecar: proxy + rebuild job metrics live in `nyx-api`
  (`docs/10` §10.19).

Client: `VITE_PIR_ENABLED=1`, `VITE_PIR_OPRF_ENABLED=1`, `VITE_OHTTP_ENABLED=1`,
`VITE_PIR_MANIFEST_KEYS`, `VITE_PIR_RELAYS` (two relays; one relay fails the production
build-mode assertion). `VITE_PIR_ENABLED=0` keeps the old path: search returns to blind-index
and **not** to a single PIR server.

## 42.8 Operations

- Units: `nyx-pir@a.service` + `nyx-pir@b.service` from template
  `ops/systemd/user/nyx-pir@.service` (self-host, `systemctl --user`), loopback ports
  9470/9471. `install-user.sh` installs both; `verify-boot.sh` checks the unit, port, and
  `/health`.
- Snapshot: one signed artifact per shard (`shard-<n>.bin` + `shard-<n>.json`) built by
  `pir:snapshot`, copied to both hosts with `rsync`/object storage, then `/admin/rebuild` per
  shard. A and B must not build their own snapshots — that would be source desync. `dbRoot`
  of A and B is compared before a single byte is sent; different = build aborted.
- Rebuild: dirty marker (Redis), `PIR_DIRTY_REFRESH_CRON` (default `*/3 * * * *`) rebuilds
  only dirty shards; cron `04:15` is the full safety net. Hot-swap needs no restart.
- Metrics (exporter `nyx-api`, `server/src/utils/metrics.ts`, `docs/10` §10.19):
  `nyx_pir_query_total{result}`, `nyx_pir_query_seconds`, `nyx_pir_rebuild_total{result}`,
  `nyx_pir_rebuild_seconds`, `nyx_pir_last_rebuild_timestamp_seconds`, `nyx_pir_entries`,
  `nyx_pir_shards`, `nyx_pir_manifest_mismatch_total`.
- Alerts (group `nyx-pir`, with a drill case in `ops/prometheus/tests.yml`):
  `NyxPirTampered`, `NyxPirDesync`, `NyxPirSidecarDown`, `NyxPirRebuildStale`.
- Tamper/desync client drill: `web/e2e/pir.spec.ts` (WP8) runs two real sidecars and proves
  hit via XOR + OHTTP, miss for an unknown index, and **no** fallback to `/api/users/search`.
- Broken-record injection is **not** done via rebuild: the sidecar rejects a shard whose
  `dbRoot` does not match. So `PIR_TAMPERED` and `PIR_DESYNC` are proven at client level
  (`web/src/lib/__tests__/pirClient.test.ts`) and by cross-implementation vectors
  (`server/tests/pirVectors.test.ts` + Rust test `cross_impl_vectors_match_fixture`), not by
  intentionally damaging a sidecar. This is a written limit, not a live drill.

## 42.9 Deleted

Removed in WP6–WP9 (no transition period, no users):

- `packages/pir-wasm/` along with the `packages/wasm-artifacts.json` entry.
- `web/src/workers/pir.worker.ts` and the `setup/query/process` line in `pirClient.ts`.
- `chalametpir-*` from `server/pir-sidecar/Cargo.toml`.
- Concepts `seed`, `hint`, `arity`, `record_bytes` from `/params`; endpoint `/api/pir/params`
  replaced by `/api/pir/manifest`.
- `PIR_ARITY`, `PIR_MASTER_SECRET` (no more server secrets in the PIR path).

## 42.10 Work packages

| WP | Contents | File | Size |
|---|---|---|---|
| WP1 ✅ | Contract wire v2, manifest, record v2, verdict | `packages/shared/src/pir.ts` (new) | S |
| WP2 ✅ | Snapshot per shard: 3-candidate cuckoo placement, `dbRoot`, signed manifest | `server/src/pir/{snapshot,manifest,shards}.ts` | m |
| WP3 ✅ | Core XOR-PIR: build slot array, `answer(share)`, hot-swap per shard | `server/pir-sidecar/src/{pir,shard}.rs` (new) | M |
| WP4 ✅ | Sidecar dual mode: role A/B, `/manifest`, `/query` | `server/pir-sidecar/src/{main,http}.rs` | M |
| WP5 ✅ | Proxy API: `PIR_SERVERS`, manifest verification, two relays | `server/src/routes/pir.ts`, `server/src/pir/{config,rebuild}.ts` | M |
| WP6 ✅ | Client: shard + 3 candidates, two OHTTP queries, record verification, verdict | `web/src/lib/{pirClient,pirManifest}.ts` | L |
| WP7 ✅ | Ops: template unit `nyx-pir@`, metrics + 4 alerts in `nyx-api`, `docs/10` §10.19 rewritten | `ops/`, `deploy/selfhost/scripts`, `server/src/{utils/metrics,pir/rebuild,routes/pir}.ts`, `docs/10` | M |
| WP8 ✅ | Test: cross-impl vector, tamper injection (unit level), two-server E2E | `server/tests/fixtures/pirVectors.json`, `server/tests/pirVectors.test.ts`, `server/pir-sidecar/src/pir.rs`, `web/playwright.pir.config.ts`, `web/e2e/pir.spec.ts`, `server/scripts/pir-e2e-keys.ts` | M |
| WP9 ✅ | Delete old path (§42.9) + `STATUS.md` | `STATUS.md`, `scripts/check-status.mjs`, docs | S |

The order that keeps `main` green: WP1 → WP2 → WP3 → WP4 → WP5 → WP6 → WP7 → WP8 → WP9.
After WP9, the feature remains **off by default in repo/self-host** (`PIR_ENABLED=1` and
`PIR_OPRF_ENABLED=1` are mandatory), while the production profile in `deploy.yml` enables it
(`docs/10` §10.19).

### Gate (target vs measured results)

The measured numbers below come from `scripts/bench/pir-query.mjs` (loopback, sidecar release,
1,000 queries + 50 warm-ups). Rerun with `node scripts/bench/pir-query.mjs`; knobs:
`NYX_PIR_BENCH_SLOTS`, `NYX_PIR_BENCH_RECORD_BYTES`, `NYX_PIR_BENCH_QUERIES`,
`NYX_PIR_BENCH_WARMUP`. The script fails only at wide regression limits (p95 < 50 ms,
≤ 16 KB/query, RSS ≤ 2×), not on the research target — the target number must not turn into
a flaky test on a shared machine.

- Query p95 (localhost) ≤ 10 ms for `S = 4096`, `R = 2048` — **2026-12-20 local run:
  p50 4.168 ms / p95 11.252 ms / p99 16.744 ms, mean 5.268 ms**. The research target is
  **not met** on this shared 4-core host (sim stack + desktop load average ≈ 9); regression
  limits passed. Previous run 2026-11-11: p50 2.5 ms / p95 3.8 ms / p99 5.1 ms.
- Traffic per search ≤ 16 KB (excluding OHTTP framing): 3 slots × 2 servers ×
  (512 B queries + 2 KB response) — **2,560 B measured per sidecar query** (512 B share +
  2,048 B response on 2026-12-20); one full lookup = 6 × 2,560 B = 15,360 B (15 KB).
- Tamper injection 100% detected — proven by client + cross-impl vector unit tests (not a
  200/200 live sidecar count; see §42.8).
- Desync manifest detected before query is sent — client unit test.
- One server shut down → `PIR_UNAVAILABLE`, 0 fallback — E2E two servers.
- Sidecar memory ≤ 1.5× shard snapshot size — **measured 1.60× on an 8 MiB shard**
  (2026-12-20: sidecar RSS 12.8 MiB vs shard 8.0 MiB; ~5 MiB process baseline dominates),
  1.61× on an 8 MiB shard on 2026-11-11, and 1.16× on a 32 MiB shard. The 1.5× target only
  becomes meaningful when the baseline is amortized (production shard larger than the default
  bench).

**Existing proof in CI:** tamper/desync (client unit tests + cross-impl vectors),
`PIR_UNAVAILABLE` without fallback (E2E two servers), and drill `pir-e2e`. Performance is
measured manually via the script above — not yet run automatically in CI. Production-scale
numbers on the 5-host topology remain pending a separate load generator (`docs/41` §41.9).

### Definition of done

1. `docs/10` §10.19 describes the new architecture, not the old one.
2. `STATUS.md` calls suite `xor-pir-v1` and route `/api/pir/{manifest,query}`.
3. Drill live two servers running on CI (job `drills` → `pir-e2e`); `PIR_TAMPERED` and
   `PIR_DESYNC` proven by client + vector unit tests, because the sidecar refuses a shard
   whose `dbRoot` does not match (§42.8).
4. `PIR_SERVERS` with <2 entries = boot failure, with a test.
5. No more references to `chalametpir` as an **active path** in `Cargo.toml` or `package.json`.
   Docs may mention it only as replacement history (`docs/45`, `docs/36`, this doc) — not as
   working feature documentation.

## 42.11 Risks

| Risk | Mitigation |
|---|---|
| Cuckoo placement fails or is wrong (wrong slot → user "lost") | Builder rejects a build if any key has no slot; full harvest audit: for every key in the snapshot, the client must find a record whose `ix` matches |
| Both servers on one host/provider during first deploy | Code contracts are per-operator; privacy claims in this document keep collusion as a boundary |
| Server CPU grows with N (XOR O(N) per query) | Sharding limits N per instance; metrics `nyx_pir_query_seconds` + alerts |
| Slot occupancy leak via `entryCount`/`dbRoot` | Both are public in the manifest from the start; they add no per-query information |
| Records 2 KB × N per shard in RAM | `PIR_MAX_SLOTS` + memory gate above |

## 42.12 Relationship with vPIR

vPIR (VeriSimplePIR, `eprint 2024/341`; small-state vPIR, `eprint 2025/1714`) was not adopted.
The reason is not only the cost of porting to 32-bit WASM: both require proof preprocessing
that must be repeated whenever the epoch changes, colliding head-on with a 3-minute rebuild.
If NYX later needs a guarantee against a lying **lone operator**, the path is a new suite
(`vpir-*`) in contract WP1, not a change to XOR-PIR.
