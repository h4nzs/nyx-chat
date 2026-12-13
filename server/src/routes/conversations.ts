import { Router, type Request } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { ApiError } from '../utils/errors.js'
import { zodValidate } from '../utils/validate.js'
import { emitEventToUsers, emitEventToUser } from '../network/redisBridge.js'
import { redisClient } from '../lib/redis.js'
import { hoistConvoKeys, toConversation, asConversationId, asUserId, type RawConversationData, type HoistedConversation } from '../utils/mappers.js'
import { hashCredentialToken } from '../utils/atRestSecrets.js'
// [docs/37 §37.3.1] Group token epoch + TTL; rotation uses the same helper as
// `POST /api/groups/:id/epoch` so the semantics do not fork.
import { groupTokenExpiry, hashGroupToken, newOpaqueToken, rotateGroupToken, type GroupTokenDb } from '../utils/groupTokens.js'
import { consumeRestChatRateLimit } from '../utils/chatRateLimit.js'
import { blockedPairExists, type BlockedUserDb } from '../utils/blocking.js'
import {
  createMessageRequests,
  decideMessageRequest,
  type MessageRequestDb,
} from '../utils/messageRequests.js'
import {
  NEW_CHAT_PAIR_DAILY_LIMIT,
  newChatDay,
  newChatPairKey,
  reserveDailyCounter,
  releaseDailyCounter,
} from '../utils/newChatQuota.js'
import { extractHeader } from '../utils/adminCapability.js'
import {
  authorizeMemberMutation, authorizeMemberRemoval, authorizeMemberLeave, authorizeDetailsWrite,
  authorizeKeyRotation, authorizeGroupPurge, type GroupAccessDb,
} from '../utils/groupAccess.js'
// [docs/28 Tier 4] identitas at-rest: key Redis ber-tag + metadata grup tanpa userId penulis.
import { identityTag } from '../utils/redisIdentity.js'
import { sanitizeGroupMetadataBlob } from '../utils/groupMetadataBlob.js'
import {
  assertConversationMatches,
  authenticateConversationRequest,
  bodyDigestOf,
  type ConversationTokenDb,
} from '../utils/conversationAuth.js'
import { messageTimeBucket } from '../utils/temporalBucket.js'
import {
  upsertMemberships, deleteMembership, removeMembershipAndNotify,
  enrollMembershipToken, membershipTokenEpoch, filterConversationMembers,
  type MembershipPrisma, type MembershipBatchPrisma, type MembershipTokenEnrollDb
} from '../utils/routingIdentity.js'
import type { Conversation } from '@nyx/shared'
// [BUGFIX 2026-10-16] The create-conversation body schema moved to
// `utils/conversationSchemas.ts`: `zodValidate` replaces `req.body` with the
// parse result, and the old local (non-passthrough) schema here dropped
// `adminSecretHash` before the handler read it → EVERY group creation returned 400.
import {
  addParticipantsBodySchema,
  createConversationBodySchema,
  missingDeliveryTokens,
  removeParticipantBodySchema,
  updateConversationDetailsBodySchema,
} from '../utils/conversationSchemas.js'
// [AUDIT PASS 4 — N4-01] The create path is the only writer of the
// `issuedByServer` anchor, so `initialSession` is validated with the ratchet
// guard rules (cap, base64, and the device owner must be a participant).
import {
  authorizeInitialSessionKeys,
  type SessionKeyRelayGuardDb,
} from '../utils/sessionKeyRelayGuard.js'
const router: Router = Router()

/**
 * [docs/44 H] Metadata read by conversation token. Defined before the JWT
 * middleware so a reload can refresh encrypted metadata without telling the
 * server which account asked. The client's local store remains the list source;
 * this route only returns one conversation blob.
 */
router.get('/:id/metadata', async (req: Request, res, next) => {
  try {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody
    const reader = await authenticateConversationRequest(prisma as unknown as ConversationTokenDb, {
      headers: req.headers as Record<string, unknown>,
      method: req.method,
      path: req.baseUrl + req.path,
      bodyDigest: bodyDigestOf(rawBody),
    })
    const id = req.params.id as string
    assertConversationMatches(reader, id)

    const conversation = await prisma.conversation.findUnique({ where: { id } })
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    const safeConversation = toConversation(hoistConvoKeys(conversation as RawConversationData))
    safeConversation.participants = []
    res.json(safeConversation)
  } catch (error) {
    next(error)
  }
})

