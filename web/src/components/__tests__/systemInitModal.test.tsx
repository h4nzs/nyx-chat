import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SystemInitModal from '../SystemInitModal';
import { useAuthStore, type User } from '@store/auth';

beforeAll(() => {
  // jsdom tidak punya metode top-layer; komponen hanya butuh flag `open`.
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

  it('membuka dialog izin untuk user biasa di rute dalam aplikasi', () => {
    useAuthStore.setState({ user: makeUser({}) });
    renderAt('/chat');

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('tidak pernah menutupi percakapan burner di /drop', () => {
    // Regresi: dialog izin adalah `<dialog>` native, jadi membukanya di halaman
    // burner membuat seluruh halaman inert dan composer guest tidak bisa
    // difokuskan — pesan tamu tidak pernah terkirim.
    useAuthStore.setState({ user: makeUser({}) });
    renderAt('/drop/#burner_abc:host:device:pq:classic:2');

    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tidak muncul untuk identitas guest walau rutenya bukan /drop', () => {
    useAuthStore.setState({ user: makeUser({ id: 'guest_123' as User['id'], role: 'GUEST' }) });
    renderAt('/chat');

    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
