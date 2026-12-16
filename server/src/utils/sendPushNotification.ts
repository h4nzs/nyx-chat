// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import webpush from 'web-push'
import { prisma } from '../lib/prisma.js'
import { env } from '../config.js'
import { openAtRest } from './atRestSecrets.js'
import { redisClient } from '../lib/redis.js'
import { createPushLinkToken, type PushLinkStore } from './pushLink.js'

export interface PushNotificationPayload {
  type?: string;
  conversationId?: string;
  data?: {
    encryptedPushPayload?: string;
    pushPayloadMap?: Record<string, string>;
  };
}

// The push payload carries no conversation or message id.
export function buildPushPayload(
  payload: PushNotificationPayload,
  devicePayload: string | undefined,
  linkToken?: string
) {
  const data: { encryptedPushPayload?: string; pushToken?: string } = {};
  if (devicePayload) data.encryptedPushPayload = devicePayload;
  if (linkToken) data.pushToken = linkToken;
  return {
    title: 'New Secure Message',
    body: 'You received a new encrypted message.',
    type: devicePayload ? 'ENCRYPTED_MESSAGE' : (payload.type || 'GENERIC_MESSAGE'),
    data,
  };
}

export function buildPushChallengePayload(challenge: string) {
  return { type: 'PUSH_VERIFY', data: { challenge } };
}

export async function sendPushVerificationChallenge(
  subscription: { endpointSealed: string; p256dh: string; auth: string },
  challenge: string,
): Promise<void> {
  if (!env.vapidPublicKey || !env.vapidPrivateKey) return;
  try {
    const endpoint = await openAtRest(subscription.endpointSealed);
    if (!endpoint) return;
    await webpush.sendNotification(
      { endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
      JSON.stringify(buildPushChallengePayload(challenge)),
    );
  } catch {
  }
}

const PUSH_SEND_CONCURRENCY = 8;

const PUSH_MAX_SUBSCRIPTIONS_PER_USER = 20;

type SubscriptionRow = {
  id: string
  deviceId: string
  p256dh: string
  auth: string
  endpointSealed: string
}

type UserSubscription = SubscriptionRow & { userId: string }

async function deliverPush(
  subscriptions: UserSubscription[],
  payload: PushNotificationPayload,
) {
  const sendOne = async (sub: UserSubscription) => {
    try {
      const endpoint = await openAtRest(sub.endpointSealed);
      if (!endpoint) return;
      let devicePayload = payload.data?.pushPayloadMap?.[sub.deviceId] || payload.data?.encryptedPushPayload;

      if (devicePayload && Buffer.byteLength(devicePayload, 'utf8') > 3000) {
        devicePayload = undefined;
      }

      const linkToken = payload.conversationId
        ? await createPushLinkToken(redisClient as unknown as PushLinkStore, {
            userId: sub.userId,
            subscriptionId: sub.id,
            conversationId: payload.conversationId,
          })
        : null;
      const safePayload = buildPushPayload(payload, devicePayload, linkToken ?? undefined);

      await webpush.sendNotification(
        {
          endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth }
        },
        JSON.stringify(safePayload)
      );
    } catch (error) {
      const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error ? (error as Record<string, unknown>).statusCode : undefined;
      if (statusCode === 410 || statusCode === 404) {
        await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
      } else {
        console.error(`Error sending push notification for sub ${sub.id}: statusCode=${statusCode || 'unknown'}`);
      }
    }
  };

  for (let start = 0; start < subscriptions.length; start += PUSH_SEND_CONCURRENCY) {
    await Promise.all(
      subscriptions
        .slice(start, start + PUSH_SEND_CONCURRENCY)
        .map((subscription) => sendOne(subscription)),
    );
  }
}

export async function sendPushNotifications(
  userIds: string[],
  payload: PushNotificationPayload,
) {
  if (!env.vapidPublicKey || !env.vapidPrivateKey) {
    return;
  }

  const recipients = [...new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (recipients.length === 0) return;

  try {
    const rows = await prisma.pushSubscription.findMany({
      // An unverified endpoint never receives a notification.
      where: { verifiedAt: { not: null }, device: { userId: { in: recipients } } },
      select: {
        id: true,
        deviceId: true,
        p256dh: true,
        auth: true,
        endpointSealed: true,
        device: { select: { userId: true } },
      },
    });

    const perUser = new Map<string, number>();
    const subscriptions: UserSubscription[] = [];
    for (const row of rows) {
      const userId = row.device.userId;
      const count = perUser.get(userId) ?? 0;
      if (count >= PUSH_MAX_SUBSCRIPTIONS_PER_USER) continue;
      perUser.set(userId, count + 1);
      subscriptions.push({
        id: row.id,
        deviceId: row.deviceId,
        p256dh: row.p256dh,
        auth: row.auth,
        endpointSealed: row.endpointSealed,
        userId,
      });
    }

    await deliverPush(subscriptions, payload);
  } catch (error) {
    console.error('Error broadcasting push notifications:', error);
  }
}