router.use(requireAuth)

// [docs/30 WS-G(4) sisa] Jalur grup (anggota/leave/details/rotasi/purge) juga
// dipindah ke `utils/groupAccess.ts` — tes perilakunya di
// `tests/groupAccess.test.ts` mengunci urutan gate & kode status, bukan teks.
const groupDb = prisma as unknown as GroupAccessDb

// CREATE a new conversation (Opaque Mailbox)
router.post('/', zodValidate({ body: createConversationBodySchema }), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const creatorId = req.user.id
    const { userIds, isGroup, encryptedMetadata, initialSession, deliveryTokens } = req.body as {
      userIds: string[]; isGroup?: boolean; encryptedMetadata?: string | null;
      initialSession?: { sessionId: string; initialKeysPerDevice: Record<string, string>; initiatorCiphertextsPerDevice: Record<string, string> };
      deliveryTokens?: Record<string, string>;
    }

    // Groups still need a creator-issued token for every member (it travels in
    // the encrypted metadata). A 1:1 member derives its own token and enrolls on
    // first use, so creation only writes a placeholder row that enrollment can
    // replace; the placeholder value is never handed out.
    const allUserIds = Array.from(new Set([...userIds, creatorId]))
    if (isGroup === true && missingDeliveryTokens(allUserIds, deliveryTokens).length > 0) {
      return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' });
    }
    const deliveryTokenMap: Record<string, string> = { ...deliveryTokens };
    for (const uid of allUserIds) {
      if (typeof deliveryTokenMap[uid] !== 'string') deliveryTokenMap[uid] = newOpaqueToken();
    }

    // [AUDIT group quota] Cheap validation MUST come before the INCR: a malformed
    // group attempt (e.g. the client forgot adminSecretHash) must not spend the
    // daily quota of an unverified user.
    const rawAdminSecretHash = req.body.adminSecretHash;
    if (isGroup === true && typeof rawAdminSecretHash !== 'string') {
      return res.status(400).json({ error: 'adminSecretHash required for groups' });
    }
    const adminSecretHash = typeof rawAdminSecretHash === 'string' && isGroup === true
      ? rawAdminSecretHash
      : null;
    if (adminSecretHash !== null && !/^[a-f0-9]{64}$/.test(adminSecretHash)) {
      return res.status(400).json({ error: 'Invalid adminSecretHash format' });
    }

    // [Fix B1] A block closes conversation creation in both directions, and it
    // is checked BEFORE the daily quota counter so a blocked attempt never spends
    // an unverified account's quota. The answer names no pair: the caller learns
    // only that the contact is blocked.
    if (await blockedPairExists(prisma as unknown as BlockedUserDb, creatorId, allUserIds)) {
      // One generic answer: naming the block would tell the creator that the
      // invited account blocked them.
      return res.status(403).json({ error: 'CONTACT_UNAVAILABLE' });
    }

    const today = newChatDay();
    // The verification flag decides whether the sandbox counter applies, so it is
    // read before any counter moves.
    const creator = await prisma.user.findUnique({ where: { id: creatorId }, select: { isVerified: true } });

    // [docs/44 §44.23 N1] The daily quota below only covers unverified accounts,
    // so a verified account could create unlimited 1:1 chats and flood one
    // target's list with empty conversations plus request rows. Every account is
    // limited per PAIR here; the key holds peppered tags on both sides.
    //
    // Counters are reserved here and given back on every rejection below and in
    // the catch: a request that is refused must not spend the day's budget.
    const sandboxKey = `sandbox:newchat:${identityTag(creatorId)}:${today}`;
    const pairTarget = isGroup === true ? null : (userIds.length === 1 ? userIds[0] : null);
    const pairKey = pairTarget ? newChatPairKey(creatorId, pairTarget, today) : null;

    let sandboxCount = 0;
    if (!creator?.isVerified) {
      sandboxCount = await reserveDailyCounter(redisClient, sandboxKey);
      if (sandboxCount > 3) {
        await releaseDailyCounter(redisClient, sandboxKey);
        return res.status(403).json({ error: 'SANDBOX_LIMIT: Unverified users can only create 3 new chats per day.' });
      }
    }

    if (pairKey) {
      const pairCount = await reserveDailyCounter(redisClient, pairKey);
      if (pairCount > NEW_CHAT_PAIR_DAILY_LIMIT) {
        await releaseDailyCounter(redisClient, pairKey);
        // The sandbox unit was taken for this attempt too: give it back.
        if (!creator?.isVerified && sandboxCount > 0) {
          await releaseDailyCounter(redisClient, sandboxKey);
        }
        return res.status(429).json({ error: 'NEW_CHAT_LIMIT' });
      }
    }

    // [docs/28 Tier 0 — D3] The group token is still created and sent to the
    // creator (it is stored in encryptedMetadata), but the server keeps ONLY its
    // hash (the adminSecretHash pattern) — a DB dump can no longer be used to
    // speak in the group. Compare through credentialTokenMatches (hash only).
    const authSecret = newOpaqueToken();
    
    let newConversation;
    try {
      newConversation = await prisma.$transaction(async (tx) => {
        const convo = await tx.conversation.create({
          // [docs/44 J1] Only a group gets a group-state row. Its existence is
          // the group flag, so a 1:1 conversation stores no group columns.
          data: {
            ...(isGroup === true
              ? {
                  groupState: {
                    create: {
                      // [docs/28 Tier 4] Drop the author `senderId` from the v2
                      // metadata wrapper; readers do not use it.
                      encryptedMetadata: sanitizeGroupMetadataBlob(encryptedMetadata),
                      authSecret: hashCredentialToken(authSecret),
                      // [docs/37 §37.3.1] Initial era + group token TTL.
                      groupTokenExpiresAt: groupTokenExpiry(),
                      epochRotatedAt: new Date(),
                      adminSecretHash
                    }
                  }
                }
              : {}),
            // [docs/28 Tier 4 / B3] Coarse `createdAt`: full precision would leak
            // when the conversation was created.
            createdAt: messageTimeBucket()
          },
          include: { groupState: true }
        });

        if (initialSession) {
          // [AUDIT PASS 3 — N3-01] The SERVER writes these rows in the create
          // transaction and marks them `issuedByServer: true`: that is the valid
          // participant proof for the client-driven ratchet.
          //
          // [AUDIT PASS 4 — N4-01] This path therefore MUST NOT accept a raw
          // `deviceId` from the client: without validation anyone could register
          // someone else's real device into a conversation they created (with no
          // notification) and make it a "proven participant".
          // The validator matches the ratchet guard: cap 500, base64 ≤8 KB,
          // duplicates merged, and every device owner must be in `allUserIds`
          // (userIds ∪ creator).
          const { sessionId, initialKeysPerDevice, initiatorCiphertextsPerDevice } = initialSession;
          const authorized = await authorizeInitialSessionKeys(
            tx as unknown as SessionKeyRelayGuardDb,
            {
              allowedUserIds: allUserIds,
              initialKeysPerDevice,
              initiatorCiphertextsPerDevice,
            },
          )
          if (!authorized.ok) {
            throw new ApiError(authorized.status, authorized.error)
          }
          await tx.sessionKey.createMany({
            data: authorized.entries.map((entry) => ({
              conversationId: convo.id,
              deviceId: entry.deviceId,
              sessionId,
              encryptedKey: Buffer.from(entry.encryptedKey, 'base64'),
              initiatorCiphertexts: entry.initiatorCiphertexts
                ? Buffer.from(entry.initiatorCiphertexts, 'base64')
                : null,
              issuedByServer: true,
            })),
          });
        }

        // [T3b TOKEN-FIRST] Membership rows are written in the same transaction
        // as the conversation. A failed write fails the whole creation; never
        // return 201 for a member that cannot read the group.
        // Batched (findMany + createMany) so 500 members do not break Prisma's
        // interactive transaction timeout.
        await upsertMemberships(
          tx as unknown as MembershipBatchPrisma,
          convo.id,
          allUserIds.map((uid) => ({
            userId: uid,
            token: deliveryTokenMap[uid]!,
            tokenEpoch: convo.groupState?.groupEpoch ?? 0,
            // The creator is a proven participant; invitees are not until they
            // use their token (docs/44 §44.16.9).
            verifiedByTarget: uid === creatorId,
          })),
        )

        // [docs/44 §44.23 N4] A new 1:1 chat starts as a message request for
        // the invitee. Groups are never gated: their membership is the token.
        if (isGroup !== true) {
          await createMessageRequests(
            tx as unknown as MessageRequestDb,
            convo.id,
            allUserIds.filter((uid) => uid !== creatorId),
          )
        }
        return convo;
      });
    } catch (dbError) {
      // A failed creation must not spend either budget.
      if (!creator?.isVerified) {
        await releaseDailyCounter(redisClient, sandboxKey);
      }
      if (pairKey) {
        await releaseDailyCounter(redisClient, pairKey);
      }
      throw dbError;
    }

    const safeConversation = toConversation(hoistConvoKeys(newConversation as RawConversationData)) as Conversation;
    safeConversation.participants = []; 
    safeConversation.authSecret = authSecret; // Sharing with creator so they can put it in encryptedMetadata

    // PUSH creation event to userIds passed in the body
    await emitEventToUsers(allUserIds.filter(uid => uid !== creatorId), 'conversation:new', safeConversation);

    res.status(201).json({ ...safeConversation, unreadCount: 0 })
  } catch (error) {
    next(error)
  }
})



