import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ModalBase from '../ModalBase';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(() => {
  // jsdom does not implement the top-layer methods. The component only needs
  // the open flag for these assertions; real browsers provide the rest.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
});

describe('ModalBase (native dialog)', () => {
  it('membuka dialog native saat isOpen true', () => {
    render(
      <ModalBase isOpen onClose={() => {}} title="Test">
        <p>isi</p>
      </ModalBase>
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.tagName).toBe('DIALOG');
    expect((dialog as HTMLDialogElement).open).toBe(true);
  });

  it('meneruskan cancel (Escape) ke onClose tanpa menutup sendiri', () => {
    const onClose = vi.fn();
    render(
      <ModalBase isOpen onClose={onClose} title="Test">
        <p>isi</p>
      </ModalBase>
    );

    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect((dialog as HTMLDialogElement).open).toBe(true);
  });

  it('menutup lewat tombol close', () => {
    const onClose = vi.fn();
    render(
      <ModalBase isOpen onClose={onClose} title="Test">
        <p>isi</p>
      </ModalBase>
    );

    fireEvent.click(screen.getByRole('button', { name: 'actions.close_modal' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
