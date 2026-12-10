import webpush from 'web-push'
import { prisma } from '../lib/prisma.js'
import { env } from '../config.js'
// [docs/28 Tier 1.5 / D10] endpoint push tersimpan ter-seal.
import { openAtRest } from './atRestSecrets.js'
import { redisClient } from '../lib/redis.js'
import { createPushLinkToken, type PushLinkStore } from './pushLink.js'

export interface PushNotificationPayload {
  type?: string;
  /** Server-only: dipakai membuat token deep link, TIDAK pernah diserialisasi. */
  conversationId?: string;
  data?: {
    encryptedPushPayload?: string;
    pushPayloadMap?: Record<string, string>;
  };
}

/**
 * [docs/43 §43.16.2 T3] Payload push TIDAK memuat `conversationId`/`messageId`:
 * FCM/APNs (dan operatornya) tidak boleh bisa mengorelasikan perangkat,
 * percakapan, dan irama pesan. Isi pesan tetap opaque di
 * `encryptedPushPayload`; aplikasi yang membukanya.
 */
export function buildPushPayload(
  payload: PushNotificationPayload,
  devicePayload: string | undefined,
  linkToken?: string
) {
  const data: { encryptedPushPayload?: string; pushToken?: string } = {};
  if (devicePayload) data.encryptedPushPayload = devicePayload;
  // Token opaque per pengiriman per subscription — bukan id percakapan.
  if (linkToken) data.pushToken = linkToken;
  return {
    title: 'New Secure Message',
    body: 'You received a new encrypted message.',
    type: devicePayload ? 'ENCRYPTED_MESSAGE' : (payload.type || 'GENERIC_MESSAGE'),
    data,
  };
}

/**
 * [docs/44 G] The verification push carries the challenge and nothing else: no
 * identity, no conversation id, no message content. The service worker forwards
 * it to the page and shows no notification.
 */
export function buildPushChallengePayload(challenge: string) {
  return { type: 'PUSH_VERIFY', data: { challenge } };
}

/**
 * Send the one-time challenge to one subscription. A missing VAPID key or a
 * rejected endpoint is not an error to report: the row then stays unverified
 * (and is removed by cleanup after 24 hours).
 */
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
    // The row stays unverified; cleanup removes it.
  }
}

/** Batas request push yang berjalan bersamaan; satu grup 500 anggota tidak
 *  boleh membuat 500 koneksi TLS sekaligus. */
const PUSH_SEND_CONCURRENCY = 8;

/** Batas keras jumlah subscription yang dibaca per user. Penegakan utama ada
 *  di `push:subscribe` (3 per perangkat); batas ini menjaga baris lama/stale
 *  tidak mengubah satu pesan menjadi ribuan request. */
const PUSH_MAX_SUBSCRIPTIONS_PER_USER = 20;

type SubscriptionRow = {
  id: string
  deviceId: string
  p256dh: string
  auth: string
  endpointSealed: string
}

type UserSubscription = SubscriptionRow & { userId: string }

/** Kirim satu payload ke semua subscription yang sudah dibaca. */
async function deliverPush(
  subscriptions: UserSubscription[],
  payload: PushNotificationPayload,
) {
  const sendOne = async (sub: UserSubscription) => {
    try {
      // Endpoint asli hanya dibutuhkan di sini (mengirim push) — dibuka saat itu.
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

/**
 * [AUDIT group fan-out] Satu query subscription untuk seluruh penerima grup.
 * Sebelumnya handler memanggil `sendPushNotification` per anggota, sehingga
 * grup 500 anggota menjadi 500 query DB untuk satu pesan.
 */
export async function sendPushNotifications(
  userIds: string[],
  payload: PushNotificationPayload,
) {
  if (!env.vapidPublicKey || !env.vapidPrivateKey) {
    return; // Do nothing if VAPID keys are missing
  }

  const recipients = [...new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (recipients.length === 0) return;

  try {
    const rows = await prisma.pushSubscription.findMany({
      // [docs/44 G] An unverified endpoint never receives a notification: it has
      // not proved that anyone can receive there.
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
