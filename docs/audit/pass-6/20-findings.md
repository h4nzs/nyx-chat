# Pass 6 — New discoveries

Pass findings 1–5 were not repeated; see `10-delta.md` §A–B. All findings below
comes from `server/src/routes/auth.ts` which is read **full** in this pass.

---

## N6-01 (Low, high confidence) — `/logout` does not disconnect socket; only `/logout-all` and `DELETE /sessions/:jti` do

**Concise.** Three revocation pathways are treated differently:

| Jalur | Revoke token | `force_logout` | `KICK` |
|---|---|---|---|
| `POST /api/auth/logout-all` (`auth.ts:1406-1408`) | ya | ya | ya |
| `DELETE /api/sessions/:jti` (`sessions.ts:104-108`) | ya | ya, **device-scoped** | ya, device-scoped |
| `POST /api/auth/logout` (`auth.ts:1445-1477`) | yes (`revokeFamily`) | **no** | **no** |

**Bukti.**

```ts
// server/src/routes/auth.ts:1455-1468
const stored = await prisma.refreshToken.findUnique({ where: { jti: payload.jti } });
if (stored) {
  await revokeFamily(stored.familyId);   // token dicabut…
} else { … }
if (payload.sub) {
  await redisClient.del(identityKey('active_device', payload.sub));
  await invalidateActiveDeviceCache(payload.sub, redisClient);
}
// …then clearAuthCookies + res.json({ ok: true })
```

There is neither `emitEventToUser(..., 'force_logout', ...)` nor
`sendJsonToUser(..., TransportOpCode.KICK, ...)`, padahal
`/logout-all` right above it explains why it's mandatory:

```ts
// server/src/routes/auth.ts:1400-1408
// [AUDIT 2026-10-24] Token revocation alone does NOT break the current session
// on: realtime relay does not read the blacklist per frame, so
// sockets that are already open continue to send & receive messages after
// "All N sessions terminated".
```

**Scenario.** The compromised device still holds the relay socket. User
pressing "log out" on that device (or the client calling `/logout` when
end session): refresh token is revoked, but socket is not closed and relayed
does not check the blacklist per frame — the device still accepts incoming messages
until the socket itself breaks. `force_logout` should be ordered
client exit/closing channel is never sent.

**Why not Medium.** Honest clients close their own sockets after
`/logout`, and the recommended containment path (`logout-all` on nuke,
`DELETE /api/sessions/:jti` to unplug the other device) has sent
`KICK`. What's left is an incomplete "log out this device" path —
remains flawed, but is not the primary path to unplugging a compromised device.

**Minimum fix.** Match `sessions.ts`: send
`emitEventToUser(payload.sub, 'force_logout', { reason: 'logout', deviceId }, deviceId)`
and `sendJsonToUser(payload.sub, TransportOpCode.KICK, { reason: 'LOGOUT' }, false, deviceId)`
before `clearAuthCookies`. `deviceId` is taken from the refresh token
diverifikasi.

**Test caught it.** Fake `emitEventToUser`/`sendJsonToUser`, call
handler `/logout` with cookie `rt` is valid → both receive `deviceId` from
token (not `undefined`, which will log out all devices).

---

## N6-02 (Low, high confidence in the mechanism) — Burner guest id only 32 bits

```ts
// server/src/routes/auth.ts:789-790
const guestId = `guest_${crypto.randomUUID().substring(0, 8)}`;
const guestDeviceId = `burner_${crypto.randomUUID().substring(0, 8)}`;
```

`randomUUID().substring(0, 8)` = **8 hex characters = 32 bits**. This ID is not
just a label: it becomes `sub` JWT and `user_id` on the relay
(`emitEventToUsers`/`sendJsonToUser`), and guest intentionally has no lines
User/Device so there is no uniqueness check in the DB (`issueTokens` passes
persist for `role === 'GUEST'`).

**Impact.** At ~77,000 active guests (`√(2·2^32·ln2)`), 50% chance of collision;
on 10,000 guests it's ~1.2%. Two guests with the same ID share a relay channel:
event targeted to `guest_x` (burner message, `KEY_SYNC`, presence)
sent to **both** connections. The contents of the message remain E2EE, so what is leaked is
metadata/addresses, not plaintext — but the burner is used precisely when
identity linkage is least desirable.

**Minimum fix.** Use full id (`crypto.randomUUID()` or 16 random bytes
base64url) for `guestId`; `burnerLimiter` already limits creation per IP,
so ID length is not a cost issue.

**Note.** I did not prove that relay routing uses guest `sub`
end-to-end (requires E2E); what is proven is 32-bit id + no check
uniqueness. If routing turns out to use conversation ID, the impact will decrease
kosmetik.

---

## N6-03 (Info) — PoW raises `isVerified` regardless of tier attestation

`POST /api/pow/verify` writes `isVerified: true` for any account that
completed the challenge (`auth.ts:1592-1596`), including accounts born late
`ABUSE_ATTESTATION_ALLOW_UNATTESTED` (no device proof). This is consistent
with “PoW = tier of trust” in the docs, not a bug — but the meaning of the word
`isVerified` **doesn't** mean "verified device" after PoW, though
the register/WebAuthn path takes that meaning (`attestedCredential?.tier === 'hardware'`).
Do not use `isVerified` as a future proof device; if necessary
differentiated, add a separate column instead of piling meaning.
