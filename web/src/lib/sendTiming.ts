// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

export const MAXIMUM_SEND_JITTER_MIN_MS = 200;
export const MAXIMUM_SEND_JITTER_MAX_MS = 800;

export function planSendDelay(rng: () => number = Math.random): number {
  const unit = Math.min(1, Math.max(0, rng()));
  return Math.round(
    MAXIMUM_SEND_JITTER_MIN_MS + unit * (MAXIMUM_SEND_JITTER_MAX_MS - MAXIMUM_SEND_JITTER_MIN_MS),
  );
}

interface WindowState {
  waiters: (() => void)[];
  timer: ReturnType<typeof setTimeout>;
}

export class MaximumSendGate {
  private windows = new Map<string, WindowState>();

  delay(conversationId: string, rng: () => number = Math.random): Promise<void> {
    return new Promise((resolve) => {
      const existing = this.windows.get(conversationId);
      if (existing) {
        existing.waiters.push(resolve);
        return;
      }
      const state: WindowState = {
        waiters: [resolve],
        timer: setTimeout(() => {
          this.windows.delete(conversationId);
          for (const waiter of state.waiters) waiter();
        }, planSendDelay(rng)),
      };
      this.windows.set(conversationId, state);
    });
  }

  pending(conversationId: string): number {
    return this.windows.get(conversationId)?.waiters.length ?? 0;
  }

  flushAll(): void {
    for (const [conversationId, state] of Array.from(this.windows.entries())) {
      clearTimeout(state.timer);
      this.windows.delete(conversationId);
      for (const waiter of state.waiters) waiter();
    }
  }
}

const gate = new MaximumSendGate();

export function isMaximumSendConversation(
  conversationId: string,
  maximumGroups: readonly string[],
): boolean {
  return conversationId.startsWith('burner_') || maximumGroups.includes(conversationId);
}

export async function applyMaximumSendDelay(
  conversationId: string,
  options: { silent?: boolean; maximumGroups?: readonly string[] } = {},
): Promise<void> {
  if (options.silent) return;
  try {
    const groups = options.maximumGroups ?? await loadMaximumGroups();
    if (!isMaximumSendConversation(conversationId, groups)) return;
    await gate.delay(conversationId);
  } catch {
  }
}

async function loadMaximumGroups(): Promise<readonly string[]> {
  const { useSettingsStore } = await import('@store/settings');
  const state = useSettingsStore.getState();
  if (!state.coverTrafficMasterEnabled) return [];
  return state.coverTrafficMaximumGroups;
}

export function _resetSendTimingForTests(): void {
  gate.flushAll();
}
