import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONVERSATION_PROOF_WINDOW_SECONDS,
  assertConversationMatches,
  authenticateConversationRequest,
  bodyDigestOf,
  conversationProof,
  isConversationTokenHttpRequest,
  CONVERSATION_TOKEN_HEADERS,
  type ConversationTokenRow,
} from '../src/utils/conversationAuth.js';
import { hashGroupToken } from '../src/utils/groupTokens.js';

const TOKEN = Buffer.alloc(32, 7).toString('base64url');
const EPOCH = 3;
const NOW = 1_800_000_000;

function makeDb(row: ConversationTokenRow | null): {
  db: Parameters<typeof authenticateConversationRequest>[0];
  calls: string[];
  marked: string[];
} {
  const calls: string[] = [];
  const marked: string[] = [];
  return {
    calls,
    marked,
    db: {
      userHiddenConversation: {
        async findUnique(args) {
          calls.push(args.where.tokenHash);
          return row;
        },
        async updateMany(args) {
          marked.push(args.where.id);
          return { count: 1 };
        },
      },
    },
  };
}

function headersFor(
  options: {
    token?: string;
    epoch?: number;
    time?: number;
    method?: string;
    path?: string;
    body?: string;
    bodyDigest?: string;
  } = {},
): Record<string, string> {
  const method = options.method ?? 'POST';
  const path = options.path ?? '/api/messages/c1';
  const timestamp = options.time ?? NOW;
  const digest = options.bodyDigest ?? bodyDigestOf(options.body ?? '{"content":"x"}');
  return {
    [CONVERSATION_TOKEN_HEADERS.token]: options.token ?? TOKEN,
    [CONVERSATION_TOKEN_HEADERS.epoch]: String(options.epoch ?? EPOCH),
    [CONVERSATION_TOKEN_HEADERS.time]: String(timestamp),
    [CONVERSATION_TOKEN_HEADERS.proof]: conversationProof(options.token ?? TOKEN, {
      method,
      path,
      bodyDigest: digest,
      timestamp,
    }),
  };
}

const row: ConversationTokenRow = {
  id: 'membership-1',
  conversationId: 'c1',
  tokenEpoch: EPOCH,
  readerTag: 'tag-1',
  verifiedByTarget: false,
  expiresAt: new Date((NOW + 3600) * 1000),
};

const request = {
  method: 'POST',
  path: '/api/messages/c1',
  bodyDigest: bodyDigestOf('{"content":"x"}'),
  now: NOW,
};

test('accepts a correctly signed request and returns the membership, not an account', async () => {
  const { db, calls, marked } = makeDb(row);
  const context = await authenticateConversationRequest(db, {
    ...request,
    headers: headersFor(),
  });

  assert.deepEqual(context, {
    membershipId: 'membership-1',
    conversationId: 'c1',
    tokenEpoch: EPOCH,
    tokenHash: hashGroupToken(TOKEN),
    readerTag: 'tag-1',
  });
  assert.deepEqual(calls, [hashGroupToken(TOKEN)]);
  assert.deepEqual(marked, ['membership-1'], 'an invite-created row becomes proven when its target uses it');
});

test('a row already proven by its target is not written again', async () => {
  const { db, marked } = makeDb({ ...row, verifiedByTarget: true });
  await authenticateConversationRequest(db, { ...request, headers: headersFor() });
  assert.deepEqual(marked, []);
});

test('rejects a request without the token headers', async () => {
  const { db } = makeDb(row);
  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers: {} }),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 401);
      assert.match(String(error.message), /^TOKEN_AUTH_REQUIRED/);
      return true;
    },
  );
});

test('rejects a proof that was signed for another body', async () => {
  const { db } = makeDb(row);
  const headers = headersFor({ body: '{"content":"x"}' });

  await assert.rejects(
    authenticateConversationRequest(db, {
      ...request,
      bodyDigest: bodyDigestOf('{"content":"y"}'),
      headers,
    }),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 400);
      assert.match(String(error.message), /^TOKEN_PROOF_INVALID/);
      return true;
    },
  );
});

test('rejects a proof signed for another route', async () => {
  const { db } = makeDb(row);
  const headers = headersFor({ path: '/api/messages/c2' });

  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers }),
    /^Error: TOKEN_PROOF_INVALID/,
  );
});

test('rejects a timestamp outside the replay window', async () => {
  const { db } = makeDb(row);
  const stale = NOW - CONVERSATION_PROOF_WINDOW_SECONDS - 1;
  const headers = headersFor({ time: stale });

  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers }),
    (error: { message?: string }) => {
      assert.match(String(error.message), /^TOKEN_PROOF_INVALID: stale timestamp/);
      return true;
    },
  );
});

test('rejects an unknown token even when the proof is well formed', async () => {
  const { db } = makeDb(null);
  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers: headersFor() }),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 401);
      assert.match(String(error.message), /^TOKEN_AUTH_REQUIRED: unknown/);
      return true;
    },
  );
});

test('rejects a token from an older epoch after rotation', async () => {
  const { db } = makeDb(row);
  const headers = headersFor({ epoch: EPOCH - 1 });

  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers }),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 403);
      assert.match(String(error.message), /^TOKEN_EPOCH_STALE/);
      return true;
    },
  );
});

test('rejects an expired membership', async () => {
  const { db } = makeDb({ ...row, expiresAt: new Date((NOW - 1) * 1000) });
  await assert.rejects(
    authenticateConversationRequest(db, { ...request, headers: headersFor() }),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 403);
      assert.match(String(error.message), /^TOKEN_EXPIRED/);
      return true;
    },
  );
});

test('CSRF exemption is limited to the token-only POST routes', () => {
  const headers = { [CONVERSATION_TOKEN_HEADERS.token]: TOKEN };
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/messages' }),
    true,
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/messages/c1/receipts' }),
    true,
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/messages/c1/view-once-opened' }),
    true,
    'view-once open is token-authenticated and must not require a cookie CSRF token',
  );
  for (const path of ['/api/presence/c1/poll', '/api/presence/c1/typing', '/api/presence/c1/away']) {
    assert.equal(
      isConversationTokenHttpRequest({ headers, method: 'POST', path }),
      true,
      `${path} is bearer-authorised and must not require a cookie CSRF token`,
    );
  }
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'GET', path: '/api/presence/c1' }),
    false,
    'GET is not a CSRF-relevant mutation',
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'DELETE', path: '/api/messages/m1' }),
    false,
    'a token header must not remove CSRF from the JWT delete route',
  );
  assert.equal(
    isConversationTokenHttpRequest({ headers, method: 'POST', path: '/api/users/me' }),
    false,
  );
});

test('a token for one conversation cannot act on another', () => {
  assert.throws(
    () =>
      assertConversationMatches(
        { membershipId: 'm', conversationId: 'c1', tokenEpoch: 1, tokenHash: 'h', readerTag: 't' },
        'c2',
      ),
    (error: { statusCode?: number; message?: string }) => {
      assert.equal(error.status, 403);
      assert.match(String(error.message), /^TOKEN_CONVERSATION_MISMATCH/);
      return true;
    },
  );
  assert.doesNotThrow(() =>
    assertConversationMatches({ membershipId: 'm', conversationId: 'c1', tokenEpoch: 1, tokenHash: 'h', readerTag: 't' }, 'c1'),
  );
});
