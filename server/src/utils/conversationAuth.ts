// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, createHmac } from 'node:crypto';
import type { Request } from 'express';
import { ApiError } from './errors.js';
import { hashGroupToken } from './groupTokens.js';
import { safeEqualStrings } from './validate.js';

// Conversation-token auth: only the token hash is stored and the account is never resolved.
// Proof = HMAC-SHA256(token, METHOD ‖ path ‖ sha256(body) ‖ time) inside a 60 s window.

export const CONVERSATION_TOKEN_HEADERS = {
  token: 'x-nyx-conversation-token',
  epoch: 'x-nyx-token-epoch',
  time: 'x-nyx-token-time',
  proof: 'x-nyx-token-proof',
} as const;

export const CONVERSATION_PROOF_WINDOW_SECONDS = 60;

export type ConversationTokenErrorCode =
  | 'TOKEN_AUTH_REQUIRED'
  | 'TOKEN_PROOF_INVALID'
  | 'TOKEN_EPOCH_STALE'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_CONVERSATION_MISMATCH';

export interface ConversationAuthContext {
  membershipId: string;
  conversationId: string;
  tokenEpoch: number;
  tokenHash: string;
  readerTag: string;
}

export interface ConversationTokenRow {
  id: string;
  conversationId: string;
  tokenEpoch: number;
  readerTag: string;
  expiresAt: Date | null;
}

export interface ConversationTokenDb {
  userHiddenConversation: {
    findUnique(args: {
      where: { tokenHash: string };
      select: {
        id: true;
        conversationId: true;
        tokenEpoch: true;
        readerTag: true;
        expiresAt: true;
      };
    }): Promise<ConversationTokenRow | null>;
  };
}

export interface ConversationRequestProof {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: number;
}

// Only token-authenticated POST routes are CSRF-exempt; a token header must not disable CSRF elsewhere.
export function isConversationTokenHttpRequest (request: {
  headers: Record<string, unknown>
  method: string
  path: string
}): boolean {
  return headerValue(request.headers, CONVERSATION_TOKEN_HEADERS.token) !== undefined &&
    request.method === 'POST' &&
    /^\/api\/(?:messages(?:\/[^/]+\/(?:receipts|view-once-opened|ack))?|presence\/[^/]+\/(?:poll|typing|away))\/?$/.test(request.path)
}

export function bodyDigestOf(body: Buffer | Uint8Array | string | null | undefined): string {
  const bytes = body === null || body === undefined ? Buffer.alloc(0) : Buffer.from(body);
  return createHash('sha256').update(bytes).digest('hex');
}

export function conversationProof(token: string, request: ConversationRequestProof): string {
  const material = [
    request.method.toUpperCase(),
    request.path,
    request.bodyDigest,
    String(request.timestamp),
  ].join('\n');
  return createHmac('sha256', token).update(material).digest('base64url');
}

function headerValue(headers: Record<string, unknown>, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : undefined;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function parseInteger(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export async function authenticateConversationRequest(
  db: ConversationTokenDb,
  request: {
    headers: Record<string, unknown>;
    method: string;
    path: string;
    bodyDigest: string;
    now?: number;
  },
): Promise<ConversationAuthContext> {
  const token = headerValue(request.headers, CONVERSATION_TOKEN_HEADERS.token);
  const epoch = parseInteger(headerValue(request.headers, CONVERSATION_TOKEN_HEADERS.epoch));
  const timestamp = parseInteger(headerValue(request.headers, CONVERSATION_TOKEN_HEADERS.time));
  const proof = headerValue(request.headers, CONVERSATION_TOKEN_HEADERS.proof);

  if (!token || epoch === null || timestamp === null || !proof) {
    throw new ApiError(401, 'TOKEN_AUTH_REQUIRED: conversation token required.');
  }

  const now = request.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > CONVERSATION_PROOF_WINDOW_SECONDS) {
    throw new ApiError(400, 'TOKEN_PROOF_INVALID: stale timestamp.');
  }

  const expected = conversationProof(token, {
    method: request.method,
    path: request.path,
    bodyDigest: request.bodyDigest,
    timestamp,
  });
  if (!safeEqualStrings(expected, proof)) {
    throw new ApiError(400, 'TOKEN_PROOF_INVALID: proof does not match this request.');
  }

  const tokenHash = hashGroupToken(token)
  const row = await db.userHiddenConversation.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      conversationId: true,
      tokenEpoch: true,
      readerTag: true,
      expiresAt: true,
    },
  });
  if (!row) {
    throw new ApiError(401, 'TOKEN_AUTH_REQUIRED: unknown conversation token.');
  }
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now * 1000) {
    throw new ApiError(403, 'TOKEN_EXPIRED: this membership token has expired.');
  }
  if (row.tokenEpoch !== epoch) {
    throw new ApiError(403, 'TOKEN_EPOCH_STALE: the token was rotated; refresh membership metadata.');
  }

  // Not a membership proof: the inviter picks the invitee's token, so presenting it proves nothing about the target.
  return {
    membershipId: row.id,
    conversationId: row.conversationId,
    tokenEpoch: row.tokenEpoch,
    tokenHash,
    readerTag: row.readerTag,
  };
}

export async function authenticateConversationHttpRequest(
  db: ConversationTokenDb,
  req: Request,
): Promise<ConversationAuthContext> {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  return authenticateConversationRequest(db, {
    headers: req.headers as Record<string, unknown>,
    method: req.method,
    path: req.baseUrl + (req.path === '/' ? '' : req.path),
    bodyDigest: bodyDigestOf(rawBody),
  });
}

export function assertConversationMatches(
  context: ConversationAuthContext,
  conversationId: string,
): void {
  if (context.conversationId !== conversationId) {
    throw new ApiError(403, 'TOKEN_CONVERSATION_MISMATCH: token belongs to another conversation.');
  }
}
