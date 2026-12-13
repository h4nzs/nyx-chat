// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// shareId is 256-bit random and unrelated to usernameHash, so a dump cannot use it as a lookup key.
import { prisma } from '../lib/prisma.js'
import { generateShareId } from './atRestSecrets.js'

export async function ensureUserShareId(user: { id: string; shareId?: string | null }): Promise<string> {
  if (user.shareId) return user.shareId
  const shareId = generateShareId()
  await prisma.user.update({ where: { id: user.id }, data: { shareId } })
  user.shareId = shareId
  return shareId
}
