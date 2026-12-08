import { useEffect, useId, useRef } from 'react';
import { FiX } from 'react-icons/fi';
import React from 'react';
import { useTranslation } from 'react-i18next';

interface ModalBaseProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** Penanda stabil untuk E2E; jangan dipakai untuk styling. */
  testId?: string;
}

const ModalBase: React.FC<ModalBaseProps> = ({ isOpen, onClose, title, children, footer, testId }) => {
  const { t } = useTranslation('common');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    } else if (!isOpen && dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [isOpen]);

  // `closedby="any"` menutup dialog native saat backdrop diklik, tetapi state
  // React tetap harus ikut turun; tanpa listener ini parent mengira modal masih
  // terbuka. Fallback pointerdown/up dipakai hanya di browser yang belum punya
  // `closedBy` (Safari), dan sengaja mengecek koordinat: klik pada padding
  // dialog bukan klik backdrop.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleNativeClose = () => {
      if (isOpen) onClose();
    };
    dialog.addEventListener('close', handleNativeClose);

    const supportsClosedBy = 'closedBy' in HTMLDialogElement.prototype;
    let pressedOutside = false;
    const outside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    const onPointerDown = (event: PointerEvent) => { pressedOutside = outside(event); };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && outside(event)) onClose();
    };
    if (!supportsClosedBy) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }

    return () => {
      dialog.removeEventListener('close', handleNativeClose);
      if (!supportsClosedBy) {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      }
    };
  }, [isOpen, onClose]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid={testId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="nyx-modal m-auto w-[calc(100%_-_2rem)] max-w-md max-h-[90vh] overflow-hidden rounded-2xl border border-black/10 bg-bg-main p-0 text-text-primary shadow-neu-flat-light dark:border-white/10 dark:shadow-neu-flat-dark"
      onCancel={(event) => {
        // Dialog tetap dikendalikan state React: jangan biarkan browser menutup
        // sendiri lalu state isOpen tertinggal true.
        event.preventDefault();
        onClose();
      }}
    >
      <div className="flex max-h-[90vh] flex-col">
        <div className="flex flex-shrink-0 items-center justify-between border-b border-black/5 bg-bg-main px-6 py-4 dark:border-white/5">
          <div className="flex items-center gap-3">
            <div className="h-4 w-1.5 rounded-full bg-accent shadow-neu-icon" />
            {/* h2: the page keeps its own h1; a dialog title must not create a second top-level heading. */}
            <h2 id={titleId} className="text-sm font-black uppercase tracking-widest text-text-primary">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('actions.close_modal', 'Close modal')}
            className="group rounded-full p-2 text-text-secondary shadow-neu-flat transition-all duration-200 hover:text-red-500 active:shadow-neu-pressed dark:shadow-neu-flat-dark dark:active:shadow-neu-pressed-dark"
          >
            <FiX size={18} className="transition-transform duration-200 group-hover:rotate-90" />
          </button>
        </div>

        <div className="scrollbar-hide flex-grow overflow-y-auto p-6">
          {children}
        </div>

        {footer && (
          <div className="flex flex-shrink-0 justify-end gap-4 border-t border-black/5 bg-bg-main px-6 py-4 dark:border-white/5">
            {footer}
          </div>
        )}
      </div>
    </dialog>
  );
};

export default ModalBase;