// [docs/44 §44.16] Self-enrollment for a member-minted conversation token.
// Groups still receive creator-issued tokens inside the encrypted metadata; a
// 1:1 conversation has no metadata channel, so each side mints its own 32-byte
// token here once and the server stores only its hash.
const MEMBERSHIP_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

// Epoch discovery without changing the token (groups rotate it server-side; the
// client gets the new token through the mailbox but needs the epoch to sign).
router.get('/:id/membership-token', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const status = await membershipTokenEpoch(
      prisma as unknown as MembershipTokenEnrollDb,
      { userId: req.user.id, conversationId: req.params.id as string },
    )
    if (!status) return res.status(404).json({ error: 'Conversation not found' })
    res.json(status)
  } catch (error) { next(error) }
})

router.post('/:id/membership-token', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const token = (req.body as { token?: unknown }).token
    if (typeof token !== 'string' || !MEMBERSHIP_TOKEN_SHAPE.test(token)) {
      return res.status(400).json({ error: 'INVALID_TOKEN_SHAPE' })
    }

    const enrolled = await enrollMembershipToken(
      prisma as unknown as MembershipTokenEnrollDb,
      { userId: req.user.id, conversationId: req.params.id as string, token },
    )
    if (!enrolled) return res.status(404).json({ error: 'Conversation not found' })
    // A group token is creator-issued: the member may prove it holds the token
    // it was given, but never replace it with one of its own.
    if (enrolled.isGroup && !enrolled.verified) {
      return res.status(409).json({ error: 'GROUP_TOKEN_MANAGED_BY_METADATA' })
    }

    res.json({ tokenEpoch: enrolled.tokenEpoch })
  } catch (error) {
    next(error)
  }
})

