// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

export interface SeqPrismaClient {
  conversation: {
    update(args: {
      where: { id: string };
      data: { messageSeq: { increment: number } };
      select: { messageSeq: true };
    }): Promise<{ messageSeq: number }>;
  };
}

export async function reserveMessageSeq(
  client: SeqPrismaClient,
  conversationId: string
): Promise<number> {
  const updated = await client.conversation.update({
    where: { id: conversationId },
    data: { messageSeq: { increment: 1 } },
    select: { messageSeq: true },
  });
  return updated.messageSeq;
}

export type ParsedCursor =
  | { kind: 'seq'; seq: number }
  | { kind: 'none' };

export function parseMessageCursor(raw: unknown): ParsedCursor {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { kind: 'none' };

  // 0 is not a valid cursor: seq < 0 returned an empty page that looked like no messages.
  if (/^\d+$/.test(value)) {
    const seq = parseInt(value, 10);
    if (Number.isSafeInteger(seq) && seq > 0) return { kind: 'seq', seq };
  }

  return { kind: 'none' };
}
