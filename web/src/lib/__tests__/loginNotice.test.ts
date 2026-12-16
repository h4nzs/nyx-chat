// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';

import { loginNoticeFromSearch } from '../loginNotice';

describe('loginNoticeFromSearch', () => {
  it('revoked → session revoked message without detail', () => {
    expect(loginNoticeFromSearch('?reason=revoked')).toEqual({
      key: 'auth:messages.session_revoked',
      detail: null,
    });
  });

  it('kicked → disconnected because of a login elsewhere', () => {
    expect(loginNoticeFromSearch('?reason=kicked')).toEqual({
      key: 'auth:messages.session_kicked',
      detail: null,
    });
  });

  it('banned → block message + reason details from the server', () => {
    expect(loginNoticeFromSearch('?reason=banned&msg=Spam%20berulang')).toEqual({
      key: 'auth:messages.account_banned',
      detail: 'Spam berulang',
    });
    expect(loginNoticeFromSearch('?reason=banned')).toEqual({
      key: 'auth:messages.account_banned',
      detail: null,
    });
  });

  it('no reason / unknown reason → no banner', () => {
    expect(loginNoticeFromSearch('')).toBeNull();
    expect(loginNoticeFromSearch('?foo=bar')).toBeNull();
    expect(loginNoticeFromSearch('?reason=expired')).toBeNull();
  });
});
