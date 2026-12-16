// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import {beforeAll, beforeEach, describe, expect, it} from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SystemInitModal from '../SystemInitModal';
import { useAuthStore, type User } from '@store/auth';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});

const makeUser = (overrides: Partial<User>): User =>
  ({ id: 'user-1', role: 'USER', ...overrides }) as unknown as User;

function renderAt(pathname: string) {
  return render(
    <MemoryRouter initialEntries={[pathname]}>
      <SystemInitModal />
    </MemoryRouter>
  );
}

describe('SystemInitModal', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useAuthStore.setState({ user: null });
  });

  it('opens the permission dialog for a regular user on an in-app route', () => {
    useAuthStore.setState({ user: makeUser({}) });
    renderAt('/chat');

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('never covers a burner chat on /drop', () => {
    useAuthStore.setState({ user: makeUser({}) });
    renderAt('/drop/#burner_abc:host:device:pq:classic:2');

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not appear for a guest identity even when the route is not /drop', () => {
    useAuthStore.setState({ user: makeUser({ id: 'guest_123' as User['id'], role: 'GUEST' }) });
    renderAt('/chat');

    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
