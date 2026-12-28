// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

const CHAT_PREFIXES = ['/chat', '/settings', '/profile', '/connect', '/u']

// Unknown paths stay in the public shell so a 404 never downloads the chat app.
export function isChatShellPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '') || '/'
  return CHAT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}
