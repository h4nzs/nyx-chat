// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import type { GroupMemberEntry } from '@nyx/shared';

export interface RotationSourceMetadata {
  v?: number;
  generation?: number;
  members?: GroupMemberEntry[];
  participants?: string[];
  deliveryTokenMap?: Record<string, string>;
  [key: string]: unknown;
}

export interface RotatedGroupMetadata {
  metadata: RotationSourceMetadata;
  generation: number;
}

export function buildRotatedGroupMetadata(
  existing: RotationSourceMetadata,
  participantIds: string[],
  deliveryTokens: Record<string, string> = {}
): RotatedGroupMetadata {
  const prevGeneration = existing.generation ?? 0;
  const generation = prevGeneration + 1;

  const prevById = new Map((existing.members ?? []).map((member) => [member.userId, member]));
  const members: GroupMemberEntry[] = participantIds.map((userId) => {
    const prev = prevById.get(userId);
    return prev ?? { userId, role: 'MEMBER' as const, joinedAtGeneration: generation };
  });

  const source: RotationSourceMetadata = { ...existing };
  delete source.pseudonymMap;

  return {
    metadata: {
      ...source,
      participants: participantIds,
      v: 3,
      generation: prevGeneration,
      deliveryTokenMap: { ...existing.deliveryTokenMap, ...deliveryTokens },
      members,
    },
    generation,
  };
}
