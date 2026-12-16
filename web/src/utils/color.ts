// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const colorPalette = [
  '#FF6B6B',
  '#6B8EFF',
  '#6BFF8E',
  '#FFD16B',
  '#FF6BEB',
  '#6BFFEB',
  '#FFB86B',
  '#BE6BFF',
];

export function getUserColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = userId.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % colorPalette.length;
  return colorPalette[index] ?? colorPalette[0] ?? '#6366f1';
}
