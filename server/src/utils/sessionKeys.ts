// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].
import { prisma } from '../lib/prisma.js'
import { PrismaClient } from '@prisma/client'

export type PrismaTransactionClient = Omit<PrismaClient, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">

export interface ClientSessionKeyPayload {
  deviceId: string;
  encryptedKey: string;
  initiatorCiphertexts?: string;
  isInitiator?: boolean;
}

export async function relaySessionKeys(
  conversationId: string,
  sessionId: string,
  keys: ClientSessionKeyPayload[],
  tx?: PrismaTransactionClient
) {
  const db = tx || prisma

  if (!keys || keys.length === 0) {
    throw new Error(`No session keys provided for conversation ${conversationId}`)
  }

  const keyRecords = keys.map(k => ({
    conversationId,
    sessionId,
    deviceId: k.deviceId,
    encryptedKey: Buffer.from(k.encryptedKey, 'base64url'),
    initiatorCiphertexts: k.initiatorCiphertexts ? Buffer.from(k.initiatorCiphertexts, 'base64url') : null,
    isInitiator: k.isInitiator || false
  }))

  await db.sessionKey.createMany({
    data: keyRecords
  });

  return { sessionId };
}
