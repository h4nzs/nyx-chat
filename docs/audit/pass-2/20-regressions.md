# Pass 2 — Regression introduced by the fix

Both have the same pattern: **gate on the server is logically correct, but not
can never be fulfilled by existing client contracts / data.** New test passed due
using fake which returns the "supposed" result, not the form of data
produksi.

---

## REG-1 (High, high confidence) — view-once is no longer deleted & no receipt

**Fix:** F-01 — `message:view_once_opened` now requires proof before
delete (`server/src/network/realtimeHandlers.ts:889-905`):

- sender: `openSenderId(msg.senderId) === userId` **or** `deleteSecret` matches;
- recipient: `targetRecipient === userId` **and** there is a line `messageStatus`
  ber-tag per-percakapan.

**Client statement** (`web/src/components/Lightbox.tsx:38`):

```ts
transportClient.sendEvent('message:view_once_opened', {
  messageId: message.id,
  conversationId: message.conversationId,
  targetRecipient: message.senderId,   // ← SENDER ID, not your own ID
});
```

There is no `deleteSecret` in the payload. As a result, for the recipient:

- `isSender` = false (not sender, no `deleteSecret`);
- `isRecipient` = false because `targetRecipient === userId` is never true
  (the value is the ID of the interlocutor; in the group the value is pseudonym);
- handler `return` in lines 903-905 **before** `message:viewed` (918) and
  **before** `prisma.message.delete` (920).

**Dampak nyata**

1. The "one look" property is lost: the message line persists until the TTL sweeper
   (14 days / `expiresAt`), so recipients can reload history and
   re-decrypt the contents that should have been opened.
2. The client has marked `isViewed: true` and removed the local files
   (`Lightbox.tsx:33`), so that the UI says "already seen" while the server
   still keeps a copy — two conflicting sources of truth.
3. The sender never received `message:viewed`, so the view-once indicator
   macet.

**Why the test didn't catch:** `server/tests/realtimeAuthorization.test.ts`
calls the handler with `targetRecipient` = self and row id
fake `messageStatus`; the form of the client payload is not tested.

**Minimum repair (one):**

- the client sends `targetRecipient: <user id sendiri>` (and, when available,
  `deleteSecret: message.deleteSecret`), or
- the server receives a client-independent alternative proof: row
  recipient's membership to that conversation (see REG-2 — for 1:1 none),
  or receipt `DELIVERED/READ` which has been written by the server.
- add one test that uses the payload form `Lightbox.tsx` as is.

---

## REG-2 (High, high confidence) — typing & `session:fulfill_response` off at 1:1 (and for group creators)

**Fix:** F-05 & F-11 screen passing targets
`collectPresencePeers(userId)` (`server/src/network/realtimeHandlers.ts:530-537`
and `608-615`).

**How ​​`collectPresencePeers` works** (`server/src/utils/presencePeers.ts:77-101`):

1. take `userHiddenConversation` whose `userId` is **my** (membership row
mine) → collection `conversationId`;
2. take another line in the conversation → that's peer.

**Kenyataan data:**

- Membership lines are only written for **participants who were sent delivery tokens
  and not the author** (`server/src/routes/conversations.ts:238-244`;
  `upsertMembership` in `server/src/utils/routingIdentity.ts:101-137`).
  Conversation makers **never** get lines.
- 1:1 conversations are created with no tokens at all
  (`web/src/store/conversation.ts:578-584` only send
  `{ userIds, isGroup: false }`), so **no single membership row**
  for that conversation.

As a result:

| Case | `collectPresencePeers` | Effects |
|---|---|---|
| 1:1 A↔B | `[]` for both parties (unless they also share a group) | `typing:start/stop` **never forwarded** |
| The group is created A | A has no rows → typing A does not reach members; members also do not see A as a peer | group creator's "currently typing" indicator is off |
| `session:fulfill_response` in 1:1 | requester is not in peer set → rejected in lines 612-615 | lost session key recovery **never happens**; client waits for `waiting_for_key` without error |

The second is more dangerous than the spam that is intended to be closed: failure is nature
silent (only `console.warn` on the server, no events to the client), and this is the only
the only path is `fulfillKeyRequest` for 1:1 (`web/src/lib/socketListeners.ts:489-501`
→ `emitSessionKeyFulfillment`, `web/src/lib/transportClient.ts:982-984`).

**Why the test didn't catch:** fake `userHiddenConversation.findMany` in the test
returns the "peer" row directly, so step 1 (belonging row
i) and the 1:1 data form was never tested.

**Perbaikan minimum:**

- gate must be **per conversation**, not union global:
  `filterConversationMembers(prisma, conversationId, targetRecipients)` for
  group; and
- for 1:1 (without roster), use evidence that the server actually has — line
  The latest `messageStatus` / `Message` between the two parties — **or** write line
  membership for conversation creators at create/`startConversation`
  send tokens. The first option is smaller and does not change the schema.
- add one test that emulates real 1:1: first `findMany` (own row
  i) empty → typing must still reach the verified interlocutor.

---

## Note: F-11 itself is correct for spam vectors

`session:fulfill_response` can no longer spray any ID.
The problem is just that the "peer" source of evidence is too narrow (REG-2), isn't it
logika gate-nya.