// [docs/44 §44.23 N4] Accept or decline a 1:1 message request.
//
// Account session, not the conversation token: the decision belongs to the
// account, and the token may not exist yet on the first open. The route never
// reveals the requester; it only flips this account's row. Accept also marks the
// membership row as proven, which is the same `verifiedByTarget` gate the push
// path uses (docs/44 §44.16.9).
for (const decision of ['accept', 'decline'] as const) {
  router.post(`/:id/message-request/${decision}`, async (req, res, next) => {
    try {
      if (!req.user) throw new ApiError(401, 'Authentication required.')
      const conversationId = req.params.id as string
      // Accept raises `verifiedByTarget`; decline touches the request row only.
      // Both are locked by `decideMessageRequest` (tested without a route harness).
      const changed = await decideMessageRequest(
        prisma as unknown as MessageRequestDb & {
          userHiddenConversation: {
            updateMany(args: {
              where: { conversationId: string; userId: { in: string[] } }
              data: { verifiedByTarget: boolean }
            }): Promise<{ count: number }>
          }
        },
        { conversationId, userId: req.user.id, decision },
      )
      if (!changed) return res.status(404).json({ error: 'MESSAGE_REQUEST_NOT_FOUND' })
      res.json({ status: decision === 'accept' ? 'ACCEPTED' : 'DECLINED' })
    } catch (error) {
      next(error)
    }
  })
}

