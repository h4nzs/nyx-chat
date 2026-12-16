// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand';
import React from 'react';

export interface ContextMenuOption {
  label: string;
  icon?: React.ReactNode;
  onClick: () => void;
  destructive?: boolean;
}

export interface ContextMenuState {
  isOpen: boolean;
  x: number;
  y: number;
  options: ContextMenuOption[];
  reactions?: { emoji: string; onClick: () => void }[];
  closeMenu: () => void;
  openMenuAt: (
    x: number,
    y: number,
    options: ContextMenuOption[],
    reactions?: { emoji: string; onClick: () => void }[]
  ) => void;
  openMenu: (
    e: React.MouseEvent | React.TouchEvent | MouseEvent | TouchEvent,
    options: ContextMenuOption[],
    reactions?: { emoji: string; onClick: () => void }[]
  ) => void;
}

export const useContextMenuStore = create<ContextMenuState>((set, get) => ({
  isOpen: false,
  x: 0,
  y: 0,
  options: [],
  reactions: undefined,
  closeMenu: () => set({ isOpen: false }),
  openMenuAt: (x, y, options, reactions) => {
    set({ isOpen: true, x, y, options, reactions });
  },
  openMenu: (e, options, reactions) => {
    e.preventDefault();
    let clientX = 0;
    let clientY = 0;

    if ('clientX' in e) {
      clientX = e.clientX;
      clientY = e.clientY;
    } else if ('touches' in e && e.touches.length > 0) {
      const touch = e.touches[0];
      if (touch) {
        clientX = touch.clientX;
        clientY = touch.clientY;
      }
    }

    get().openMenuAt(clientX, clientY, options, reactions);
  },
}));
