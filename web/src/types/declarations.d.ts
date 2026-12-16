// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

declare module 'libsodium-wrappers';
declare module 'libsodium-wrappers-sumo';

declare global {
  interface Window {
    currentReactionHandler?: (emoji: string) => void;
    webkitAudioContext?: typeof AudioContext;
  }
}

