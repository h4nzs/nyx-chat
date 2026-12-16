// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

const TOKEN = 'A'.repeat(43)
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

test('schema: only token hashes are stored, plus epoch & expiry', () => {
  const schema = read('../prisma/schema.prisma')
  const modelStart = schema.indexOf('model UserHiddenConversation')
  assert.ok(modelStart >= 0, 'model UserHiddenConversation must exist')
  const model = schema.slice(modelStart, schema.indexOf('}', modelStart))

  assert.match(model, /tokenHash\s+String\s+@unique/, 'tokenHash REQUIRED & unique (sync lookup)')
  assert.match(model, /tokenEpoch\s+Int\s+@default\(0\)/, 'epoch per membership row')
  assert.match(model, /expiresAt\s+DateTime/, 'member token TTL')
  assert.match(model, /userId\s+String\?/, 'userId nullable (routing-only, not a discovery key)')
  assert.doesNotMatch(model, /deliveryToken/, 'raw tokens must have no column')
})

test('schema GroupState: group token epoch + expiry', () => {
  const schema = read('../prisma/schema.prisma')
  const modelStart = schema.indexOf('model GroupState')
  const model = schema.slice(modelStart, schema.indexOf('model Message ', modelStart))
  assert.match(model, /groupEpoch\s+Int\s+@default\(0\)/)
  assert.match(model, /groupTokenExpiresAt\s+DateTime\?/)
  assert.match(model, /epochRotatedAt\s+DateTime\?/)
  assert.match(
    model,
    /authSecret\s+String\?/,
    'authSecret = SHA-256 of the group token (not the raw token)'
  )
})

