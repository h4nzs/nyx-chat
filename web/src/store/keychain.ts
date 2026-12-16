// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { create } from 'zustand';

interface KeychainState {
  lastUpdated: number;
  keysUpdated: () => void;
}

export const useKeychainStore = create<KeychainState>((set) => ({
  lastUpdated: Date.now(),
  keysUpdated: () => set({ lastUpdated: Date.now() }),
}));
