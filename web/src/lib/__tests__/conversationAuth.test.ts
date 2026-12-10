// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { describe, expect, it } from 'vitest';
import { conversationProof } from '../conversationAuth';

function tokenOf(byte: number): string {
  return Buffer.alloc(32, byte).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

describe('conversation token proof', () => {
  it('matches the server format: METHOD\\npath\\nsha256hex(body)\\ntime', async () => {
    const token = tokenOf(7);
    const proof = await conversationProof(token, {
      method: 'POST',
      path: '/api/messages',
      body: '{"a":1}',
      timestamp: 1_800_000_000,
    });

    // Independently computed with Node: HMAC-SHA256(token, ...).
    expect(proof).toBe('7Boi2FAiB44IilXr8PbQ0RXfHYOEnPMzV2Ea_YcHZd8');
  });

  it('treats an empty/missing body as SHA-256 of zero bytes', async () => {
    const token = tokenOf(7);
    const empty = await conversationProof(token, {
      method: 'GET',
      path: '/api/messages/c1',
      body: null,
      timestamp: 1_800_000_000,
    });
    const explicit = await conversationProof(token, {
      method: 'GET',
      path: '/api/messages/c1',
      body: '',
      timestamp: 1_800_000_000,
    });
    expect(empty).toBe(explicit);
  });

  it('binds the path and body (no replay with different content)', async () => {
    const token = tokenOf(9);
    const base = { method: 'POST', path: '/api/messages', timestamp: 1_800_000_000 };
    const first = await conversationProof(token, { ...base, body: '{"content":"a"}' });
    const second = await conversationProof(token, { ...base, body: '{"content":"b"}' });
    const otherPath = await conversationProof(token, { ...base, path: '/api/messages/c2', body: '{"content":"a"}' });
    expect(first).not.toBe(second);
    expect(first).not.toBe(otherPath);
  });
});