test('format token: 43-char base64url (256-bit), konsisten di shared & server schema', () => {
  const shared = read('../../packages/shared/src/schemas.ts')
  assert.match(
    shared,
    /targetDeliveryTokens:\s*z\.record\([^,]+,\s*z\.string\(\)\.regex\(\/\^\[A-Za-z0-9_-\]\{43\}\$\/\)\)/,
    'MessageSendPayloadSchema memvalidasi token 43-char'
  )
  const schemes = read('../src/utils/conversationSchemas.ts')
  assert.match(schemes, /DELIVERY_TOKEN_RE = \/\^\[A-Za-z0-9_-\]\{43\}\$\//)
  assert.ok(TOKEN_RE.test(TOKEN))
  assert.ok(!TOKEN_RE.test('A'.repeat(22)), 'old 22-char (128-bit) tokens are rejected')
})

test('anonymous sync: tokens in the body, no requireAuth, no userId', () => {
  const src = read('../src/routes/groups.ts')
  assert.match(src, /router\.post\('\/sync'/)
  assert.doesNotMatch(src, /requireAuth/, 'the sync path must not use a session')
  assert.doesNotMatch(src, /req\.user/, 'the sync path must not read account identity')
  assert.doesNotMatch(
    src,
    /userHiddenConversation[\s\S]{0,200}userId/,
    'sync must not query the userId column'
  )
  assert.match(src, /MAX_SYNC_TOKENS/, 'token count per request is capped')
  assert.match(src, /tokens:\s*z\.array\(tokenSchema\)/, 'tokens are accepted from the body')
})

test('sync is mounted BEFORE CSRF (no cookie on this path)', () => {
  const app = read('../src/app.ts')
  const groupsIdx = app.search(/app\.use\(['"]\/api\/groups['"]/)
  const csrfIdx = app.indexOf('doubleCsrfProtection(req, res, next)')
  assert.ok(groupsIdx >= 0, 'router /api/groups dipasang')
  assert.ok(csrfIdx > groupsIdx, 'the groups router must be above the CSRF layer')
})

test('token-keyed rows at every invite point (create, invite REST, send REST)', () => {
  const conversationsRoute = read('../src/routes/conversations.ts')
  const messagesRoute = read('../src/routes/messages.ts')

  assert.match(
    conversationsRoute,
    /missingDeliveryTokens\(/,
    'create/invite: members without a token are rejected'
  )
  assert.match(
    conversationsRoute,
    /upsertMemberships\(/,
    'create/invite: rows are written in a batch'
  )
  assert.match(
    messagesRoute,
    /if \(!targetToken\) continue;?/,
    'REST relay: a row only when a token exists (token auth has no senderId)'
  )
  assert.match(
    messagesRoute,
    /createOnly: true/,
    'REST relay: the message token only creates new rows'
  )
  assert.doesNotMatch(
    read('../src/network/realtimeHandlers.ts'),
    /targetToken/,
    'socket chat send is gone'
  )
})

test('invite only creates new rows; old member tokens cannot be overwritten', () => {
  const src = read('../src/routes/conversations.ts')
  const start = src.search(/router\.post\(\s*'\/:id\/participants'/)
  const end = src.search(/router\.delete\(\s*'\/:id\/participants\/:userId'/)
  const route = src.slice(start, end)

  assert.ok(start >= 0 && end > start, 'the invite route must exist')
  assert.match(route, /createOnly:\s*true/, "invite must not rotate other members' tokens")
  assert.match(route, /prisma\.\$transaction/, 'all invite rows commit together')
  assert.doesNotMatch(
    route,
    /catch\(console\.warn|Failed to upsert/,
    'write failures must not be hidden'
  )
})

test('leave does not swallow deleteMembership failures', () => {
  const src = read('../src/routes/conversations.ts')
  const start = src.indexOf("router.delete('/:id/leave'")
  const end = src.indexOf("router.delete('/:id/group'", start)
  const route = src.slice(start, end)

  assert.ok(start >= 0 && end > start, 'the leave route must exist')
  assert.match(route, /await removeMembershipAndNotify\(/, 'delete + event must be awaited')
  assert.doesNotMatch(route, /catch\s*\(/, 'a DB error must not become 204')
})

test('the sandbox quota is checked AFTER cheap group validation', () => {
  const src = read('../src/routes/conversations.ts')
  const route = src.slice(
    src.indexOf("router.post('/',"),
    src.indexOf('// GET a single conversation by ID', src.indexOf("router.post('/',"))
  )
  const validation = route.indexOf('adminSecretHash required for groups')
  const increment = route.indexOf('sandbox:newchat:')
  assert.ok(
    validation >= 0 && increment > validation,
    'INCR must not precede adminSecretHash validation'
  )
})

test("initial group token 43-char; rotation moves all member rows' epoch", () => {
  const conversationsRoute = read('../src/routes/conversations.ts')
  assert.match(
    conversationsRoute,
    /const authSecret = newOpaqueToken\(\)/,
    'initial group token 43-char base64url'
  )
  assert.doesNotMatch(
    conversationsRoute,
    /randomBytes\(32\)\.toString\('hex'\)/,
    'do not return to 64-hex (rejected by the mailbox schema)'
  )

  const tokens = read('../src/utils/groupTokens.ts')
  assert.match(
    tokens,
    /data: \{ tokenEpoch: epoch \}/,
    'rotation must move member rows to the new epoch'
  )
  assert.match(
    tokens,
    /where: \{ conversationId \}/,
    'updateMany is limited to the rotated conversation'
  )
})

test('mailbox pull accepts the current-era member token (rotation anti-deadlock)', () => {
  const src = read('../src/routes/groups.ts')
  const start = src.search(/router\.post\(\s*'\/:id\/mailbox\/pull'/)
  const end = src.search(/router\.get\(\s*'\/:id\/epoch'/)
  const route = src.slice(start, end)
  assert.ok(start >= 0 && route.length > 0, 'the mailbox pull route must exist')
  assert.match(
    route,
    /evaluateMemberToken\(member, conversation\.groupState\?\.groupEpoch/,
    'fallback uses the member token epoch status'
  )
  assert.match(
    route,
    /member\.conversationId !== conversationId/,
    'a member token of another group must not read the mailbox'
  )
  assert.match(route, /GROUP_AUTH_REQUIRED/, 'still 403 when both are invalid')

  const client = read('../../web/src/lib/groupMailbox.ts')
  assert.match(
    client,
    /getMyGroupToken\(conversationId\) \?\? getMyDeliveryToken\(conversationId\)/,
    'the client falls back to the member token when the old group token is dead'
  )
})

test('revocation: kick rotates the epoch + deletes rows, leave deletes rows', () => {
  const src = read('../src/routes/conversations.ts')
  assert.match(
    src,
    /rotateGroupToken\(tx as unknown as GroupTokenDb/,
    'kick raises the epoch + rotates the group token in a transaction'
  )
  assert.match(
    src,
    /res\.json\(\{\s*authSecret: rotated\.token,\s*epoch: rotated\.epoch/,
    'kick returns a new-era token to the admin'
  )

  assert.match(
    src,
    /deleteMembership\(tx as unknown as MembershipPrisma/,
    'kick deletes member rows'
  )
  assert.match(src, /removeMembershipAndNotify\(/, "leave deletes the member's own row")

  const groupsRoute = read('../src/routes/groups.ts')
  assert.match(
    groupsRoute,
    /router\.delete\(\s*'\/:id\/membership'/,
    'holder-initiated revoke is available'
  )
  assert.match(
    groupsRoute,
    /router\.post\(\s*'\/:id\/epoch'/,
    'admin capability can raise the epoch'
  )
  assert.match(
    groupsRoute,
    /router\.get\('\/:id\/epoch'/,
    'era status is read by the admin for PCS rotation decisions'
  )
})

test('client: anonymous sync, not the X-Delivery-Tokens header', () => {
  const store = read('../../web/src/store/conversation.ts')
  assert.doesNotMatch(store, /X-Delivery-Tokens/, 'old header removed (hard cut)')
  assert.match(store, /syncGroupMemberships\(/, 'loadConversations uses anonymous sync')
  const groupSync = read('../../web/src/lib/groupSync.ts')
  assert.match(groupSync, /'\/api\/groups\/sync'/, 'anonymous endpoint')
  assert.match(groupSync, /JSON\.stringify\(\{ tokens,/, 'tokens are sent in the body')
  assert.match(groupSync, /ohttpFetch\('\/api\/groups\/sync'/, 'sync over OHTTP POST')

  const pseudonyms = read('../../web/src/lib/groupPseudonyms.ts')
  assert.match(pseudonyms, /MEMBER_TOKEN_BYTES = 32/, '256-bit member token')
})
