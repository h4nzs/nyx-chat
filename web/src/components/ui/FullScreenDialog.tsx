import { useEffect, useRef } from 'react';
import React from 'react';

interface FullScreenDialogProps {
  /** Dialogs that sit over the whole app use showModal(); PiP windows use show(). */
  modal?: boolean;
  onClose?: () => void;
  /**
   * Cross-browser `closedby`. Full-screen surfaces usually own their backdrop
   * clicks, so this defaults to false.
   */
  closeOnBackdrop?: boolean;
  label: string;
  className?: string;
  onClick?: React.MouseEventHandler<HTMLDialogElement>;
  children: React.ReactNode;
}

/**
 * Native full-viewport dialog for surfaces that did not fit ModalBase's
 * header/content layout (media viewer, call screen, croppers).
 *
 * Native modal state supplies inert background, focus containment, Escape and
 * focus return. Do not add role="dialog", aria-modal or a manual focus trap.
 */
export default function FullScreenDialog({
  modal = true,
  onClose,
  closeOnBackdrop = false,
  label,
  className = '',
  onClick,
  children,
}: FullScreenDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const modeRef = useRef(modal);
  const ignoreCloseRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousMode = modeRef.current;
    modeRef.current = modal;

    if (!dialog.open) {
      if (modal && typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else if (typeof dialog.show === 'function') {
        dialog.show();
      } else {
        dialog.setAttribute('open', '');
      }
    } else if (previousMode !== modal) {
      // Switch modality without unmounting the surface: a call must keep its
      // MediaStream elements alive when the user minimizes the window.
      ignoreCloseRef.current = true;
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');

      if (modal && typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else if (typeof dialog.show === 'function') {
        dialog.show();
      } else {
        dialog.setAttribute('open', '');
      }
      setTimeout(() => { ignoreCloseRef.current = false; }, 0);
    }
  }, [modal]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      if (!ignoreCloseRef.current) onClose?.();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      aria-label={label}
      {...({ closedby: onClose ? (closeOnBackdrop ? 'any' : 'closerequest') : 'none' } as Record<string, string>)}
      className={`nyx-overlay ${className}`}
      onClick={onClick}
      onCancel={(event) => {
        // Keep React as the owner of unmounting; an unhandled cancel would
        // close the element while the parent still believes it is open.
        event.preventDefault();
        if (onClose) onClose();
      }}
    >
      {children}
    </dialog>
  );
}
