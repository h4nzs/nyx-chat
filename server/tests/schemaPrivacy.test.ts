// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

function modelBody(schema: string, model: string): string {
  const match = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))
  assert.ok(match, `model ${model} must exist in schema.prisma`)
  return match[1]!
}

test('D2: receipts and membership never persist a raw identity', () => {
  const handlers = read('../src/network/realtimeHandlers.ts')
  const routes = read('../src/routes/messages.ts')
  const schema = read('../prisma/schema.prisma')

  assert.match(
    routes,
    /readerTag: reader\.readerTag/,
    'receipt reader tag comes from the token membership'
  )
  assert.doesNotMatch(routes, /readerTag:\s*body\./, 'client cannot choose the reader tag')
  assert.doesNotMatch(schema, /model MessageStatus/, 'per-message receipt rows are gone')

  const viewOnce = read('../src/utils/viewOnceState.ts')
  assert.match(
    viewOnce,
    /conversationScopedTag\(conversationId, userId\)/,
    'view-once tags stay opaque'
  )
  assert.doesNotMatch(
    schema,
    /model MessageViewOnce/,
    'view-once state is not persisted in Postgres'
  )
  assert.match(
    handlers,
    /isConversationParticipant\(/,
    'view-once uses per-conversation participant proof'
  )
  assert.doesNotMatch(
    handlers,
    /persistedReaderId\s*=\s*[^;]*:\s*userId\b/,
    'no raw userId fallback'
  )

  const uhc = modelBody(schema, 'UserHiddenConversation')
  assert.match(uhc, /userId\s+String\?/, 'userId stays nullable (token-only rows)')
  assert.doesNotMatch(uhc, /@relation\(fields: \[userId\]/, 'sealed userId without a FK to User')
  assert.doesNotMatch(
    modelBody(schema, 'User'),
    /^\s*hiddenConversations\s+UserHiddenConversation\[\]/m,
    'the hiddenConversations back-relation must also be gone'
  )
  const routing = read('../src/utils/routingIdentity.ts')
  assert.match(routing, /sealAtRest\(userId\)/, 'column value = deterministic seal')
  assert.match(
    routing,
    /function readerTagFor[\s\S]*conversationScopedTag\(/,
    'readerTag = conversation-scoped tag'
  )
  assert.doesNotMatch(routing, /randomBytes/, 'readerTag must not have a second random namespace')
  assert.match(
    read('../scripts/privacy-dump-audit.ts'),
    /readerTag: conversationScopedTag\(convId, uid\)/,
    'dump audit seed must fill the required unique readerTag'
  )
  assert.match(
    routing,
    /userHiddenConversation\.deleteMany/,
    'without FK, cleanup on account deletion must be explicit (purgeSealedUserRows)'
  )
  for (const file of [
    '../src/network/realtimeHandlers.ts',
    '../src/routes/messages.ts',
    '../src/routes/conversations.ts'
  ]) {
    assert.doesNotMatch(
      read(file),
      /userHiddenConversation\.upsert\(/,
      `${file}: membership writes must go through upsertMembership`
    )
  }
})

test('D3: authority secrets stored as hashes (tokens)', () => {
  const conversations = read('../src/routes/conversations.ts')
  const groupAccess = read('../src/utils/groupAccess.ts')
  const messages = read('../src/routes/messages.ts')

  assert.match(
    conversations,
    /authSecret: hashCredentialToken\(authSecret\)/,
    'group authSecret = SHA-256 hash'
  )
  assert.match(
    messages,
    /deleteSecret: deleteSecret \? hashCredentialToken\(deleteSecret\) : null/,
    'message deleteSecret = SHA-256 hash'
  )
  assert.doesNotMatch(
    conversations,
    /safeEqualStrings\(conversation\.authSecret/,
    'token comparison via the dual-mode timing-safe helper'
  )
  assert.match(
    groupAccess,
    /credentialTokenMatches\(conversation\.groupState\?\.authSecret/,
    'authSecret is compared via credentialTokenMatches'
  )
  assert.doesNotMatch(
    read('../src/routes/messages.ts'),
    /safeEqualStrings\(message\.deleteSecret/,
    'deleteSecret via the dual-mode helper'
  )
})

test('D5: sessions no longer store IP or userAgent', () => {
  const schema = read('../prisma/schema.prisma')
  const refreshToken = modelBody(schema, 'RefreshToken')

  assert.doesNotMatch(
    refreshToken,
    /^\s*ipAddress\s+\S/m,
    'ipAddress column removed (unkeyed hash = enumerable)'
  )
  assert.doesNotMatch(
    refreshToken,
    /^\s*userAgent\s+\S/m,
    'userAgent column removed (device/browser fingerprint)'
  )
  assert.doesNotMatch(
    refreshToken,
    /crypto_generichash\(32, Buffer\.from\(rawIp\)/,
    'no unkeyed IP hash anymore'
  )

  assert.doesNotMatch(
    read('../src/routes/auth.ts'),
    /data:\s*\{[^}]*ipAddress/,
    'auth.ts: does not write ipAddress to RefreshToken'
  )
})

test('D6/D7: low-entropy identifiers indexed with an env pepper', () => {
  const secrets = read('../src/utils/atRestSecrets.ts')
  assert.match(secrets, /NYX_AT_REST_PEPPER/, 'pepper from env, not from the DB')
  assert.doesNotMatch(
    secrets,
    /prisma/i,
    'the helper must not touch the DB (otherwise the pepper leaks through dumps)'
  )

  assert.match(
    read('../src/routes/auth.ts'),
    /usernameHash: pepperedIdentifier\(usernameHash\)/,
    'blind index username ter-pepper'
  )
  assert.match(
    read('../src/routes/auth.ts'),
    /indexDeviceFingerprint\(req\.headers\['x-nyx-fingerprint'\]\)/,
    'device fingerprint indexed via the helper'
  )
  assert.match(
    read('../src/routes/auth.ts'),
    /function indexDeviceFingerprint[\s\S]*pepperedIdentifier\(/,
    'fingerprint device ter-pepper'
  )

  const envExample = read('../.env.example')
  assert.match(envExample, /NYX_AT_REST_PEPPER=/, 'server/.env.example mendokumentasikan pepper')
})

test('D9/D10 residual: device labels, installation anchor & push endpoints sealed', () => {
  const schema = read('../prisma/schema.prisma')

  const device = modelBody(schema, 'Device')
  assert.doesNotMatch(device, /^\s*name\s+\S/m, 'plaintext Device.name column removed')
  assert.match(device, /^\s*nameSealed\s+String\?/m, 'Device.name is stored sealed')

  assert.doesNotMatch(device, /^\s*installationId\s+\S/m, 'raw installationId removed')
  assert.match(
    device,
    /^\s*installationTag\s+String\?/m,
    'the installation anchor becomes an HMAC tag'
  )
  assert.match(
    read('../src/utils/atRestSecrets.ts'),
    /function deviceInstallationTag/,
    'the installation tag is centralized'
  )

  const push = modelBody(schema, 'PushSubscription')
  assert.doesNotMatch(push, /^\s*endpoint\s+\S/m, 'plaintext endpoint column removed')
  assert.match(push, /^\s*endpointSealed\s+String\s+@unique/m, 'sealed endpoint + still unique')
  assert.match(
    read('../src/routes/auth.ts'),
    /endpointSealed: await sealAtRest\(endpoint\)/,
    'logout deletes push via the sealed value'
  )
  assert.match(
    read('../src/network/realtimeHandlers.ts'),
    /const endpointSealed = await sealAtRest\(endpoint\)/,
    'subscribe looks up the endpoint with the sealed value'
  )
  assert.match(
    read('../src/network/realtimeHandlers.ts'),
    /endpointSealed, p256dh: keys\.p256dh/,
    'new rows use the same seal value'
  )
  assert.match(
    read('../src/utils/sendPushNotification.ts'),
    /openAtRest\(sub\.endpointSealed\)/,
    'the endpoint is opened ONLY when sending a push'
  )
})

test('D11 residual: free-form metadata is no longer persisted', () => {
  const schema = read('../prisma/schema.prisma')
  const conversation = modelBody(schema, 'Conversation')

  assert.doesNotMatch(conversation, /^\s*metadata\s+Json/m, 'metadata Json column removed')

  assert.doesNotMatch(schema, /@default\(cuid\(\)\)/, 'all PK defaults use uuid()')
})
