// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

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
