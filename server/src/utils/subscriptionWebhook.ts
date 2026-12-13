// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Idempotency key per payment: a replayed IPN must not extend the subscription twice.

export const SUBSCRIPTION_PERIOD_DAYS = 30;

export function resolveWebhookPaymentKey (
  payload: Record<string, unknown>,
  fallbackOrderId: string
): string {
  for (const candidate of [payload.payment_id, payload.order_id, fallbackOrderId]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return fallbackOrderId;
}

// The new period starts from max(now, expiry), so no paid day is lost.
export function nextSubscriptionExpiry (
  current: Date | null,
  now: Date,
  days: number = SUBSCRIPTION_PERIOD_DAYS
): Date {
  const base = current && current.getTime() > now.getTime() ? current : now;
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}
