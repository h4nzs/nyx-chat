// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect } from 'vitest';
import { isPreviewableMessage, pickPreviewLastMessage, withPreview } from '../messagePreview';
import type { Message } from '@nyx/shared';

let counter = 0;

function msg(partial: Partial<Message> & { content?: string | null }): Message {
  counter += 1;
  return {
    id: `m${counter}`,
    conversationId: 'c1',
    senderId: 'peer',
    createdAt: new Date(Date.UTC(2026, 0, 1, 10, 0, counter)).toISOString(),
    content: null,
    reactions: [],
    ...partial,
  } as Message;
}

function payload(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...extra });
}

describe('withPreview — control messages never become a preview', () => {
  const controlTypes = [
    'CALL_INIT',
    'GHOST_SYNC',
    'PROFILE_SYNC',
    'COVER',
    'GROUP_KEY',
    'UNSEND',
    'reaction_remove',
    'SYSTEM_KEY_REQUEST',
  ];

  for (const type of controlTypes) {
    it(`${type} → empty preview + isSilent`, () => {
      const result = withPreview(msg({ content: payload(type), seq: 5 }));
      expect(result.preview).toBe('');
      expect(result.isSilent).toBe(true);
      expect(isPreviewableMessage(result)).toBe(false);
    });
  }

  it('STORY_KEY: (legacy prefix) stays hidden', () => {
    const result = withPreview(msg({ content: 'STORY_KEY:abc:def' }));
    expect(result.preview).toBe('');
    expect(isPreviewableMessage(result)).toBe(false);
  });

  it('JSON without a control type is returned as text as-is', () => {
    const raw = payload('story_reply', { text: 'halo' });
    expect(withPreview(msg({ content: raw })).preview).toBe(raw);
  });
});

describe('withPreview — messages that are really visible', () => {
  it('plain text → preview = text', () => {
    const result = withPreview(msg({ content: 'Hello world' }));
    expect(result.preview).toBe('Hello world');
    expect(isPreviewableMessage(result)).toBe(true);
  });

  it('payload "silent" text type STILL shows (not a control message)', () => {
    const result = withPreview(msg({ content: payload('silent', { text: 'psst' }) }));
    expect(result.preview).toBe('psst');
    expect(result.content).toBe('psst');
    expect(result.isSilent).toBe(true);
    expect(isPreviewableMessage(result)).toBe(true);
  });

  it('reaction → "Reacted 👍"', () => {
    const result = withPreview(msg({ content: payload('reaction', { emoji: '👍' }) }));
    expect(result.preview).toBe('Reacted 👍');
    expect(isPreviewableMessage(result)).toBe(true);
  });

  it('edit → prefiks ✎', () => {
    const result = withPreview(msg({ content: payload('edit', { text: 'revisi' }) }));
    expect(result.preview).toBe('✎ revisi');
  });

  it('attachments: image / video / file', () => {
    expect(withPreview(msg({ fileUrl: 'blob:x', fileType: 'image/png' })).preview).toBe('📷 Image');
    expect(withPreview(msg({ fileUrl: 'blob:x', fileType: 'video/mp4' })).preview).toBe('🎥 Video');
    expect(withPreview(msg({ fileUrl: 'blob:x', fileName: 'report.pdf' })).preview).toBe('report.pdf');
  });
});

describe('isPreviewableMessage', () => {
  it('tombstones (isDeletedLocal / no content) are not fit for a preview', () => {
    expect(isPreviewableMessage(msg({ content: null, isDeletedLocal: true } as Partial<Message>))).toBe(false);
    expect(isPreviewableMessage(msg({ content: null }))).toBe(false);
    expect(isPreviewableMessage(null)).toBe(false);
    expect(isPreviewableMessage(undefined)).toBe(false);
  });

  it('view-once is still eligible (the UI has a dedicated label)', () => {
    expect(isPreviewableMessage(msg({ content: null, isViewOnce: true } as Partial<Message>))).toBe(true);
  });
});

describe('pickPreviewLastMessage', () => {
  it('skips the newest control messages and takes the previous visible message', () => {
    const real = msg({ content: 'original message', seq: 10 });
    const ghost = msg({ content: payload('GHOST_SYNC'), seq: 11 });
    const picked = pickPreviewLastMessage([real, ghost]);
    expect(picked?.id).toBe(real.id);
    expect(picked?.preview).toBe('original message');
  });

  it('input need not be sorted — message order wins, not array order', () => {
    const older = msg({ content: 'old', seq: 3 });
    const newer = msg({ content: 'new', seq: 9 });
    expect(pickPreviewLastMessage([newer, older])?.id).toBe(newer.id);
    expect(pickPreviewLastMessage([older, newer])?.id).toBe(newer.id);
  });

  it('all candidates are control/tombstone → null (only then can it say "no messages yet")', () => {
    const rows = [
      msg({ content: payload('CALL_INIT'), seq: 1 }),
      msg({ content: payload('UNSEND'), seq: 2 }),
      msg({ content: null, isDeletedLocal: true } as Partial<Message>),
    ];
    expect(pickPreviewLastMessage(rows)).toBeNull();
    expect(pickPreviewLastMessage([])).toBeNull();
  });

  it('does not mutate input rows', () => {
    const original = msg({ content: payload('silent', { text: 'halo' }) });
    const snapshot = { ...original };
    pickPreviewLastMessage([original]);
    expect(original).toEqual(snapshot);
  });
});
