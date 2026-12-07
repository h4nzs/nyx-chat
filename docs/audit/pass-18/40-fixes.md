# Pass 18 — Perbaikan

Follow-up three open items pass 17. No compatibility changes
legacy: client & server changed together (greenfield).

## P18-01 — Rotasi refresh atomik (P17-O2)

`POST /api/auth/refresh` used to do `update` (revoke old token) then
`create` (new tip) as two separate operations. Crash among them
leaving the family without a live token → user is forced to re-login.

**Fix (`df0ad36e`):** both operations wrapped in one
`prisma.$transaction([update, create])` in `server/src/routes/auth.ts`.
Reuse/replay detection unchanged: live tip loaded through
`loadLiveRefreshTip`, and tokens that have been rotated are still considered benign if
is the immediate precursor within the tolerance window.

**Proof:** `tests/refreshReplay.test.ts` 9/9 pass (includes replay after
missing responses and clock skew); full green server suite.

**Residual risk:** the transaction does not delete the entire family when reuse
detected (it's a pass-16 decision), and there hasn't been any real crash-injection
against Postgres — just code invariants + unit tests.

## P18-02 — Message line persists when delete R2 fails (P17-O3)

The delete order has been reversed in pass 17 (object R2 first, row later). If R2
fails, the ciphertext line remains until `expiresAt` (≤14 days).

**Decision (`2a2db5c2`):** **does** delete row when R2 fails. Servers
blind `r2Key` (only the client knows), so the sweeper cannot map the rows
to object; orphaned objects are handed over to the lifecycle rule bucket (`docs/09`), and
row waiting for existing query/cleanup TTL. Delete the row first
will produce an orphaned object with no reference at all.

**Evidence:** sequence comment + reason in `server/src/routes/messages.ts`;
`tests/messageDeletion*.test.ts` and the full green suite.

**Unproven:** real R2 failure (MinIO/S3) — test using stub.

## P18-03 — Participant evidence on reading path (P17-O1)

Previously `GET /api/messages/:conversationId` and `GET /api/conversations/:id`
just need a session; UUID holders can read the ciphertext/status and confirm
existence of conversation. The "UUID as capability" option is rejected.

**Perbaikan:**

- `canReadConversation()` (`utils/conversationParticipants.ts`) becomes the gate
  single. **Group:** only row `UserHiddenConversation` (sealed userId)
  that counts — kick/leave deletes that row, while `SessionKey` and
  The old receipt remains, so accepting the fallback will reopen access
  members who have been expelled. **1:1:** three proofs (membership row,
  `SessionKey` device, tagged receipt) because 1:1 has no roster.
- `GET /api/messages/:conversationId` and `GET /api/conversations/:id` answered
  **404** for non-participants *and* unknown id (not 403) to avoid being
  oracle of existence. Members who don't have proof are also 404 until proof
  first there is.
- `GET /api/conversations/sync?ids=` filter pass
`filterReadableConversations()`: one conversation list query
(`id`,`isGroup`), one membership query, then device/receipt fallback
  only for 1:1 ids — fixed number of queries, not 3 per id.
- **Creator bootstrap:** `createGroup` does not send `initialSession`, and
  The server passes a membership line to the creator, so enforcement will
  locking creators from their own group. The client now sends the delivery token
  for himself (and peer at 1:1) at `startConversation`/
  `createGroup`; the server writes lines to all `allUserIds` (incl
  creator) and **wait** for writing before responding.
- Message relay and `POST /:id/participants` now write membership lines
  new recipients/members **before** the event is sent, closing the 404 race on
  first fetch after `conversation:new`/`chat:message`.

**Bukti:** `tests/conversationParticipants.test.ts` 14/14 (tiga bukti, gate
group vs kicked, gate 1:1, batch filter, anti N+1); `tests/deliveryTokens.test.ts`
updated to new guard shape; server suite 891 tests (887 passes, 4 skips,
0 failed); tsc server & web 0 errors; oxlint 0 errors (4 warnings long
`next` unused in `conversations.ts`); web suite 163 files / 1217 tests passed;
`node scripts/check-status.mjs` cocok.

**Remaining risks / unproven:**

- Proof = **membership**, not "this message was addressed to you"
  (per-recipient targeting remains client declaration).
- Conversations created without tokens and without `initialSession` still do not
  have proof of the first receipt; new clients always send self tokens,
  but old local data can be affected.
- E2E Playwright (two accounts, kick then reread, fetch right after event)
  not running yet — needs Postgres/Redis/server/sidecar.
- `/sync` still returns metadata of gated conversations; message content
  still E2EE and padded 8 KB.
