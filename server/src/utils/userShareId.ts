// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// shareId is 256-bit random and unrelated to usernameHash, so a dump cannot use it as a lookup key.
import { prisma } from '../lib/prisma.js'
import { generateShareId } from './atRestSecrets.js'

export async function ensureUserShareId(user: {
  id: string
  shareId?: string | null
}): Promise<string> {
  if (user.shareId) return user.shareId
  const shareId = generateShareId()
  await prisma.user.update({ where: { id: user.id }, data: { shareId } })
  user.shareId = shareId
  return shareId
}
