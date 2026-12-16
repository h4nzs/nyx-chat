// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ModalBase from '../ModalBase';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});

describe('ModalBase (native dialog)', () => {
  it('opens the native dialog when isOpen is true', () => {
    render(
      <ModalBase isOpen onClose={() => {}} title="Test">
        <p>content</p>
      </ModalBase>
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.tagName).toBe('DIALOG');
    expect((dialog as HTMLDialogElement).open).toBe(true);
  });

  it('forwards cancel (Escape) to onClose without closing itself', () => {
    const onClose = vi.fn();
    render(
      <ModalBase isOpen onClose={onClose} title="Test">
        <p>content</p>
      </ModalBase>
    );

    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect((dialog as HTMLDialogElement).open).toBe(true);
  });

  it('closes through the close button', () => {
    const onClose = vi.fn();
    render(
      <ModalBase isOpen onClose={onClose} title="Test">
        <p>content</p>
      </ModalBase>
    );

    fireEvent.click(screen.getByRole('button', { name: 'actions.close_modal' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
