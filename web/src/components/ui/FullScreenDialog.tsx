// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef } from 'react';
import React from 'react';

interface FullScreenDialogProps {
  modal?: boolean;
  onClose?: () => void;
  closeOnBackdrop?: boolean;
  label: string;
  className?: string;
  onClick?: React.MouseEventHandler<HTMLDialogElement>;
  children: React.ReactNode;
}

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
  // Modality can change without unmounting, so a minimized call keeps its MediaStream alive.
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
      // An unhandled cancel would close the element while the parent still believes it is open.
      onCancel={(event) => {
        event.preventDefault();
        if (onClose) onClose();
      }}
    >
      {children}
    </dialog>
  );
}
