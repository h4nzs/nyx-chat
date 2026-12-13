// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const LOCAL_TIME_BUCKET_MS = 15 * 60 * 1000;

export function orderBucketOf(value: string | Date | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const ms =
    typeof value === 'number'
      ? value
      : value instanceof Date
        ? value.getTime()
        : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / LOCAL_TIME_BUCKET_MS) * LOCAL_TIME_BUCKET_MS;
}
