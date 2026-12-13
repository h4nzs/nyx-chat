// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export interface OrderableMessage {
  seq?: number;
  sentAt?: number;
  createdAt?: string | Date;
  optimistic?: boolean;
  tempId?: number;
  id?: string;
}

const PENDING_RANK = Number.MAX_SAFE_INTEGER;

// A bubble with no server seq yet sorts after everything that has one.
export function isPendingMessage(m: OrderableMessage): boolean {
  if (m.optimistic === true) return true;
  if (typeof m.tempId === 'number') return true;
  return typeof m.id === 'string' && m.id.startsWith('temp_');
}

function orderRank(m: OrderableMessage): number {
  if (typeof m.seq === 'number' && m.seq > 0) return m.seq;
  return isPendingMessage(m) ? PENDING_RANK : 0;
}

function messageTimeMs(m: OrderableMessage): number {
  if (typeof m.sentAt === 'number' && Number.isFinite(m.sentAt)) return m.sentAt;
  const t = m.createdAt ? new Date(m.createdAt).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

export function olderPageCursor(oldest?: OrderableMessage): string | null {
  if (!oldest) return null;
  if (typeof oldest.seq === 'number' && oldest.seq > 0) return String(oldest.seq);
  const created = oldest.createdAt;
  if (typeof created === 'string' && created.length > 0) return created;
  if (created instanceof Date && Number.isFinite(created.getTime())) return created.toISOString();
  return null;
}

export function compareMessagesByOrder(a: OrderableMessage, b: OrderableMessage): number {
  const ra = orderRank(a);
  const rb = orderRank(b);
  if (ra !== rb) return ra - rb;
  return messageTimeMs(a) - messageTimeMs(b);
}
