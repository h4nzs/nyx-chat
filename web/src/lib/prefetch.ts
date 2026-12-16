// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only


const HOT = [
  () => import('../components/ConfirmModal'),
  () => import('../components/ContextMenu'),
  () => import('../components/Lightbox'),
  () => import('../components/UserInfoModal'),
  () => import('../components/ChatInfoModal'),
  () => import('../components/SearchMessages'),
  () => import('../components/CommandPalette'),
];

const WARM = [
  () => import('../pages/SettingsPage'),
  () => import('../pages/ProfilePage'),
  () => import('../pages/KeyManagementPage'),
  () => import('../pages/SessionManagerPage'),
  () => import('../pages/ConnectPage'),
  () => import('../components/GroupInfoPanel'),
  () => import('../components/UserInfoPanel'),
  () => import('../components/PasswordPromptModal'),
  () => import('../components/CreateGroupChat'),
  () => import('../components/EditGroupInfoModal'),
  () => import('../components/StoryViewer'),
];

const UTILITIES = [
  () => import('../lib/opfsStorage'),
  () => import('../utils/blobCache'),
  () => import('../utils/safetyNumber'),
  () => import('dompurify'),
];

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function shouldPrefetch(): boolean {
  if (typeof navigator === 'undefined') return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return true;
  if (connection.saveData) return false;
  const type = connection.effectiveType;
  return type !== 'slow-2g' && type !== '2g';
}

let prefetched = false;

export function prefetchAppChunks(delayMs = 2000): void {
  if (prefetched) return;
  if (!shouldPrefetch()) return;
  prefetched = true;

  const all = [...HOT, ...WARM, ...UTILITIES];

  const step = (index: number) => {
    if (index >= all.length) return;
    const batch = all.slice(index, index + 3);
    Promise.allSettled(batch.map((load) => load().catch(() => {}))).then(() => {
      const next = index + 3;
      const schedule = (cb: () => void) => {
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(cb, { timeout: 2000 });
        } else {
          setTimeout(cb, 400);
        }
      };
      schedule(() => step(next));
    });
  };

  const start = () => step(0);
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(start, { timeout: delayMs });
  } else {
    setTimeout(start, delayMs);
  }
}
