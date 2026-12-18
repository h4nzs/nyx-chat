// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

export interface RefreshConsumeDb {
  refreshToken: {
    updateMany(args: {
      where: { jti: string; revokedAt: null }
      data: { revokedAt: Date }
    }): Promise<{ count: number }>
    create(args: {
      data: {
        jti: string
        familyId: string
        deviceId: string
        expiresAt: Date
        replacedById: string
      }
    }): Promise<unknown>
  }
}

export interface RefreshConsumeInput {
  oldJti: string
  oldId: string
  newJti: string
  familyId: string
  deviceId: string
  expiresAt: Date
}

// Consume the presented refresh row atomically. Only one caller can win:
// the loser gets false and must not create a successor token.
export async function consumeRefreshToken(
  tx: RefreshConsumeDb,
  input: RefreshConsumeInput
): Promise<boolean> {
  const claimed = await tx.refreshToken.updateMany({
    where: { jti: input.oldJti, revokedAt: null },
    data: { revokedAt: new Date() }
  })
  if (claimed.count !== 1) return false
  await tx.refreshToken.create({
    data: {
      jti: input.newJti,
      familyId: input.familyId,
      deviceId: input.deviceId,
      expiresAt: input.expiresAt,
      replacedById: input.oldId
    }
  })
  return true
}
