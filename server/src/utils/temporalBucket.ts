// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

export const DEVICE_ACTIVITY_BUCKET_MS = 15 * 60 * 1000;

export const DAY_BUCKET_MS = 24 * 60 * 60 * 1000;

export function truncateToBucket(date: Date, bucketMs: number): Date {
  return new Date(Math.floor(date.getTime() / bucketMs) * bucketMs);
}

export function deviceActivityBucket(now: Date = new Date()): Date {
  return truncateToBucket(now, DEVICE_ACTIVITY_BUCKET_MS);
}

export function dayBucket(now: Date = new Date()): Date {
  return truncateToBucket(now, DAY_BUCKET_MS);
}

// expiresAt must derive from the same coarse time, or it leaks precise createdAt.
export const MESSAGE_TIME_BUCKET_MS = 15 * 60 * 1000;

export function messageTimeBucket(now: Date = new Date()): Date {
  return truncateToBucket(now, MESSAGE_TIME_BUCKET_MS);
}
