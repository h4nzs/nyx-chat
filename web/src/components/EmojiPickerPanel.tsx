// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import EmojiPicker, { Theme, type EmojiClickData } from 'emoji-picker-react';

interface EmojiPickerPanelProps {
  dark: boolean;
  onPick: (emoji: string) => void;
  compact?: boolean;
  width?: number;
  height?: number;
}

export default function EmojiPickerPanel({
  dark,
  onPick,
  compact = false,
  width,
  height,
}: EmojiPickerPanelProps) {
  return (
    <EmojiPicker
      onEmojiClick={(data: EmojiClickData) => onPick(data.emoji)}
      autoFocusSearch={false}
      lazyLoadEmojis
      theme={dark ? Theme.DARK : Theme.LIGHT}
      {...(compact ? { skinTonesDisabled: true, width: width ?? 300, height: height ?? 400 } : {})}
    />
  );
}
