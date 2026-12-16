// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export const playHaptic = (pattern: number | number[] = 50) => {
  if (typeof window !== 'undefined' && navigator.vibrate) {
    try {
      navigator.vibrate(pattern);
    } catch (_e) {
    }
  }
};

export const playSound = (type: 'send' | 'receive' | 'delete') => {
  if (typeof window === 'undefined') return;

  try {
    const audio = new Audio(`/sounds/${type}.mp3`);
    audio.volume = 0.4;
    
    const playPromise = audio.play();
    
    if (playPromise !== undefined) {
      playPromise.catch((_error) => {
      });
    }
  } catch (e) {
    console.error("Failed to initialize audio:", e);
  }
};

export const triggerSendFeedback = () => {
  playHaptic(30);
  playSound('send');
};

export const triggerReceiveFeedback = () => {
  playHaptic([30, 50, 30]);
  playSound('receive');
};

export function captureAndLog(error: unknown, context?: string): void {
  if (context) {
    console.error(`[${context}]`, error);
  } else {
    console.error(error);
  }
}
