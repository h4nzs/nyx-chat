// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

/**
 * Presence and typing without an account socket (docs/44 H follow-up).
 *
 * The caller proves one conversation membership with the same token/proof used
 * by send/read. Requests carry no cookie and never resolve `req.user`. All
 * events use `readerTag`; the only userId→tag map is the authenticated GET
 * response the client needs to paint names. Long polls are held open for a few
 * seconds, and may pass through OHTTP because the route carries no account
 * credential.
 */

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { redisClient } from '../lib/redis.js';
import {
  assertConversationMatches,
  authenticateConversationRequest,
  bodyDigestOf,
  type ConversationAuthContext,
  type ConversationTokenDb,
} from '../utils/conversationAuth.js';
import { collectPresenceMembers, type ConversationPresenceDb } from '../utils/conversationPresence.js';
import { consumeRestChatRateLimit } from '../utils/chatRateLimit.js';
import { zodValidate } from '../utils/validate.js';
import {
  PRESENCE_EVENT_PAD,
  PRESENCE_POLL_HOLD_MS,
  markPresenceOffline,
  publishPresenceEvent,
  touchPresence,
  waitForPresenceEvent,
} from '../realtime/presenceHub.js';

const router: Router = Router();

async function requireConversationToken(req: Request): Promise<ConversationAuthContext> {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  return authenticateConversationRequest(prisma as unknown as ConversationTokenDb, {
    headers: req.headers as Record<string, unknown>,
    method: req.method,
    path: req.baseUrl + (req.path === '/' ? '' : req.path),
    bodyDigest: bodyDigestOf(rawBody),
  });
}

function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

router.get('/:conversationId', async (req, res, next) => {
  try {
    const reader = await requireConversationToken(req);
    const conversationId = req.params.conversationId as string;
    assertConversationMatches(reader, conversationId);

    const [members, online] = await Promise.all([
      collectPresenceMembers(prisma as unknown as ConversationPresenceDb, conversationId),
      touchPresence(conversationId, reader.readerTag),
    ]);
    noStore(res);
    res.json({ participants: members, online });
  } catch (error) {
    next(error);
  }
});

router.post('/:conversationId/poll', async (req, res, next) => {
  try {
    const reader = await requireConversationToken(req);
    const conversationId = req.params.conversationId as string;
    assertConversationMatches(reader, conversationId);

    // The poll itself is the heartbeat. A closed browser disappears after the
    // 45 s lease; an explicit visibility/pagehide release removes it earlier.
    const online = await touchPresence(conversationId, reader.readerTag);
    const events = await waitForPresenceEvent(conversationId, reader.readerTag, PRESENCE_POLL_HOLD_MS);
    noStore(res);
    res.json({ events, online });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/:conversationId/typing',
  zodValidate({ body: z.object({ isTyping: z.boolean() }) }),
  async (req, res, next) => {
    try {
      const reader = await requireConversationToken(req);
      const conversationId = req.params.conversationId as string;
      assertConversationMatches(reader, conversationId);
      if (!await consumeRestChatRateLimit(redisClient, reader.tokenHash, 30, 60, 'presence')) {
        return res.status(429).json({ error: 'PRESENCE_RATE_LIMIT' });
      }

      const event = {
        type: 'typing' as const,
        tag: reader.readerTag,
        isTyping: req.body.isTyping === true,
        pad: PRESENCE_EVENT_PAD,
      };
      // Remove the sharp leading edge: a relay cannot line up a keystroke with
      // a later anonymous send to the millisecond. Presence is not a send gate,
      // so a short delay is preferable to leaking exact activity timing.
      const jitterMs = 80 + Math.floor(Math.random() * 320);
      const timer = setTimeout(() => {
        void publishPresenceEvent(conversationId, event).catch(() => {});
      }, jitterMs);
      timer.unref?.();
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

router.post('/:conversationId/away', async (req, res, next) => {
  try {
    const reader = await requireConversationToken(req);
    const conversationId = req.params.conversationId as string;
    assertConversationMatches(reader, conversationId);
    await markPresenceOffline(conversationId, reader.readerTag);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

export default router;
