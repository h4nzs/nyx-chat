// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { useSystemStore } from '../store/systemStore';

export const KT_UNAVAILABLE_ALERT = 'kt_unavailable';
const MESSAGE =
  'Key Transparency is unavailable. New contact keys are not being checked against the public log.';

const isDisabled = (error: unknown): boolean => {
  const details = (error as { details?: { error?: unknown } } | null)?.details;
  return details?.error === 'KT_QUERY_DISABLED';
};

const dismissedToday = (): boolean => {
  try {
    return localStorage.getItem(`nyx_dismissed_${KT_UNAVAILABLE_ALERT}`) === new Date().toDateString();
  } catch {
    return false;
  }
};

export function reportKtUnavailable(error?: unknown): void {
  if (isDisabled(error) || dismissedToday()) return;
  const state = useSystemStore.getState();
  if (state.banner.active && state.banner.alertType !== KT_UNAVAILABLE_ALERT) return;
  if (state.banner.alertType === KT_UNAVAILABLE_ALERT) return;
  state.setBanner({
    active: true,
    message: MESSAGE,
    type: 'warning',
    alertType: KT_UNAVAILABLE_ALERT,
  });
}

export function reportKtAvailable(): void {
  const state = useSystemStore.getState();
  if (state.banner.alertType !== KT_UNAVAILABLE_ALERT) return;
  state.setBanner({ active: false, message: '', type: 'info' });
}
