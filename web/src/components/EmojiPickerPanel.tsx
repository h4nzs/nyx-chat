import EmojiPicker, { Theme, type EmojiClickData } from 'emoji-picker-react';

interface EmojiPickerPanelProps {
  dark: boolean;
  onPick: (emoji: string) => void;
  /** Panel reaksi lebih kecil dari composer dan tanpa pemilih warna kulit. */
  compact?: boolean;
  width?: number;
  height?: number;
}

/**
 * Pembungkus `emoji-picker-react` yang dimuat lazy.
 *
 * Library ini ~250 KB; kalau diimpor statis dari `MessageInput`/`ContextMenu`,
 * bundler menaruhnya di chunk yang ikut di-preload saat login. Dengan wrapper
 * terpisah, tipe `Theme`/`EmojiClickData` tetap dipakai di sini dan pemanggil
 * cukup menerima string emoji.
 */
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
