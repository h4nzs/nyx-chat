# 37 — Privacy closure plan (tokens, anonymous sync, mailbox, rotation)

Status: **execution plan**, written 2026-10-24 after code audit + inspection
`~/nyx-selfhost`. All items here are jobs that **do not yet exist** or
**half** in the code, unless stated as an exception.

## 37.1 Ruang lingkup

Included:

1. Epoch group token + TTL + hash-at-rest (replaces 128-bit tokens without
   epoch/expiry).
2. Anonymous sync `POST /api/groups/sync` (token in body, no JWT, no
   `userId` written), wrapped in OHTTP.
3. Revocation: epoch bump by admin capability, holder-initiated revoke, without
   serial in log.
4. Graph-hiding key distribution transport (`group:request_key` /
   `group:fulfilled_key` now leaks requester→fulfiller and
   persists `targetDeviceKey`).
5. Coarse PCS for groups without MLS (scheduled epoch rotation + redistribution).
6. Verify credential presentation (binary body, binding to
   `groupId+epoch+keyVersion+suite+expiry`, allowlist, fail-closed) — **without
   issuer**, because there are no audited blind-signature PQ primitives.
7. At-rest: one envelope `ENC2:` with AAD + key ring; without job re-seal (pre-launch rotation).
8. Custody key: provider abstraction + sealed key (no HSM claim).
9. KT v2: cutover **read** + pin reset path + separate process auditor.
10. OHTTP: separate process relay, allowlist POST for sync, carriage token
    for sync path.
11. PIR: selfhost wiring, daily snapshot, real host numbers (no audit).
12. Advanced traffic cover: batched/jittered release (opt-in per group).
13. Ops: config nginx + selfhost unit enter repo (`ops/nginx`, `ops/selfhost`).
14. Alignment of current documents against code.

Explicit exceptions (not worked out here):

- **PQ-MLS / full MLS** and MLS equivalent per-message PCS.
- **External auditor / two auditors side by side / external crypto review**
(`docs/36` remains a request, not a result).
- PIR production figures + external audit; physical device battery benchmark.
- Real KMS/HSM (no `/dev/tpm*`, no Vault on this machine).

## 37.2 Real conditions today (proof code)

> Updated 2026-10-24 after P1–P3. The row marked ✅ is closed; the rest
> is still open and that's the work that remains.

| Klaim | Kenyataan |
|---|---|
| Token has epoch/expiry | ✅ `Conversation.groupEpoch`/`groupTokenExpiresAt`, `UserHiddenConversation.tokenHash`+`tokenEpoch`+`expiresAt`; always write hash, TTL + 24 hour grace (`utils/groupTokens.ts`) |
| Anonymous Sync | ✅ `POST /api/groups/sync` (token in body, no cookies/JWT, installed before CSRF); `GET /api/conversations/sync` only for known ids |
| Missing key graph | ✅ client: key envelope written to group mailbox (`web/src/lib/groupMailbox.ts`, HMAC tag per recipient) with fallback `group:fulfilled_key` only when metadata/token is not yet available; ⚠️ server still serving that legacy path (turn off after all new clients) |
| Revocation | ✅ `POST /:id/epoch` (admin capability) + `DELETE /:id/membership`; kick rotates epoch, leave deletes row |
| Credentials | ✅ deleted 2026-11-23 (route + verifier never had an issuer, so just fail-closed without owner); ❌ BRaccoon spike closed without implementation (§37.9) — 11.5 KB level 1 signature has crossed the 8 KiB limit |
| Rough PCS | ✅ scheduled rotation (24 hours / 500 messages, admin online) + manual rotation that increments the epoch (`lib/groupEpochRotation.ts`); ❌ not PCS per-message — compromise one member keeps reading the current era until the next rotation |
| at-rest | ✅ one format `ENC2:<keyId>:…` + AAD + key ring (`NYX_AT_REST_KEYRING`/`_FILE`) + custody env/file (`docs/10` §10.17, `docs/10` §10.17). No job re-seal: lookup uses active key. ❌ blind index (`HMAC(pepper, value)`) still cannot be rotated from server — one-way HMAC, plaintext not saved |
| KT read | ✅ v2 live on selfhost (`nyx-kt-query-v2` :8089 + `nyx-kt-auditor-v2` :8088), `KT_QUERY_URL` points v2 |
| OHTTP | ✅ allowlist POST `sync` (+ 64 KB body limit on gateway) and token scope following method+path pairs; ❌ relay is still one process with API |
| nginx | ❌ only in `~/nyx-selfhost/nginx/`, not in the repo (CF `set_real_ip_from` is correct there) |

