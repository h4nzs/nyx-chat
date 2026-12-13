// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Per-user room index: disconnect reads one set instead of scanning the keyspace.

export type RoomKind = 'burner';

const ROOM_INDEX_TTL_SECONDS = 24 * 60 * 60;

export interface RoomRedisClient {
  sAdd(key: string, member: string): Promise<number>;
  sRem(key: string, member: string): Promise<number>;
  sMembers(key: string): Promise<string[]>;
  del(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export function roomKey (kind: RoomKind, roomId: string): string {
  return `${kind}:room:${roomId}`;
}

export function roomIndexKey (memberTag: string): string {
  return `room:member:${memberTag}`;
}

export interface JoinRoomArgs {
  kind: RoomKind;
  roomId: string;
  sealedMember: string;
  memberTag: string;
}

export async function joinRoom (client: RoomRedisClient, args: JoinRoomArgs): Promise<void> {
  await client.sAdd(roomKey(args.kind, args.roomId), args.sealedMember);
  const index = roomIndexKey(args.memberTag);
  await client.sAdd(index, `${args.kind}:${args.roomId}`);
  await client.expire(index, ROOM_INDEX_TTL_SECONDS).catch(() => {});
}

export async function leaveAllRooms (
  client: RoomRedisClient,
  args: { sealedMember: string; memberTag: string }
): Promise<number> {
  const index = roomIndexKey(args.memberTag);
  const entries = await client.sMembers(index);
  if (entries.length === 0) return 0;

  let removed = 0;
  for (const entry of entries) {
    const separator = entry.indexOf(':');
    if (separator <= 0) continue;
    const kind = entry.slice(0, separator);
    if (kind !== 'burner') continue;
    const roomId = entry.slice(separator + 1);
    if (!roomId) continue;
    removed += await client.sRem(roomKey(kind, roomId), args.sealedMember);
  }

  await client.del(index);
  return removed;
}