// UPDATE group conversation details (Opaque)
router.put('/:id/details', zodValidate({ body: updateConversationDetailsBodySchema }), async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params as { id: string }
    const { encryptedMetadata } = req.body

    // [docs/30 WS-G(4)] Group token gate + admin capability (same order and
    // status codes as before; see `authorizeDetailsWrite`).
    const accessGate = await authorizeDetailsWrite(groupDb, id, req.headers as Record<string, unknown>)
    if (!accessGate.ok) return res.status(accessGate.status).json({ error: accessGate.error })

    // [docs/28 Tier 4] sanitize BEFORE saving so the blob (and relayed event) carries no author userId.
    const sanitizedMetadata = sanitizeGroupMetadataBlob(encryptedMetadata)
    const updatedConversation = await prisma.conversation.update({
      where: { id },
      data: { groupState: { update: { encryptedMetadata: sanitizedMetadata } } },
      include: { groupState: true },
    })
    // Opaque Mailbox: notify explicit targetRecipients passed from client
    const targetRecipients = req.body?.targetRecipients as string[] | undefined;
    if (Array.isArray(targetRecipients) && targetRecipients.length > 0) {
      // Recipients come from the client: keep only ids that really hold a
      // membership row of THIS group. Without the filter the admin capability
      // doubled as a notification channel to strangers.
      const allowed = await filterConversationMembers(prisma, id, targetRecipients);
      if (allowed.length > 0) {
        await emitEventToUsers(allowed, 'conversation:updated', { id: asConversationId(id), encryptedMetadata: updatedConversation.groupState?.encryptedMetadata ?? undefined });
      }
    }
    // [AUDIT 2026-12-08] Reply with the client shape, not the raw row: the
    // record also carries the group token / admin capability hashes and the
    // internal rotation columns. Same mapper as the other conversation routes;
    // no participant roster is exposed here.
    const safeConversation = toConversation(hoistConvoKeys(updatedConversation as RawConversationData));
    safeConversation.participants = [];
    res.json(safeConversation)
  } catch (error) {
    next(error)
  }
})

/**
 * [audit] Invite calls per group token: 10 a minute is generous for a human
 * inviting people and too slow to use the route as a membership amplifier.
 */
const GROUP_INVITE_RATE_LIMIT = { limit: 10, windowSeconds: 60 } as const;

// OPAQUE MAILBOX: Member management is handled P2P by clients via encrypted messages.
// These endpoints now just broadcast the intent to the room.

router.post('/:id/participants', zodValidate({ body: addParticipantsBodySchema }), async (req, res) => {
  const { id: conversationId } = req.params as { id: string };
  const { userIds, deliveryTokens } = req.body as {
    userIds: string[];
    deliveryTokens?: Record<string, string>;
  };
  const requestedUserIds = Array.from(new Set(userIds));

  // [docs/30 WS-G(4)] a missing conversation is 404 → 403 for a missing/wrong X-Group-Token.
  const memberGate = await authorizeMemberMutation(groupDb, conversationId, req.headers as Record<string, unknown>);
  if (!memberGate.ok) return res.status(memberGate.status).json({ error: memberGate.error });

  // [audit] One invite call is bounded (see `MAX_INVITE_PARTICIPANTS`), but a
  // member could still loop it to write memberships and multicast frames for
  // ids that never arrive. The bucket is per group token, so it also stops a
  // rotated token from resetting it inside the window.
  if (!await consumeRestChatRateLimit(
    redisClient,
    hashGroupToken(extractHeader(req.headers['x-group-token'])),
    GROUP_INVITE_RATE_LIMIT.limit,
    GROUP_INVITE_RATE_LIMIT.windowSeconds,
    'group_invite',
  )) {
    return res.status(429).json({ error: 'RATE_LIMITED: too many invite calls' });
  }

  // Never 201 + event for a user with no token row: the client would show a
  // member that cannot read or sync the group.
  if (missingDeliveryTokens(requestedUserIds, deliveryTokens).length > 0) {
    return res.status(400).json({ error: 'DELIVERY_TOKEN_REQUIRED' });
  }
  const deliveryTokenMap = deliveryTokens!;
  // [BUGFIX 2026-10-01] NEVER pass a partial record (e.g. select: authSecret only)
  // to toConversation — Date.toISOString(undefined) throws "Invalid time value"
  // → 500 on add participant. Broadcast a minimal payload (Opaque Mailbox: the
  // client fills the roster from encrypted metadata) plus the CURRENT
  // encryptedMetadata so a new member can decrypt immediately without a refetch
  // (it used to be empty → "Unknown Group" until an offline sync).
  const currentConv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { groupState: { select: { encryptedMetadata: true, groupEpoch: true } } },
  });
  const safeConv = toConversation({ id: conversationId, groupState: { encryptedMetadata: currentConv?.groupState?.encryptedMetadata }, createdAt: new Date(), updatedAt: new Date() } as unknown as HoistedConversation);
  safeConv.participants = [];

  // [T3b TOKEN-FIRST] Membership rows for the NEW members: token-keyed
  // (inviter-issued), userId routing-only. Same contract as POST /conversations.
  // [AUDIT token overwrite] `createOnly` is MANDATORY: a token sent to the invite
  // endpoint may only create a new row, never replace an existing member's token.
  // Otherwise one member can cut another member's sync/mailbox.
  // The transaction commits all new rows together; failure = 503, not a 201 that
  // hides members without access. Batched with one findMany + one createMany, not
  // two queries per member (500-member timeout).
  // These rows are delivery addresses until their target uses the token, so they
  // stay unverified and are not participant proof (docs/44 §44.16.9).
  try {
    await prisma.$transaction(async (tx) => {
      await upsertMemberships(
        tx as unknown as MembershipBatchPrisma,
        conversationId,
        requestedUserIds.map((uid) => ({
          userId: uid,
          token: deliveryTokenMap[uid]!,
          tokenEpoch: currentConv?.groupState?.groupEpoch ?? 0,
        })),
        { createOnly: true },
      );
    });
  } catch (error) {
    console.error('[OpaqueMailbox] Failed to write participant memberships:', error);
    throw new ApiError(503, 'PARTICIPANT_MEMBERSHIP_UNAVAILABLE');
  }

  // One multicast frame for the whole invite, not N publishes.
  await emitEventToUsers(requestedUserIds, 'conversation:new', safeConv);
  
  // Opaque Mailbox: notify explicit targetRecipients passed from client
  const addRecipients = req.body?.targetRecipients as string[] | undefined;
  if (Array.isArray(addRecipients) && addRecipients.length > 0) {
    await emitEventToUsers(addRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
  }
  res.status(201).json([]);
});

