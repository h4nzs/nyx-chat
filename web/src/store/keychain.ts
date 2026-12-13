import { create } from 'zustand';

interface KeychainState {
  lastUpdated: number;
  keysUpdated: () => void;
}

export const useKeychainStore = create<KeychainState>((set) => ({
  lastUpdated: Date.now(),
  keysUpdated: () => set({ lastUpdated: Date.now() }),
}));
