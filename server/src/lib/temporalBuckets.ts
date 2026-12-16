// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  DAY_BUCKET_MS,
  DEVICE_ACTIVITY_BUCKET_MS,
  truncateToBucket,
} from '../utils/temporalBucket.js';

export interface TemporalField {
  field: string;
  bucketMs: number;
  fillOnCreate?: boolean;
  touchOnUpdate?: boolean;
}

const ACTIVITY: Omit<TemporalField, 'field'> = {
  bucketMs: DEVICE_ACTIVITY_BUCKET_MS,
  fillOnCreate: true,
};

const TOUCHED: Omit<TemporalField, 'field'> = {
  bucketMs: DEVICE_ACTIVITY_BUCKET_MS,
  fillOnCreate: true,
  touchOnUpdate: true,
};

const EVENT: Omit<TemporalField, 'field'> = { bucketMs: DEVICE_ACTIVITY_BUCKET_MS };

export const TEMPORAL_BUCKETS: Record<string, TemporalField[]> = {
  User: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'updatedAt', ...TOUCHED },
    { field: 'bannedAt', ...EVENT },
    { field: 'lastActiveDay', ...ACTIVITY, bucketMs: DAY_BUCKET_MS },
    // Deletion marker: only present/absent matters, so no precision is needed.
    { field: 'deletionStartedAt', ...EVENT },
  ],
  Device: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'lastActiveAt', ...ACTIVITY },
  ],
  RefreshToken: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'lastUsedAt', ...TOUCHED },
    { field: 'revokedAt', ...EVENT },
  ],
  SessionKey: [{ field: 'createdAt', ...ACTIVITY }],
  PushSubscription: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'verifiedAt', ...EVENT },
  ],
  Conversation: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'updatedAt', ...TOUCHED },
  ],
  MessageRequest: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'updatedAt', ...TOUCHED },
  ],
  GroupState: [
    { field: 'groupTokenExpiresAt', ...EVENT },
    { field: 'epochRotatedAt', ...EVENT },
  ],
  UserHiddenConversation: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'expiresAt', ...EVENT },
  ],
  GroupMailboxItem: [
    { field: 'createdAt', ...ACTIVITY },
    { field: 'expiresAt', ...EVENT },
  ],
  BlockedUser: [{ field: 'createdAt', ...ACTIVITY }],
  UploadedObject: [{ field: 'createdAt', ...ACTIVITY }],
};

export const DERIVED_TIME_MODELS = ['Message', 'Story', 'ReceiptBatch'] as const;

export const TEMPORAL_EXCEPTIONS: Record<string, Record<string, string>> = {
  RefreshToken: {
    expiresAt: 'token expiry: must be exactly createdAt + TTL, otherwise the session expiry is inconsistent with the cookie',
  },
  SessionKey: {
    expiresAt: 'session key expiry: same as RefreshToken.expiresAt',
  },
  Conversation: {
    groupTokenExpiresAt: 'derived from the era rotation time + TTL; truncating it separates the TTL from rotation',
  },
  Report: {
    createdAt: 'report time is used by the operator to act on abuse; reporter/reported are stored sealed, so the precision does not identify a user',
    expiresAt: 'retention deadline = createdAt + REPORT_RETENTION_DAYS; the precision is not user activity',
  },
  DeletedAccount: {
    deletedAt: 'account deletion timestamp; only the blind index is stored',
    expiresAt: 'username reservation limit = deletion time + TTL; truncating it changes how long the block lasts',
  },
  UploadedObject: {
    deleteAt: 'per-object retention limit must equal the signed delete-at metadata from presign; truncating it changes the retention promise to users',
  },
};

type Mode = 'create' | 'update';

function bucketValue(value: unknown, bucketMs: number): unknown {
  if (value instanceof Date) return truncateToBucket(value, bucketMs);
  if (value && typeof value === 'object' && 'set' in value) {
    const inner = (value as { set: unknown }).set;
    if (inner instanceof Date) {
      return { ...(value as Record<string, unknown>), set: truncateToBucket(inner, bucketMs) };
    }
  }
  return value;
}

function bucketRecord(
  record: unknown,
  fields: TemporalField[],
  mode: Mode,
  now: Date
): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }
  const next = { ...(record as Record<string, unknown>) };
  for (const { field, bucketMs, fillOnCreate, touchOnUpdate } of fields) {
    const current = next[field];
    if (current !== undefined) {
      next[field] = bucketValue(current, bucketMs);
    } else if (mode === 'create' && fillOnCreate) {
      next[field] = truncateToBucket(now, bucketMs);
    } else if (mode === 'update' && touchOnUpdate) {
      next[field] = truncateToBucket(now, bucketMs);
    }
  }
  return next;
}

export function bucketTemporalArgs(
  model: string | undefined,
  operation: string,
  args: unknown,
  now: Date = new Date()
): unknown {
  if (!model) return args;
  const fields = TEMPORAL_BUCKETS[model];
  if (!fields || !args || typeof args !== 'object') return args;

  const input = args as Record<string, unknown>;
  const next = { ...input };

  switch (operation) {
    case 'create':
      next.data = bucketRecord(input.data, fields, 'create', now);
      break;
    case 'createMany':
      next.data = Array.isArray(input.data)
        ? input.data.map((row) => bucketRecord(row, fields, 'create', now))
        : bucketRecord(input.data, fields, 'create', now);
      break;
    case 'update':
    case 'updateMany':
      next.data = bucketRecord(input.data, fields, 'update', now);
      break;
    case 'upsert':
      next.create = bucketRecord(input.create, fields, 'create', now);
      next.update = bucketRecord(input.update, fields, 'update', now);
      break;
    default:
      return args;
  }

  return next;
}