router.delete('/:id/participants/:userId', zodValidate({ body: removeParticipantBodySchema }), async (req, res) => {
  const { id: conversationId, userId } = req.params as { id: string; userId: string };

  // [docs/30 WS-G(4)] Kick = revoking access, not just a member mutation: admin
  // capability only, and the group token is rotated so the removed member cannot
  // use the old token to add/kick/mutate.
  const kickGate = await authorizeMemberRemoval(groupDb, conversationId, req.headers as Record<string, unknown>);
  if (!kickGate.ok) return res.status(kickGate.status).json({ error: kickGate.error });

  // Opaque Mailbox: notify explicit targetRecipients passed from client
  // [E2E groupLifecycle 2026-11-05] DELETE without a body leaves `req.body`
  // undefined; a direct property access is a TypeError → 500 on a valid kick.
  const removeRecipients = req.body?.targetRecipients as string[] | undefined;
  // [T3b + docs/37 §37.3.4] Two-layer revocation in ONE transaction:
  // (1) the target's member-token row is deleted → sync/routing stops immediately;
  // (2) the group epoch rises + the group token is rotated → old-era tokens are
  // no longer valid for mutations, without touching other members' rows.
  const rotated = await prisma.$transaction(async (tx) => {
    const next = await rotateGroupToken(tx as unknown as GroupTokenDb, conversationId);
    await deleteMembership(tx as unknown as MembershipPrisma, { userId, conversationId });
    return next;
  });
  // The removal event only after the row is really deleted + the token rotated;
  // if the transaction fails, no client may see a false "removed".
  if (Array.isArray(removeRecipients) && removeRecipients.length > 0) {
    await emitEventToUsers(removeRecipients, 'conversation:participant_removed', { conversationId: asConversationId(conversationId), userId: asUserId(userId) });
    await emitEventToUsers(removeRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
  }
  // [BUGFIX 2026-10-18] Kick ≠ hapus permanen. `reason: 'removed'` memberi tahu
  // the client that local history (messages + era keys) MUST be kept: an old
  // client ignores this field (old behaviour), a new one hides the chat but keeps
  // its history so it can be read again after being re-added.
  await emitEventToUser(userId, 'conversation:deleted', {
    id: asConversationId(conversationId),
    reason: 'removed',
  });
  // Caller (admin) must put this into re-encrypted metadata; clients that ignore
  // it cannot mutate with the old token (`authSecret` = token mentah baru).
  res.json({ authSecret: rotated.token, epoch: rotated.epoch, expiresAt: rotated.expiresAt.toISOString() });
});

router.delete('/:id/leave', async (req, res) => {
  const { id: conversationId } = req.params;
  const userId = req.user!.id;

  // [BUGFIX 2026-10-02 — LEAVE WITHOUT METADATA, kept] A member whose metadata
  // is not decrypted has no authSecret (it lives inside the metadata) → leave
  // used to ALWAYS answer 403. Second path: the user's own delivery-token row
  // (see `authorizeMemberLeave`).
  const leaveGate = await authorizeMemberLeave(groupDb, conversationId, req.headers as Record<string, unknown>, userId);
  if (!leaveGate.ok) return res.status(leaveGate.status).json({ error: leaveGate.error });

  // Opaque Mailbox: notify explicit targetRecipients passed from the client. The
  // event is sent AFTER the row is deleted — a failed delete must not look like a
  // successful leave on other clients.
  const leaveRecipients = req.body?.targetRecipients as string[] | undefined;
  // [T3b] Leave = revoke own delivery token.
  // [BUG 2026-11-10] This used to be fire-and-forget: 204 was sent before the
  // membership row was actually deleted. The caller (the client, and E2E
  // groupLifecycle) then called purge, which counts `userHiddenConversation`
  // rows — they still existed → 409 MEMBERS_REMAIN although every member had
  // left (run 42784148182). 204 now means the row is really gone.
  await removeMembershipAndNotify(
    prisma as unknown as MembershipPrisma,
    { userId, conversationId },
    async () => {
      if (Array.isArray(leaveRecipients) && leaveRecipients.length > 0) {
        await emitEventToUsers(leaveRecipients, 'conversation:participant_removed', { conversationId: asConversationId(conversationId), userId: asUserId(userId) });
        await emitEventToUsers(leaveRecipients, 'group:participants_changed', { conversationId: asConversationId(conversationId) });
      }
    },
  );
  res.status(204).end();
});

// [26.9 SOLO-LEAVE] PERMANENT group DELETE — allowed only when NO member
// remains (guard: zero delivery tokens). The client calls it AFTER a successful
// /leave (leave deletes its own token row). Any other member still holding a
// delivery token makes this endpoint refuse (409) — a group cannot be destroyed
// behind an active member's back. The rest cascades (messages, sessionKeys,
// hiddenBy).
router.delete('/:id/group', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    // [26.9 RBAC] Permanent group purge = an admin operation; the gate order
    // (404 → 400 → 403 token → admin → 409 MEMBERS_REMAIN) is tested in
    // `tests/groupAccess.test.ts`.
    const purgeGate = await authorizeGroupPurge(groupDb, id, req.headers as Record<string, unknown>)
    if (!purgeGate.ok) return res.status(purgeGate.status).json({ error: purgeGate.error })

    await prisma.conversation.delete({ where: { id } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

// DELETE a conversation (Hidden locally)
router.delete('/:id', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params
    const userId = req.user.id
    
    // [BUGFIX 2026-10-18] Hapus lokal (hide) = pengguna memang membuang chat;
    // client boleh membersihkan riwayat + kuncinya.
    await emitEventToUser(userId, 'conversation:deleted', {
      id: asConversationId(id),
      reason: 'hidden',
    });
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

// PIN conversation (Handled locally in Opaque Mailbox)
router.post('/:id/pin', async (req, res) => {
    res.json({ isPinned: true }); 
})

// ROTATE group key (Update updatedAt)
router.post('/:id/key-rotation', async (req, res, next) => {
  try {
    if (!req.user) throw new ApiError(401, 'Authentication required.')
    const { id } = req.params

    // [26.9 RBAC] Key rotation = an admin operation (a non-admin can still
    // lazy-rotate locally through ensureGroupSession while sending — this
    // endpoint is only for an ACTIVE rotation by a group manager).
    const rotateGate = await authorizeKeyRotation(groupDb, id, req.headers as Record<string, unknown>)
    if (!rotateGate.ok) return res.status(rotateGate.status).json({ error: rotateGate.error })

    const updatedConversation = await prisma.conversation.update({
      where: { id },
      data: { updatedAt: new Date() }
    })

    const safeConv = toConversation(hoistConvoKeys(updatedConversation as RawConversationData));
    safeConv.participants = [];
    res.json({ 
        success: true, 
        message: 'Key rotation recorded successfully', 
        conversation: safeConv 
    })
  } catch (error) { next(error) }
})

export default router
