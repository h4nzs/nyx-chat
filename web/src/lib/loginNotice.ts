// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface LoginNotice {
  key: string;
  detail: string | null;
}

export function loginNoticeFromSearch(search: string): LoginNotice | null {
  const params = new URLSearchParams(search);
  const reason = params.get('reason');
  if (reason === 'revoked') return { key: 'auth:messages.session_revoked', detail: null };
  if (reason === 'kicked') return { key: 'auth:messages.session_kicked', detail: null };
  if (reason === 'banned') return { key: 'auth:messages.account_banned', detail: params.get('msg') };
  return null;
}
