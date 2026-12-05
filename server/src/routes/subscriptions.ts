import { Router, Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { ApiError } from '../utils/errors.js';
import { redisClient } from '../lib/redis.js';
import crypto from 'crypto';
import { sendJsonToUser, emitEventToUser } from '../network/redisBridge.js';
import { TransportOpCode } from '@nyx/shared';
import { SubscriptionTier } from '@nyx/shared';
import { safeEqualStrings } from '../utils/validate.js';
// [docs/43 T5] log tidak memuat userId mentah.
import { identityTag } from '../utils/redisIdentity.js';
// [CodeQL js/log-injection] status dari body webhook tidak boleh masuk log mentah.
import { sanitizeForLog } from '../utils/logger.js';
// [AUDIT 2026-10-24] Kunci idempotensi + awal periode baru: logika murni, diuji.
import { nextSubscriptionExpiry, resolveWebhookPaymentKey } from '../utils/subscriptionWebhook.js';

const router: Router = Router();

// [PAYMENTS CRYPTO-ONLY] Jalur fiat (Tripay: /create + /webhook) dihapus total —
// NYX hanya menerima pembayaran kripto. Alasan: even with an anonymous alias,
// fiat rails create a financial paper trail that contradicts the zero-knowledge
// promise. NOWPayments (kripto) adalah satu-satunya jalur pembayaran.

const nowPaymentsApiKey = process.env.NOWPAYMENTS_API_KEY || '';
const nowPaymentsIpnSecret = process.env.NOWPAYMENTS_IPN_SECRET || '';

// [AUDIT 2026-10-24] Penanda "IPN ini sudah diproses" — 90 hari (lebih lama dari
// retry NOWPayments maupun masa satu periode langganan).
const IPN_PROCESSED_PREFIX = 'nowpayments:ipn:processed:';
const IPN_PROCESSED_TTL_SEC = 90 * 24 * 60 * 60;

// Create Crypto Transaction (NOWPayments)
router.post('/create-crypto-transaction', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized');

    // [docs/43 §43.15.2 #3] Fail-closed seperti webhook: panggilan NOWPayments
    // dengan kunci kosong berakhir 500 generik. Tanpa konfigurasi, jawab 503
    // yang bisa dibedakan klien/operator dan jangan menyentuh provider.
    if (!nowPaymentsApiKey) {
      return res.status(503).json({ error: 'PAYMENTS_NOT_CONFIGURED' });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) throw new ApiError(404, 'User not found');

    if (user.subscriptionTier === 'SUBSCRIBER') {
      return res.status(400).json({ error: 'Already a subscriber.' });
    }

    const orderId = `NYX-PRO-${user.id}-${Date.now()}`;

    // Request to NOWPayments
    const nowPaymentsRes = await fetch('https://api.nowpayments.io/v1/invoice', {
      method: 'POST',
      headers: {
        'x-api-key': nowPaymentsApiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        price_amount: 55000,
        price_currency: 'idr',
        order_id: orderId,
        order_description: 'NYX PRO - 30 Days',
        success_url: process.env.APP_URL ? `${process.env.APP_URL}/settings` : 'https://nyx-app.my.id/settings',
        cancel_url: process.env.APP_URL ? `${process.env.APP_URL}/settings` : 'https://nyx-app.my.id/settings',
        is_fee_paid_by_user: true
      })
    });

    if (!nowPaymentsRes.ok) {
      const errText = await nowPaymentsRes.text();
      console.error('[NOWPayments] Invoice creation failed:', errText);
      throw new ApiError(500, 'Failed to create crypto invoice.');
    }

    const data = await nowPaymentsRes.json() as { invoice_url: string };

    res.json({
      invoice_url: data.invoice_url
    });

  } catch (error) {
    console.error('[NOWPayments] Create transaction error:', error);
    next(error);
  }
});

