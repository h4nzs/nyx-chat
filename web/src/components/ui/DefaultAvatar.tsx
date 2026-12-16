// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import React from 'react';
import { getUserColor } from '@utils/color';

interface DefaultAvatarProps {
  name?: string | null;
  id?: string;
  className?: string;
}

export default function DefaultAvatar({ name, id, className = "w-8 h-8 text-xs" }: DefaultAvatarProps) {
  const getInitials = (str: string) => {
    const cleanName = str.trim();
    if (!cleanName) return '?';
    
    const words = cleanName.split(' ');
    if (words.length >= 2) {
      return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? '')).toUpperCase();
    }
    return cleanName.substring(0, 2).toUpperCase();
  };

  const initials = getInitials(name || 'User');
  
  const bgColor = getUserColor(id || name || 'default');

  // Luminance, not fixed white: getUserColor spans light and dark, and white fails axe on light fills.
  const readableTextColor = (() => {
    const hex = bgColor.replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#ffffff';
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance =
      0.2126 * channel(parseInt(hex.slice(0, 2), 16)) +
      0.7152 * channel(parseInt(hex.slice(2, 4), 16)) +
      0.0722 * channel(parseInt(hex.slice(4, 6), 16));
    return luminance > 0.179 ? '#000000' : '#ffffff';
  })();

  return (
    <div 
      className={`flex items-center justify-center rounded-full font-bold tracking-wider select-none flex-shrink-0 ${className}`}
      style={{ backgroundColor: bgColor, color: readableTextColor }}
    >
      {initials}
    </div>
  );
}
