// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import i18n from '../i18n';
import { useSystemStore } from '../store/systemStore';
import { isSandboxLimit } from './apiErrorText';

export const SANDBOX_BANNER_ALERT_TYPE = 'sandbox_limit';

export function reportSandboxLimit(error?: unknown): boolean {
  if (error !== undefined && !isSandboxLimit(error)) return false;

  useSystemStore.getState().setBanner({
    active: true,
    type: 'warning',
    alertType: SANDBOX_BANNER_ALERT_TYPE,
    message: i18n.t('errors:sandbox_banner_message'),
    actionText: i18n.t('errors:sandbox_banner_action'),
    actionLink: '/settings',
  });
  return true;
}
