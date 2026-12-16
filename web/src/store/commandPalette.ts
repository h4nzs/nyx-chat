// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand';
import React from 'react';

export interface Command {
  id: string;
  name: string;
  action: () => void;
  section?: string;
  icon?: React.ReactNode;
  keywords?: string;
}

interface CommandPaletteState {
  isOpen: boolean;
  commands: Command[];
  open: () => void;
  close: () => void;
  toggle: () => void;
  addCommands: (commands: Command[]) => void;
  removeCommands: (commandIds: string[]) => void;
}

export const useCommandPaletteStore = create<CommandPaletteState>((set, _get) => ({
  isOpen: false,
  commands: [],
  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
  toggle: () => set(state => ({ isOpen: !state.isOpen })),
  addCommands: (newCommands) => {
    set(state => {
      const commandMap = new Map(state.commands.map(c => [c.id, c]));
      newCommands.forEach(cmd => commandMap.set(cmd.id, cmd));
      return { commands: Array.from(commandMap.values()) };
    });
  },
  removeCommands: (commandIds) => {
    set(state => ({
      commands: state.commands.filter(c => !commandIds.includes(c.id)),
    }));
  },
}));