## 37.3 Target architecture

### 37.3.1 Two token types, one epoch axis

- **Group token** (per group per epoch): 256-bit opaque, server save
  `SHA-256(token)` + `conversationId` + `epoch` + `expiresAt` **only**. Worn
  to anonymously sync and post to group mailboxes. Rotation = up epoch + token
  new; old tokens are not removed from the DB but are rejected due to epoch/expiry
  (old lines are cleaned by job).
- **Member token** (per member): 256-bit opaque, hash-at-rest, bound epoch,
  expire yourself. Used for mailbox pull (sync) and delivery routing.
  Kick = epoch up + target row cleared; leave = row deleted without epoch.
  When an epoch rises, all remaining member rows are also moved to the new epoch
  in the same transaction — without it each rotation creates an entire member
  `stale` and `/token/refresh` answered 410.
- **TTL**: 24 hour token group; admin scheduled rotation (24 hours / 500 messages)
  must run before the TTL expires. When a group token expires, the admin remains
  can be `POST /:id/epoch` (capability admin, not group token) and member
  withdraw new envelopes with member tokens; member token 7 days with refresh
  when the app is online. Explicit grace: sync accepts tokens that expire ≤ 24
  hours **only** for pull + refresh, not for posting. TTL group token
  enforced also in member/metadata mutations (`utils/groupAccess.ts`), no
  mailbox only: hash matches but passes `groupTokenExpiresAt` = 403.

### 37.3.2 Group mailbox (hiding graph)

> **Phase 8 replacement (planned; frozen 2026-12-21).** At 8C/8G cutover,
> `GroupMailboxItem` and `/api/groups/:id/mailbox` + `/pull` are deleted. One
> `MailboxItem` (`recipientTag`, `kind`, `payload`, `createdAtBucket`,
> `expiresAt`, `seq`; no `conversationId`/`senderId`/`userId`) carries both key
> envelopes and chat envelopes under `POST /api/mailbox/post|pull` in the OHTTP
> allowlist. The recipient handle is derived from the member delivery token +
> epoch + domain separation and rotates; `NYX-SS1` fields, limits, error codes
> and cutover removals are frozen in `docs/45` Phase 8 (8A). The text and code
> below describe the pre-cutover state.

Current (pre-cutover) table:

```prisma
model GroupMailboxItem {
  id             String   @id @default(uuid())
  conversationId String
  epoch          Int
  kind           String   // KEY_REQUEST | KEY_ENVELOPE | META | COVER
  tag            String?  // HMAC-SHA256(grantToken, "nyx-mailbox-v2:<epoch>")
  payload        String   // ciphertext (base64url), opaque for the server
  createdAt      DateTime @default(now())
  expiresAt      DateTime
  @@index([conversationId, createdAt])
  @@index([conversationId, tag])
}
```

- **Post** (`kind=KEY_REQUEST`): whoever holds the group token writes the blob
  sealed to public key fulfiller; there is no sender field.
- **Fulfill** (`kind=KEY_ENVELOPE`): blob sealed to public key requester,
  `tag = HMAC(memberTokenRequester, ...)` so that only the target tries to open.
