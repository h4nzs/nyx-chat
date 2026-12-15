// Copyright (c) 2026 [han]. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FullScreenDialog from '../FullScreenDialog';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.show = function show() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});

describe('FullScreenDialog (native dialog)', () => {
  it('membuka sebagai modal tanpa role/aria-modal manual', () => {
    render(
      <FullScreenDialog label="Media" onClose={() => {}}>
        <p>isi</p>
      </FullScreenDialog>
    );

    const dialog = screen.getByRole('dialog', { name: 'Media' });
    expect(dialog.tagName).toBe('DIALOG');
    expect((dialog as HTMLDialogElement).open).toBe(true);
    expect(dialog).not.toHaveAttribute('aria-modal');
  });

  it('memakai show() non-modal untuk PiP tanpa mengganti isi', () => {
    const { rerender } = render(
      <FullScreenDialog label="Panggilan" modal>
        <p data-testid="call-body">isi</p>
      </FullScreenDialog>
    );

    rerender(
      <FullScreenDialog label="Panggilan" modal={false}>
        <p data-testid="call-body">isi</p>
      </FullScreenDialog>
    );

    expect(screen.getByTestId('call-body')).toBeInTheDocument();
    expect((screen.getByRole('dialog') as HTMLDialogElement).open).toBe(true);
  });

  it('meneruskan Escape ke onClose', () => {
    const onClose = vi.fn();
    render(
      <FullScreenDialog label="Media" onClose={onClose}>
        <p>isi</p>
      </FullScreenDialog>
    );

    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
