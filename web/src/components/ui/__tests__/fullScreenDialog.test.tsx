// Copyright (c) 2026 Dehan Amada. All rights reserved.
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
  it('opens as a modal without a manual role/aria-modal', () => {
    render(
      <FullScreenDialog label="Media" onClose={() => {}}>
        <p>content</p>
      </FullScreenDialog>
    );

    const dialog = screen.getByRole('dialog', { name: 'Media' });
    expect(dialog.tagName).toBe('DIALOG');
    expect((dialog as HTMLDialogElement).open).toBe(true);
    expect(dialog).not.toHaveAttribute('aria-modal');
  });

  it('uses non-modal show() for PiP without replacing the content', () => {
    const { rerender } = render(
      <FullScreenDialog label="Call" modal>
        <p data-testid="call-body">content</p>
      </FullScreenDialog>
    );

    rerender(
      <FullScreenDialog label="Call" modal={false}>
        <p data-testid="call-body">content</p>
      </FullScreenDialog>
    );

    expect(screen.getByTestId('call-body')).toBeInTheDocument();
    expect((screen.getByRole('dialog') as HTMLDialogElement).open).toBe(true);
  });

  it('forwards Escape to onClose', () => {
    const onClose = vi.fn();
    render(
      <FullScreenDialog label="Media" onClose={onClose}>
        <p>content</p>
      </FullScreenDialog>
    );

    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