- **Pull**: `POST /api/groups/:id/mailbox/pull` with current era token group
  **or** current era token member (fallback after rotation: old token group
  is dead, but member tokens in the same row are still valid; that line
  the kick/leave has been removed so it still can't be pulled). Posting is still mandatory
  group tokens. Cursor is `createdAt|id` (batch post shares `createdAt`, so
  id becomes tie-breaker; old ISO cursors are still accepted). The server sees "group G
  received item”, not the requester→fulfiller edge. The client calls post/pull
  via `api(..., { anonymous: true })`: no session cookies, installation ID,
  or CSRF — so the access log cannot associate the poll mailbox to the account.
- Chat messages still go through normal channels (not mailbox) in the current
  code: what is removed is **key distribution graph**, as per claim `docs/26`
  §26.4. Phase 8 folds chat messages and key envelopes into the same opaque
  `MailboxItem`, so the old channel is not kept as a second writer.

**Explicit limit (D3).** `G = HMAC-SHA256(memberToken, "nyx-mailbox-grant-v1")`
and `tag = base64url(HMAC-SHA256(G, "nyx-mailbox-v2:<UTC-day epoch>"))`
(`server/src/utils/mailboxCredential.ts`). Handles rotate daily and clients pull
the current plus two previous handles in batches of up to 32 tags; direct 1:1
member tokens come from the shared initial session seed in sealed per-device
`SessionKey` rows, not `conversationId+userId`. For one item being pulled the
server sees the presented tag and can validate `credential + grantToken`, but
membership rows store only opaque `mailboxGrantHash` (no tag), and
`MailboxGrant` stores only hash/expiry (no tag/epoch/account/conversation).
Anonymous `POST /api/mailbox/grant` renews with only `grantToken`, and pull
validation checks the live grant row so ban/logout-all/kick/leave/purge revoke
immediately. Sealed `COVER` items post through the mailbox. Since 8F every
sealed post requires a handle+epoch Privacy Pass proof with a per-handle daily
quota, the relay keeps a per-IP limit, blocking rotates the blocker's receive
handle in direct and group chats (group handoff travels through sealed mailbox
control items to other members, chunked 32 per post and rolled back with a
correction notice if a later chunk fails; the blocked peer is skipped), and
reporting reveals a sender only through a verified signed
assertion (`POST /api/reports/reveal`). Group metadata updates (edit, avatar,
role, owner transfer, rotation) also post a sealed mailbox `META` trigger to
every current member except the sender; online members get the realtime event,
offline members refresh the latest signed metadata from the server on their
next pull (retried while running; app reload also syncs). Explicit limits:
removed/kicked members and revoked grants get no notice, the mailbox TTL is
7 days, and each self handle is capped at 30 post requests/min and 300 posts per
UTC day, so a 500-member rotation splits into 16 control posts and remains
best-effort alongside key-envelope posts. The exact residual stays: **full
no-graph/no-trace is not yet achieved**; the server can group items read by
one credential in an epoch, post/pull use `anonymous: true`, and recipient
handles, relay IP, coarse timing, push timing, the offline-invite bootstrap
claim tag/public key, authenticated Privacy Pass issuance linkability and
account-bound calls/presence/typing remain visible.

### 37.3.3 Anonymous sync

`POST /api/groups/sync` (no cookies, no CSRF, no `requireAuth`):

```
{ tokens: [base64url(32B), ...], ids?: string[], proofs?: string[] }
→ { conversations: [...], memberships: [...], unknown: number }
```

- Resolution of `sha256(token)` → row token (unique) → conversation + epoch.
`memberships[].index` points to array index `tokens` **original** (duplicate
token still generate entries per index) so that the client refreshes the correct
token; Duplicate tokens were searched once and counted once in `unknown`.
- Conversation metadata is only returned when there is a status membership row
  `ok`/`refresh`; token `stale` (old epoch / past grace) only accepts status
  membership, not group metadata.
- Proof of Privacy Pass validated against `conversationId` of all existing memberships
  sent (including `stale`): proof is anti-abuse, not read permission, so
  evidence from groups whose rows are stale can still validate a sync
  as long as the other group's token is still valid (`PP_SYNC_REQUIRED=1`).
- **This gate is maintained** (maintainer decision 2026-10-27); safe way
  turning it on, verifying, rotating keys, and rollback are in `docs/10`
  §10.22. Client closes cold-start: when sync answered `403 PP_PROOF_REQUIRED`
  it publishes one proof synchronously (`ensurePrivacyPassProof`) then
  repeat **once**. Since `docs/45` §45.2.2 there is no issuer key: token
  created the client and the server only stores the HMAC of its commitments.
- **No** writing `userId`/`routingIdentity` on this path; log only
loads `conversationId`, `epoch`, `result` (event-only metrics).
- Rate limit per token-hash (Redis bucket) + limit of **200 items per request**
(`MAX_SYNC_TOKENS` in `server/src/utils/groupSync.ts`, forced also by
  zod scheme). The response above was truncated and reported as
  `truncated: true` — no pagination; tokens beyond the first 200 are synchronized
  on the next call. The 256 KB byte limit is **not** separately enforced:
  The content per item is encrypted metadata, and a limit of 200 items is maintained
  lookup cost + response size. Replay: monotonic cursor (`createdAt|id`),
  Item TTL 7 days.
- OHTTP: allowlist `POST /api/groups/sync`; OHTTP token expands to POST
  **only this path**, body ≤ 64 KB.

### 37.3.4 Revocation

- `POST /api/groups/:id/epoch` (admin capability, `X-Admin-Token`):
`epoch += 1`, new token group, distribution of new tokens to members via
  mailbox (`kind=META`, tags per member), old epoch items removed.
- `DELETE /api/groups/:id/membership` (holder-initiated, member token):
delete the caller's member token line; epoch **does** rise.
- Kick (admin) = delete target token (member token dies immediately) + epoch bump +
  token group rotation. Log only `{conversationId, epoch, reason}`; nothing
  serial/token in log. Metric: `nyx_group_epoch_bumps_total{reason}`,
  `nyx_group_sync_total{result}`.

### 37.3.5 Credential presentation — **REMOVED 11-23-2026**

Route `POST /api/groups/:id/credential/present`, binary parser/verifier, metrics
`nyx_credential_present_total`, and `CREDENTIAL_SUITE_ALLOWLIST` are removed. Build
it never had an issuer/verifier, so the route just failed-closed without
owner (`docs/16` §16.5.1 D4, `docs/45` §45.3.2 #4). The old wire format remains
stored in the history of this document; do not restart without the PQ suite
which passed the review **and** real verifier.

### 37.3.6 PCS rugged without MLS

- `Conversation.epochRotatedAt`; autorotation if `now - epochRotatedAt > GROUP_EPOCH_MAX_AGE` (default 24 hours) **or** ≥ `GROUP_EPOCH_MAX_MESSAGES`
  (default 500) when admin is online.
- Rotation = new group key sender-chain per member + distribution via mailbox.
- Honest limits: this is not a per-message PCS; one member's compromise is still reading the era
  running until the next rotation. Written in `docs/26` §26.4.

## 37.4 Execution phases (sequential, each phase can be deployed independently)

### P0 — Scheme foundation + hash token (no client behavior changes)

- `prisma/schema.prisma`: `Conversation.groupEpoch`,
  `groupTokenExpiresAt`, `epochRotatedAt`; `UserHiddenConversation.tokenHash`,
  `tokenEpoch`, `expiresAt`; `GroupMailboxItem`.
- **Hard cut 2026-10-24, no backfill/dual-read.** Column `deliveryToken`
  deleted, not migrated: `prisma db push` on the old table will fail
  (new required column). Since 2026-10-26 (audit F-04) `deploy.yml` **no**
  swallow failure: `prisma db push` failed to stop deploy before
  `pm2` restarts, then the columns/tables used by this build are verified directly
  to `information_schema` (`UserHiddenConversation.tokenHash`/`tokenEpoch`,
  `Conversation.adminSecretHash`, `GroupMailboxItem`). DB reset **no**
  done automatically — it's the operator's decision with verified backups.
  Existing clients can't
  discovery until it is updated with the server. The initial group token uses
  `newOpaqueToken()` (43-char base64url), not 64-hex.
- Test: `tests/groupTokens.test.ts` (hash lookup, epoch, expiry, rotation
  move all member rows) + `tests/deliveryTokens.test.ts` (contract
  schema/token/hard cut).

### P1 — Endpoint sync + epoch + revocation

- `server/src/routes/groups.ts` (new): `POST /sync`, `POST /token/refresh`,
  `POST /:id/epoch`, `DELETE /:id/membership`.
- `utils/groupTokens.ts`: issue/rotate/verify (timing-safe compare hash),
  rate limit per token hash, Redis bucket.
- `utils/groupAccess.ts`: kick/leave call rotate/delete token.
- Web: `lib/groupTokens.ts` (save tokens per group, rotation, refresh), replace
header `X-Delivery-Tokens` → body `POST /api/groups/sync` (dual to P2).
- Tests: gate order (token → expiry → epoch → rate limit), revocation behavior,
  no-userId assertion (source test: route does not call `req.user`).

### P2 — Mailbox + graph-hiding key transport

- `utils/groupMailbox.ts`: post/pull/GC (TTL), HMAC tag, size/limit.
- Server: `group:request_key`/`group:fulfilled_key` so **legacy no-op**
  (ACK error) after new client; send/receive via mailbox.
- Web: `lib/pairwiseKeyDelivery.ts` moved to mailbox (post request, poll
  sync, fulfill), `groupPseudonyms.ts` tag helper, `transportClient.ts` wiring.
- E2E: 3 member group, key rotation after kick stays up, and source test
  that the old path does not write the SYSTEM row with `targetDeviceKey`.

### P3 — OHTTP for sync + separate relay

- Allowlist POST `/api/groups/sync`; OHTTP token scope POST for that path.
- `server/src/ohttp/relay` separate process (`ops/selfhost/nyx-ohttp-relay.service`),
  `OHTTP_RELAY_TARGET` points to a relay process (not the same app).
- Web: `ohttpClient` supports POST sync; direct fallback (without OHTTP) remains,
  recorded in metric `nyx_ohttp_sync_total{mode}`.

### P4 — PCS kasar

- Scheduled rotation according to 37.3.6, wiring admin capability, mailbox distribution.
- Timing test (`GROUP_EPOCH_MAX_AGE` injected), idempotent test.

### P5 — Credential verifier skeleton — **CANCELLED 2026-11-23**

Removed parser/verifier, routes, metrics, and allowlist flags; see §37.3.5 and
`docs/45` §45.3.2 #4.

### P6 — At-rest v2 + custody — **COMPLETE (2026-10-25)**

- ✅ One format `ENC2:<keyId>:<nonce||ct>` with AAD
  `NYX_AT_REST_ENV_V2:<keyId>`; key ring `NYX_AT_REST_KEYRING` (JSON,
`{active,keys}`) or `NYX_AT_REST_KEYRING_FILE`, and the derivative `p1`
  `NYX_AT_REST_PEPPER` is always loaded. The bare base64url format (key id 0) does not
  read again (`docs/10` §10.17).
- ✅ `utils/keyCustody.ts`: provider `env` / `file` (systemd-creds
`--with-key=host`), state in `/api/admin/system-status` (`atRest`, no value).
- ✅ Lookup uses one deterministic value (`routingCandidates` returns
  one element) for routing, story, block, and push subscription. Nothing
  job re-seal; Key ring rotation is only safe before the line is sealed.
- ✅ Test: `atRestSecrets` (ENC2 format, AAD, two slot key ring, no key id
  known → null, broken key ring → throw, old format rejected) + `keyCustody`
  (env win over file, file lost, state without secret).
- ❌ **No** re-index blind index (HMAC identifier): one-way HMAC and
  plaintext is not stored by the server. It's a boundary, not a missed job —
  don't schedule a pepper rotation in the hope that the column will change.

### P7 — KT v2 read + separate auditor + PIR/OHTTP ops — **COMPLETE (2026-10-25)**

- ✅ KT v2 read is live on selfhost (`nyx-kt-query-v2` :8089, auditor v2
  :8088, `KT_QUERY_URL` pointing v2); `KT_READ_MODE` + reset pin line is on
  code and already tested on the client (`ktMonitoring`/`keyTransparency`).
- ✅ Auditor v2 separate process (`ops/systemd/nyx-kt-auditor-v2.service`).
- ✅ PIR: `bench:pir` was rerun on this machine and the numbers matched
  note 2026-10-24 (NOTICE §2) — N=1000 startup 20.6 s, hint 9.39 MB,
  query ~138 ms / 5.5 KB. These figures are **not** production figures and have not been audited.
- ✅ OHTTP separate process relay: `server/src/ohttp/{relay,relayApp}.ts`,
  script `pnpm --filter nyx-server run relay`, unit
`ops/systemd/nyx-ohttp-relay.service`, `OHTTP_RELAY_EXTERNAL=1` created API
  stop installing `/relay`. Enforced on boot: non-loopback targets rejected
  (not open proxy), `OHTTP_TOKEN_MODE=off` rejected (relay without session/DB),
  client headers are discarded (cookie/authorization/x-forwarded-for/UA). Test:
  `tests/ohttpRelay.test.ts` (6 cases) + real relay run & curl.
- ❌ That remains open: relay and API are still one host in the default configuration,
  so there is no network separation yet; PIR remains default off until there is an audit and
production host number (see `docs/45` §45.3 #3).

### P8 — Advanced traffic cover + repo ops — **COMPLETE (2026-10-25)**

- ✅ Group release jitter: `utils/releaseJitter.ts` + histogram
  `nyx_group_release_delay_ms`; opt-in `GROUP_RELEASE_JITTER_MS` (retired 2026-12-25,
  clip 2000 ms), group only, executed **after ACK** on both send paths
  (WT `realtimeHandlers` and REST `routes/messages.ts`). Padding 8 KB / envelope /
  header does not change. Test: `tests/releaseJitter.test.ts` (7 cases).
  **Not batching** — jitter spreads out a single message, does not hide volume.
- ✅ Repo login ops: `ops/nginx/nyx.conf` (+`README.md`; master `nginx.conf` remains local), `location= /api/ohttp/relay` for separate relays, systemd units (incl
  `nyx-ohttp-relay` + unit user `ops/systemd/user/`), `scripts/sync-selfhost.sh`
(profile `selfhost`/`docker`, default dry-run, `--apply`, `--check` exit 1 second
  drift; explicit selfhost path transformation in the script). `deploy.yml` install the relay unit if so
  `enabled`+ runs `--check` selfhost as a non-blocking alert.
- ✅ Document alignment: `docs/26` §26.8.4 (implementation status),
  `docs/28` R4 (ENC2 + blind-index rotation limit), `docs/34` header (cutover KT
v2 = operational, not code flag), `docs/45` §45.3 (BRaccoon no-go + number
  PIR again), `docs/10` §10.17–§10.18.
- ❌ Not worked on (limit aware): PIR incremental sharding/epoch,
  relay↔API network separation (still one host by default), and batching
  message that completely hides the volume.

## 37.5 Impact on saved formats

- `ENC1:` **unchanged**; `ENC2:` added as a new format. All
reader tries ENC1 → ENC2. **Update 2026-11-16:** version policy single
(`docs/38`, `docs/45` §45.3) deletes the format read path without key-id; since
phase D there is only one format `ENC2:<keyId>:<payload>` with AAD, so no more
"try ENC1 → ENC2" readers. No changes to 8 KB padding, envelope XChaCha, or
schema `tempId`.
- Group token/member token replaces `deliveryToken` **in new column**
  with hard cut: no dual-accept, `deliveryToken` removed, and client
  lost discovery for a long time until it was updated with the server.
- Removed header `X-Delivery-Tokens`; anonymous sync using body
  `POST /api/groups/sync`.

## 37.6 Self-host wiring (final target)

| Process | Ports | Change |
|---|---|---|
| nyx-fire | 4000 | new route groups, mailbox, credential verifier, ENC2 |
| nyx-ohttp-relay | 4100 (loopback) | **new**, separate from API |
| nyx-kt-query-v2 | 8089 read / 8087 write | **new**, after backfill |
| nyx-kt-auditor-v2 | — | **new**, separate process |
| nyx-pear-sidecar | 9470 (loopback) | **new**, `PIR_ENABLED=1`, user unit `ops/systemd/user/nyx-pir-sidecar.service` (docs/10 §10.19) |
| existing | 3000/33333/9464-9469/9090/3001 | unchanged |

Verification per phase: `systemctl --user status`, `curl` loopback for sync
(no cookies), `psql` to ensure there are no new `userId` in the sync path,
`/metrics` for the new metric, then E2E group (chrome + sidecar) for P2.

## 37.7 Risks & rollback

- **Hard cut token**: no dual-accept; rollback means deploy build
  old **and** restore the schema/DB (column `deliveryToken` was deleted).
  Deploy web + server together.
- **Mailbox**: if the old client still uses `group:request_key`, the server
  reject with an explicit ACK (not silent) → the old client must be updated
  before the server kills that path (deploy order: web first, server later).
- **ENC2/key ring**: no job re-seal; do not rotate the ring while there is a row
  sealed. Key ID missing from ring = visible read failure, not silent.
- **KT v2**: cutover only after backfill; rollback = `KT_READ_MODE=v1` +
  reset client pin.

## 37.8 Decisions awaiting response

See questions accompanying this document (5 decisions: PCS, anti-abuse sync,
custody, credential, rollout).

## 37.9 Spike BRaccoon (P5) — result and decision

Status: **completed 2026-10-25**, decision **not implemented**.
Spike means limited evaluation + decision, not production code; nothing
one new crypto line added for reasons in §37.9.3.

### 37.9.1 What is evaluated

- **BRaccoon** (Hanzlik, Manulis, Mula, Pulval-Dady, Silde, Slamanig —
  ePrint [2026/1084](https://eprint.iacr.org/2026/1084), rev. 2026-09-25):
The first blind signature lattice that is **concurrently secure** and delivers
  signature with **format and Raccoon verification relationship** — becomes a signature
  blind and non-blind can live in the same infrastructure (exact pattern
  "blind signatures from a signature assumption").
- Construction: blinding at the commitment stage, forced challenge/response relationship
  correct via *linearly homomorphic encryption* + NIZK (ZK-LaBRADOR),
  SHA3-256/SHAKE256. One-more unforgeability analysis via variance
  `Raccoon*`; The protocol used still uses rounding.
- Alternatives mentioned in `docs/45` §45.5 Phase 5/6 (blind UOV) were not evaluated
  deeper: blind UOV does not yet have a concurrently secure construction
  produces a "regular format" signature, so it is not a one-to-one replacement.

### 37.9.2 Relevant figures

Raccoon (basic schematic, reference implementation, Intel i7-12700 @2.1 GHz, no
masking `d=1`) — numbers from the official Raccoon page:

| Level | vk | sk | **signature** | keygen | sign | verify |
|---|---|---|---|---|---|---|
| 1 | 2.256 kB | 14.800 kB | **11.524 kB** | 1.0 ms | 2.3 ms | 0.8 ms |
| 3 | 3.160 kB | 18.840 kB | **14.544 kB** | 1.5 ms | 3.2 ms | 1.3 ms |
| 5 | 4.064 kB | 26.016 kB | **20.330 kB** | 2.5 ms | 4.8 ms | 2.2 ms |

BRaccoon: authors estimate **total communication ≈862 KB** for the protocol
issuance with up to 2^32 signature queries. There is no public implementation yet,
there are no test vectors that can be run yet, and there have been no audits — so that's the number
the author's estimates, not our measurements.

### 37.9.3 Why isn't it eligible on NYX now

1. **Does not fit frozen boundaries.** Binary contract limit is 8 KiB
   (parser/verifier removed 2026-11-23), envelope cover-traffic 8 KB,
   mailbox item ≤8 KB, OHTTP body ≤64 KB. Just one level 1 Raccoon signature
   11.5 KB — already passed three of those four limits before there was any proof.
   Increasing the limit means changing the frozen + padding format, which is actually prohibited.
2. **Issuance does not fit one request.** 862 KB requires ≥14 requests of 64 KB, or
   a non-OHTTP path that leaks IP **and** content to the gateway — exactly that
   want to avoid OHTTP. Multi-turn also makes state issuance mandatory
   saved in the client, adding new surfaces.
3. **No implementation.** NIZK proving (LaBRADOR) in WASM does not yet exist; cost
   Proving in mid-range devices cannot be claimed without measurements.
   Writing lattice/NIZK itself is prohibited by the repo rules, and copying the code
   research without audits simply shifts the risk to the user.
4. **The complexity is not compensated by the remaining threats.** After P1–P4,
   the group already uses epoch tokens + scheduled rotation; PQ credentials will
   increasing unlinkability issuance, not closing leaks that are still open
   (OHTTP relay is still one process, at-rest is still `ENC1:`).

### 37.9.4 Decisions and their consequences

- **No BRaccoon/blind UOV implementation now.** Presentation routes and
  the verifier **deleted 2026-11-23** (never had an issuer/verifier),
  so there are no more fail-closed contracts without an owner.
- **Wire credential format is not changed.** `sigLen` remains u16 and 8 KiB limit,
  so the PQ suite will be able to enter without format migration if the signature fits.
- **What should not be claimed:** epoch group tokens that are not PQ credentials; tokens
  Privacy Pass (random token + commitment, `docs/45` §45.2.2) anti-abuse proof only
  for anonymous sync — **not** post-quantum unforgeability, and
  Its unlinkability depends on OHTTP not being a separate process.
- **Privacy Pass used (not deleted)**: anti-replay `SET {EX,NX}` (F-01),
  without issuer key, optional gate `PP_SYNC_REQUIRED=1` with alert
  `NyxPrivacyPassDenied`. Exception PQ remains on
  `scripts/pq-only-exceptions.json` (tier B, gate BRaccoon §37.9.5).

### 37.9.5 Gate to reopen (all mandatory)

1. Reference implementations that pass the test vector paper are used as
   dependencies (not rewritten in the repo).
2. Parameter level ≥1 with **signature + proof ≤8 KiB**, or decision
   explicitly raise `CREDENTIAL_MAX_BYTES` + new envelope version (not
   riding on `ENC1`/padding 8 KB).
3. Total communication issuance ≤64 KB (one body OHTTP) or multi-turn path
   with a tested and fixed state via a separate relay.
4. Proving scalable in WASM: issuance p95 ≤2 s on mid-range devices,
   numbers are noted in this document (not "fast enough").
5. External audit is included in the `docs/36` package (not just paper).
6. Dual-verify + kill switch (old suite can still be verified during migration).

Until all six gates are met, line `docs/45` §45.5 Phase 5 "BRaccoon/blind UOV +
dual verify/kill switch" remains in **research** status, and there is no code
claims PQ credentials.
