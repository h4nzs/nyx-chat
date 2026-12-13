// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const toastSuccess = vi.fn();
vi.mock('react-hot-toast', () => ({
  default: { success: (...a: unknown[]) => toastSuccess(...a), error: vi.fn() },
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
      const { children, initial, animate, exit, ...rest } = props;
      void initial; void animate; void exit;
      return React.createElement('div', rest as React.HTMLAttributes<HTMLDivElement>, children);
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('react-qr-code', () => ({
  default: ({ value }: { value: string }) =>
    React.createElement('div', { 'data-testid': 'share-qr', 'data-value': value }),
}));

vi.mock('@components/ui/DefaultAvatar', () => ({
  default: ({ name }: { name?: string }) => React.createElement('div', null, name),
}));

const authState: { user: Record<string, unknown> | null } = { user: null };
vi.mock('@store/auth', () => ({
  useAuthStore: (selector: (s: { user: Record<string, unknown> | null }) => unknown) => selector(authState),
}));

vi.mock('@hooks/useUserProfile', () => ({
  useUserProfile: () => ({ name: 'Han', avatarUrl: null, description: null }),
}));

import ShareProfileModal from '../ShareProfileModal';

const SHARE_ID = `s1_${'A'.repeat(43)}`;
const USER_ID = 'user-raw-id';

beforeEach(() => {
  vi.clearAllMocks();
  authState.user = {
    id: USER_ID,
    shareId: SHARE_ID,
    usernameHash: 'A'.repeat(43),
    encryptedProfile: 'ENCRYPTED-PROFILE-BLOB',
  };
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => undefined) },
    configurable: true,
  });
});

describe('ShareProfileModal — tautan berbagi WS-I', () => {
  it('QR memakai `/u/<hashId>` dan tidak lagi memuat userId / profil terenkripsi', () => {
    render(<ShareProfileModal onClose={() => {}} />);

    const qr = screen.getByTestId('share-qr');
    const value = qr.getAttribute('data-value') ?? '';

    expect(value).toBe(`${window.location.origin}/u/${SHARE_ID}`);
    expect(value).not.toContain(USER_ID);
    expect(value).not.toContain('ENCRYPTED-PROFILE-BLOB');
    expect(value).not.toMatch(/[?&]i=/);
    expect(value).not.toMatch(/[?&]p=/);
  });

  it('tombol salin menulis URL yang sama dengan QR (satu sumber kebenaran)', async () => {
    render(<ShareProfileModal onClose={() => {}} />);
    const qrValue = screen.getByTestId('share-qr').getAttribute('data-value');

    fireEvent.click(screen.getByText('common:actions.copy_link'));

    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(qrValue);
    expect(toastSuccess).toHaveBeenCalled();
  });

  it('usernameHash tak berbentuk sah → tidak merender QR yang menyesatkan', () => {
    authState.user = { id: USER_ID, shareId: 'rusak', encryptedProfile: null };
    const { container } = render(<ShareProfileModal onClose={() => {}} />);
    expect(screen.queryByTestId('share-qr')).toBeNull();
    expect(container.firstChild).toBeNull();
  });
});
