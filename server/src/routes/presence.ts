// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { redisClient } from '../lib/redis.js';
import {
  assertConversationMatches,
  authenticateConversationHttpRequest,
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

function presenceRateKey(reader: ConversationAuthContext): string {
  return `${reader.tokenHash}:${reader.tokenEpoch}`;
}

async function allowPresence(reader: ConversationAuthContext, scope: string): Promise<boolean> {
  return consumeRestChatRateLimit(redisClient, presenceRateKey(reader), 30, 60, scope);
}

function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

router.get('/:conversationId', async (req, res, next) => {
  try {
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    );
    const conversationId = req.params.conversationId as string;
    assertConversationMatches(reader, conversationId);
    if (!await allowPresence(reader, 'presence_snapshot')) {
      return res.status(429).json({ error: 'PRESENCE_RATE_LIMIT' });
    }

    const [members, presence] = await Promise.all([
      collectPresenceMembers(prisma as unknown as ConversationPresenceDb, conversationId),
      touchPresence(conversationId, reader.readerTag),
    ]);
    noStore(res);
    res.json({ participants: members, online: presence.online, rev: presence.rev });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/:conversationId/poll',
  zodValidate({ body: z.object({ since: z.number().int().nonnegative().optional() }) }),
  async (req, res, next) => {
    try {
      const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    );
      const conversationId = req.params.conversationId as string;
      assertConversationMatches(reader, conversationId);
      if (!await allowPresence(reader, 'presence_poll')) {
        return res.status(429).json({ error: 'PRESENCE_RATE_LIMIT' });
      }

      const presence = await touchPresence(conversationId, reader.readerTag);
      const events = await waitForPresenceEvent(conversationId, reader.readerTag, PRESENCE_POLL_HOLD_MS);
      if (events === null) {
        return res.status(429).json({ error: 'PRESENCE_BUSY' });
      }
      noStore(res);
      const since = (req.body as { since?: number }).since;
      res.json(since === presence.rev
        ? { events, rev: presence.rev }
        : { events, rev: presence.rev, online: presence.online });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/:conversationId/typing',
  zodValidate({ body: z.object({ isTyping: z.boolean() }) }),
  async (req, res, next) => {
    try {
      const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    );
      const conversationId = req.params.conversationId as string;
      assertConversationMatches(reader, conversationId);
      if (!await allowPresence(reader, 'presence')) {
        return res.status(429).json({ error: 'PRESENCE_RATE_LIMIT' });
      }

      const event = {
        type: 'typing' as const,
        tag: reader.readerTag,
        isTyping: req.body.isTyping === true,
        pad: PRESENCE_EVENT_PAD,
      };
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
    const reader = await authenticateConversationHttpRequest(
      prisma as unknown as ConversationTokenDb,
      req,
    );
    const conversationId = req.params.conversationId as string;
    assertConversationMatches(reader, conversationId);
    if (!await allowPresence(reader, 'presence_away')) {
      return res.status(429).json({ error: 'PRESENCE_RATE_LIMIT' });
    }
    await markPresenceOffline(conversationId, reader.readerTag);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

export default router;
