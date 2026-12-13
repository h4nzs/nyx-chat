// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const COVER_LAMBDA_PER_MIN = 0.5;
export const COVER_LAMBDA_MIN = 0.2;
export const COVER_LAMBDA_MAX = 2.0;
export const COVER_MIN_INTERVAL_MS = 10_000;
export const COVER_MAX_INTERVAL_MS = 15 * 60_000;

export function samplePoissonInterval(lambdaPerMin: number, rng: () => number = Math.random): number {
  const u = rng();
  if (u <= 0) return COVER_MAX_INTERVAL_MS;
  const ratePerMs = lambdaPerMin / 60_000;
  const raw = -Math.log(u) / ratePerMs;
  return Math.min(COVER_MAX_INTERVAL_MS, Math.max(COVER_MIN_INTERVAL_MS, raw));
}

const recentSendTimestamps: number[] = [];
const CHAT_MESSAGE_LIMIT_PER_MIN = 118;

const realSendsByConversation = new Map<string, number[]>();

function pruneConversationSends(list: number[], now: number): number[] {
  const cutoff = now - 60_000;
  let first = 0;
  while (first < list.length && (list[first] ?? Infinity) < cutoff) first += 1;
  return first === 0 ? list : list.slice(first);
}

export function notifyRealSend(now: number = Date.now(), conversationId?: string): void {
  recentSendTimestamps.push(now);
  pruneRecentSends(now);
  if (conversationId) {
    const list = pruneConversationSends(realSendsByConversation.get(conversationId) ?? [], now);
    list.push(now);
    realSendsByConversation.set(conversationId, list);
    if (realSendsByConversation.size > 64) {
      const oldest = realSendsByConversation.keys().next().value;
      if (oldest !== undefined) realSendsByConversation.delete(oldest);
    }
  }
}

export function realSendRatePerMin(conversationId: string, now: number = Date.now()): number {
  const list = realSendsByConversation.get(conversationId);
  if (!list || list.length === 0) return 0;
  const pruned = pruneConversationSends(list, now);
  realSendsByConversation.set(conversationId, pruned);
  return pruned.length;
}

export function adaptiveCoverLambda(
  realPerMin: number,
  base: number = COVER_LAMBDA_PER_MIN,
): number {
  if (!Number.isFinite(realPerMin) || realPerMin <= 0) return base;
  const blended = Math.max(base, realPerMin * 0.5);
  return Math.min(COVER_LAMBDA_MAX, Math.max(COVER_LAMBDA_MIN, blended));
}

function pruneRecentSends(now: number): void {
  const cutoff = now - 60_000;
  while (recentSendTimestamps.length > 0 && (recentSendTimestamps[0] ?? Infinity) < cutoff) {
    recentSendTimestamps.shift();
  }
}

export function coverShouldYield(now: number = Date.now()): boolean {
  pruneRecentSends(now);
  return recentSendTimestamps.length >= CHAT_MESSAGE_LIMIT_PER_MIN - 2;
}

export const BURNER_CONVERSATION_PREFIX = 'burner_';

export function isBurnerConversation(conversationId: string): boolean {
  return conversationId.startsWith(BURNER_CONVERSATION_PREFIX);
}

export function coverTargetAllowed(input: {
  conversationId: string;
  isGroup: boolean;
  hasHistory: boolean;
}): boolean {
  if (isBurnerConversation(input.conversationId)) return true;
  if (input.isGroup) return true;
  return input.hasHistory;
}

export function collectCoverArmedIds(
  maximumGroups: Iterable<string>,
  conversations: Iterable<{ id: string }>,
): string[] {
  const ids: string[] = [];
  for (const id of maximumGroups) {
    if (!ids.includes(id)) ids.push(id);
  }
  for (const conv of conversations) {
    if (typeof conv.id === 'string' && isBurnerConversation(conv.id) && !ids.includes(conv.id)) {
      ids.push(conv.id);
    }
  }
  return ids;
}

export function isCoverPayload(content: string): boolean {
  if (typeof content !== 'string' || !content.startsWith('{')) return false;
  try {
    return (JSON.parse(content) as { type?: unknown }).type === 'COVER';
  } catch {
    return false;
  }
}

export function _resetCoverTrafficStateForTests(): void {
  recentSendTimestamps.length = 0;
  realSendsByConversation.clear();
}

export interface CoverTrafficPreferences {
  masterEnabled: boolean;
  maximumGroups: Set<string>;
  now?: () => number;
  isVisible?: () => boolean;
  isTransportConnected?: () => boolean;
  onSendCover?: (conversationId: string) => void;
  lambdaFor?: (conversationId: string, now: number) => number;
  budget?: CoverBudget;
  envelopeBytes?: number;
}

export const COVER_BUDGET_STORAGE_KEY = 'nyx_cover_budget_v1';
export const COVER_DAILY_BUDGET_BYTES = 25 * 1024 * 1024;

export interface CoverBudgetSnapshot {
  day: string;
  used: Record<string, number>;
}

function budgetDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function readBudget(storage: Pick<Storage, 'getItem'> | null, now: number): CoverBudgetSnapshot {
  const empty: CoverBudgetSnapshot = { day: budgetDay(now), used: {} };
  if (!storage) return empty;
  try {
    const raw = storage.getItem(COVER_BUDGET_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return empty;
    const { day, used } = parsed as { day?: unknown; used?: unknown };
    if (typeof day !== 'string' || day !== budgetDay(now)) return empty;
    if (!used || typeof used !== 'object' || Array.isArray(used)) return empty;
    const clean: Record<string, number> = {};
    for (const [id, value] of Object.entries(used as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) clean[id] = value;
    }
    return { day, used: clean };
  } catch {
    return empty;
  }
}

export class CoverBudget {
  private snapshot: CoverBudgetSnapshot;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly now: () => number;
  private readonly dailyBytes: number;

  constructor(options: {
    storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
    now?: () => number;
    dailyBytes?: number;
  } = {}) {
    this.storage = options.storage ?? defaultStorage();
    this.now = options.now ?? Date.now;
    this.dailyBytes = options.dailyBytes ?? COVER_DAILY_BUDGET_BYTES;
    this.snapshot = readBudget(this.storage, this.now());
  }

  usedToday(conversationId: string): number {
    this.rolloverIfNeeded();
    return this.snapshot.used[conversationId] ?? 0;
  }

  remaining(conversationId: string): number {
    return Math.max(0, this.dailyBytes - this.usedToday(conversationId));
  }

  canSend(conversationId: string, bytes: number = 8192): boolean {
    return this.remaining(conversationId) >= bytes;
  }

  record(conversationId: string, bytes: number = 8192): void {
    this.rolloverIfNeeded();
    this.snapshot.used[conversationId] = (this.snapshot.used[conversationId] ?? 0) + bytes;
    this.persist();
  }

  private rolloverIfNeeded(): void {
    const today = budgetDay(this.now());
    if (this.snapshot.day !== today) {
      this.snapshot = { day: today, used: {} };
      this.persist();
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(COVER_BUDGET_STORAGE_KEY, JSON.stringify(this.snapshot));
    } catch {
    }
  }
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export class CoverTrafficScheduler {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly prefs: Required<Omit<CoverTrafficPreferences, 'maximumGroups' | 'masterEnabled'>> &
    Pick<CoverTrafficPreferences, 'maximumGroups' | 'masterEnabled'>;

  constructor(prefs: CoverTrafficPreferences) {
    const now = prefs.now ?? Date.now;
    this.prefs = {
      now,
      isVisible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
      isTransportConnected: () => false,
      onSendCover: () => {},
      lambdaFor: (conversationId, at) => adaptiveCoverLambda(realSendRatePerMin(conversationId, at)),
      budget: new CoverBudget({ now }),
      envelopeBytes: 8192,
      ...prefs,
    };
  }

  updatePreferences(partial: Partial<CoverTrafficPreferences>): void {
    Object.assign(this.prefs, partial);
    if (this.prefs.masterEnabled === false) this.stopAll();
  }

  start(conversationId: string): void {
    if (this.timers.has(conversationId)) return;
    this.scheduleNext(conversationId);
  }

  stop(conversationId: string): void {
    const t = this.timers.get(conversationId);
    if (t) {
      clearTimeout(t);
      this.timers.delete(conversationId);
    }
  }

  stopAll(): void {
    for (const id of Array.from(this.timers.keys())) this.stop(id);
  }

  sync(conversationIds: Iterable<string>): void {
    const wanted = new Set(conversationIds);
    for (const id of Array.from(this.timers.keys())) {
      if (!wanted.has(id)) this.stop(id);
    }
    if (this.prefs.masterEnabled) {
      for (const id of wanted) this.start(id);
    }
  }

  private scheduleNext(conversationId: string): void {
    const lambda = this.prefs.lambdaFor(conversationId, this.prefs.now());
    const interval = samplePoissonInterval(lambda);
    const t = setTimeout(() => {
      this.timers.delete(conversationId);
      this.fireIfEligible(conversationId);
      if (this.isOptedIn(conversationId)) this.scheduleNext(conversationId);
    }, interval);
    this.timers.set(conversationId, t);
  }

  private isOptedIn(conversationId: string): boolean {
    if (this.prefs.masterEnabled !== true) return false;
    if (isBurnerConversation(conversationId)) return true;
    return this.prefs.maximumGroups.has(conversationId);
  }

  private fireIfEligible(conversationId: string): void {
    if (!this.isOptedIn(conversationId)) return;
    if (!this.prefs.isVisible() || !this.prefs.isTransportConnected()) return;
    if (coverShouldYield(this.prefs.now())) return;
    const envelopeBytes = this.prefs.envelopeBytes;
    if (this.prefs.budget && !this.prefs.budget.canSend(conversationId, envelopeBytes)) return;
    this.prefs.onSendCover(conversationId);
    this.prefs.budget?.record(conversationId, envelopeBytes);
  }
}

export function makeCoverContent(): string {
  return JSON.stringify({ type: 'COVER', ts: Date.now() });
}

export function estimateDailyCoverBytes(lambdaPerMin: number = COVER_LAMBDA_PER_MIN, envelopeBytes: number = 8192): number {
  return Math.round(lambdaPerMin * 60 * 24 * envelopeBytes);
}

let globalScheduler: CoverTrafficScheduler | null = null;

export function getCoverScheduler(onSendCover?: (conversationId: string) => void): CoverTrafficScheduler {
  if (!globalScheduler) {
    globalScheduler = new CoverTrafficScheduler({
      masterEnabled: true,
      maximumGroups: new Set<string>(),
      isTransportConnected: () => {
        try {
          const store = (globalThis as { __nyx_connection_probe?: () => string }).__nyx_connection_probe;
          return store ? store() === 'connected' : false;
        } catch {
          return false;
        }
      },
      onSendCover: onSendCover ?? (() => {}),
    });
  } else if (onSendCover) {
    globalScheduler.updatePreferences({ onSendCover });
  }
  return globalScheduler;
}
