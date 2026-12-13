// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// Redis holds no raw userId: one-way tags for keys, deterministic sealed values where routing needs them.

import { openAtRest, pepperedIdentifier, sealAtRest } from './atRestSecrets.js'

const TAG_NAMESPACE = 'redis:v1'


export function identityTag(userId: string): string {
  return pepperedIdentifier(`${TAG_NAMESPACE}:${userId}`)
}

export function identityKey(base: string, userId: string): string {
  return `${base}:${identityTag(userId)}`
}

export async function sealIdentity(userId: string): Promise<string> {
  return sealAtRest(userId)
}

export async function openIdentity(sealed: string | null | undefined): Promise<string | null> {
  return openAtRest(sealed)
}

export async function openIdentityMembers(members: string[]): Promise<string[]> {
  const resolved = await Promise.all(members.map((m) => openIdentity(m)))
  return resolved.filter((m): m is string => typeof m === 'string' && m.length > 0)
}

export async function identityMatches(stored: string | null | undefined, userId: string): Promise<boolean> {
  if (!stored) return false
  return stored === (await sealIdentity(userId))
}