// NOWPayments Webhook
router.post('/nowpayments-webhook', async (req: Request, res: Response, next: NextFunction) => {
  // Bila update DB gagal setelah penanda idempotensi dipegang, penanda dilepas
  // lagi di `catch` bawah supaya retry NOWPayments berikutnya tetap bisa masuk.
  let reservedKey: string | null = null;
  // [AUDIT webhook] Penanda idempotensi hanya boleh dilepas bila update DB BELUM
  // terjadi. Kalau DB sudah commit lalu publish realtime gagal, retry
  // NOWPayments tidak boleh menambah 30 hari lagi.
  let committed = false;
  try {
    // [AUDIT 2026-10-24] Fail-closed: tanpa secret, HMAC-SHA512 dihitung dengan
    // kunci kosong — nilai yang bisa dihitung siapa pun, jadi siapa pun bisa
    // menerbitkan PRO gratis. Tolak sebelum menyentuh tanda tangan.
    if (!nowPaymentsIpnSecret) {
      console.error('[NOWPayments] NOWPAYMENTS_IPN_SECRET belum diset — webhook ditolak (fail-closed).');
      return res.status(503).json({ error: 'WEBHOOK_NOT_CONFIGURED' });
    }

    const signature = req.headers['x-nowpayments-sig'];
    if (!signature || typeof signature !== 'string') {
      return res.status(403).json({ error: 'Missing signature' });
    }

    const payload = req.body;
    const sortedKeys = Object.keys(payload).sort();
    const sortedPayload: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      sortedPayload[key] = payload[key];
    }
    
    const stringifiedPayload = JSON.stringify(sortedPayload);

    const hmac = crypto.createHmac('sha512', nowPaymentsIpnSecret);
    hmac.update(stringifiedPayload);
    const expectedSignature = hmac.digest('hex');

    if (!safeEqualStrings(signature, expectedSignature)) {
      console.error("[NOWPayments] Invalid signature key");
      return res.status(403).json({ error: 'Invalid signature' });
    }

    const orderId = payload.order_id;
    const paymentStatus = payload.payment_status;

    if (!orderId || typeof orderId !== 'string') {
      return res.status(400).json({ error: "Missing order_id" });
    }

    // Extract user ID from orderId: NYX-PRO-<USER_ID>-<TIMESTAMP>
    const orderIdParts = orderId.split('-');
    if (orderIdParts.length < 4 || orderIdParts[0] !== 'NYX' || orderIdParts[1] !== 'PRO') {
       return res.status(400).json({ error: "Invalid order ID format" });
    }
    
    const userId = orderIdParts.slice(2, orderIdParts.length - 1).join('-');

    if (paymentStatus === 'finished') {
      // [AUDIT 2026-10-24] Idempotensi: NOWPayments mengulang IPN, dan tanda
      // tangannya tidak bertimestamp — body+sig yang sama tetap sah selamanya,
      // sehingga tanpa penanda satu pembayaran memperpanjang langganan setiap
      // kali dikirim ulang. SET NX atomik memastikan hanya kiriman pertama
      // yang menaikkan tier.
      const idempotencyKey = `${IPN_PROCESSED_PREFIX}${resolveWebhookPaymentKey(payload, orderId)}`;
      let reserved: string | null;
      try {
        reserved = await redisClient.set(idempotencyKey, new Date().toISOString(), {
          NX: true,
          EX: IPN_PROCESSED_TTL_SEC
        });
      } catch (error) {
        // Jangan menaikkan langganan tanpa penanda: 503 membuat NOWPayments
        // mencoba lagi setelah Redis pulih.
        console.error('[NOWPayments] Idempotency store unavailable:', error);
        return res.status(503).json({ error: 'SUBSCRIPTION_STORE_UNAVAILABLE' });
      }
      if (reserved === null) {
        console.log('[Subscription] IPN duplikat diabaikan (finished sudah diproses)');
        return res.status(200).json({ message: 'OK', duplicate: true });
      }
      reservedKey = idempotencyKey;

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { subscriptionExpiresAt: true }
      });
      if (!user) {
        // Akun sudah dihapus (dead-man's switch): tidak ada yang bisa dinaikkan,
        // dan 200 menghentikan retry NOWPayments untuk pesanan ini.
        console.warn('[Subscription] IPN untuk akun yang tidak ada — diabaikan');
        return res.status(200).json({ message: 'OK' });
      }

      // [AUDIT 2026-10-24] Periode baru mulai dari SISA langganan, bukan dari
      // "sekarang": pembayaran kedua tidak boleh menghapus hari yang tersisa.
      const expiresAt = nextSubscriptionExpiry(user.subscriptionExpiresAt, new Date());

      await prisma.user.update({
        where: { id: userId },
        data: { 
          subscriptionTier: SubscriptionTier.SUBSCRIBER,
          subscriptionExpiresAt: expiresAt
        }
      });
      // Pembayaran SUDAH tercatat. Mulai titik ini kegagalan apa pun tidak boleh
      // melepas penanda idempotensi.
      committed = true;

      // Emit real-time update — best-effort. Klien akan menyegarkan status dari
      // `GET /me` pada koneksi berikutnya, jadi kegagalan publish bukan alasan
      // menjawab 500 dan memicu retry pembayaran.
      try {
        await emitEventToUser(userId, 'subscription_updated', {
          tier: SubscriptionTier.SUBSCRIBER,
          expiresAt: expiresAt.toISOString()
        });
      } catch (error) {
        console.warn('[Subscription] Gagal publish subscription_updated:', error);
      }

      // Clear rate limit keys from Redis
      const key = `sandbox:msg:${userId}`;
      try {
        await redisClient.del(key);
      } catch (e) {
        console.error('[Redis] Failed to clear sandbox key', e);
      }

      console.log(`[Subscription] User ${identityTag(userId)} upgraded to SUBSCRIBER via NOWPayments`);
    } else {
      console.log(`[Subscription] Crypto payment status ${sanitizeForLog(paymentStatus)} for user ${identityTag(userId)}`);
    }

    res.status(200).json({ message: 'OK' });
  } catch (error) {
    // Lepas penanda HANYA bila update DB belum commit: kalau tidak, pembayaran
    // yang sudah dibayar tapi gagal tersimpan akan dianggap "sudah diproses"
    // selamanya oleh retry berikutnya. Sebaliknya, melepas setelah commit
    // membuat satu pembayaran memperpanjang langganan berkali-kali.
    if (reservedKey && !committed) await redisClient.del(reservedKey).catch(() => {});
    console.error('[NOWPayments Webhook Error]:', error);
    next(error); // Return 500
  }
});

export default router;
