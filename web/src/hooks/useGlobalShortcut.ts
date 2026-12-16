// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect } from 'react';

export function useGlobalShortcut(keyCombo: string[], callback: () => void) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const requiredKeys = keyCombo.map(k => k.toLowerCase());
      const lastKey = requiredKeys.pop();

      if (!lastKey || !e.key) {
        return;
      }

      if (e.key.toLowerCase() !== lastKey) {
        return;
      }

      const requiredCtrl = requiredKeys.includes('control');
      const requiredAlt = requiredKeys.includes('alt');
      const requiredShift = requiredKeys.includes('shift');
      const requiredMeta = requiredKeys.includes('meta');

      if (
        e.ctrlKey === requiredCtrl &&
        e.altKey === requiredAlt &&
        e.shiftKey === requiredShift &&
        e.metaKey === requiredMeta
      ) {
        e.preventDefault();
        callback();
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [keyCombo, callback]);
}
