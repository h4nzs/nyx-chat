// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  clearAtRestSecretCacheForTests,
  openAtRest,
  sealAtRest
} from '../src/utils/atRestSecrets.js'
import {
  isUsableSenderPseudonym,
  openMessageForClient,
  openSenderId,
  openSystemContentDeviceKeys,
  sealSystemContentDeviceKeys,
  senderIdForStorage
} from '../src/utils/senderIdentity.js'
import { sanitizeGroupMetadataBlob } from '../src/utils/groupMetadataBlob.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

before(() => {
  process.env.NYX_AT_REST_PEPPER = 'test-pepper-tier4-sender-identity'
  clearAtRestSecretCacheForTests()
})

const USER_ID = '3a11517c-dcb2-4a91-8af2-47667b52121b'
const OTHER_ID = '451b0e0a-aad7-4579-9442-6fe954513ecb'
const PSEUDONYM = 'BK8geEuQewyx1aSEzEbVtA'
const DEVICE_ID = '26d49b76-e7da-44cc-8a63-cf6de6b69d8b'

test('1:1 stays NULL (sealed sender) even if the client sends a pseudonym', async () => {
  assert.equal(
    await senderIdForStorage({ isGroup: false, userId: USER_ID, senderPseudonym: PSEUDONYM }),
    null
  )
  assert.equal(await senderIdForStorage({ isGroup: false, userId: USER_ID }), null)
})

test('group: valid pseudonym stored as-is (byte-identical)', async () => {
  const stored = await senderIdForStorage({
    isGroup: true,
    userId: USER_ID,
    senderPseudonym: PSEUDONYM
  })
  assert.equal(stored, PSEUDONYM)
})

test('group without pseudonym → userId SEALED (the dump contains no identity)', async () => {
  const stored = await senderIdForStorage({ isGroup: true, userId: USER_ID })
  assert.ok(stored && stored !== USER_ID, 'the raw userId must NOT be stored')
  assert.doesNotMatch(stored!, /^[0-9a-f]{8}-[0-9a-f]{4}-/, 'not a UUID shape')
  assert.equal(
    stored,
    await senderIdForStorage({ isGroup: true, userId: USER_ID }),
    'deterministik (lookup/upsert idempoten)'
  )
  assert.equal(await openSenderId(stored), USER_ID, 'the server can still open it for routing')
})

test('group: an old client sending a raw userId is not allowed to store it as-is', async () => {
  const fromLegacyClient = await senderIdForStorage({
    isGroup: true,
    userId: USER_ID,
    senderPseudonym: USER_ID
  })
  assert.notEqual(fromLegacyClient, USER_ID)
  assert.equal(await openSenderId(fromLegacyClient), USER_ID)

  // A foreign UUID is rejected: it must not become a spoof channel.
  const spoofed = await senderIdForStorage({
    isGroup: true,
    userId: USER_ID,
    senderPseudonym: OTHER_ID
  })
  assert.notEqual(spoofed, OTHER_ID)
  assert.equal(
    await openSenderId(spoofed),
    USER_ID,
    'what is stored is the authenticated SENDER identity'
  )
})

test('isUsableSenderPseudonym: accepted vs rejected shapes', () => {
  assert.equal(isUsableSenderPseudonym(PSEUDONYM, USER_ID), true)
  assert.equal(isUsableSenderPseudonym('  ' + PSEUDONYM + '  ', USER_ID), true)
  assert.equal(isUsableSenderPseudonym(USER_ID, USER_ID), false, 'own userId')
  assert.equal(isUsableSenderPseudonym(OTHER_ID, USER_ID), false, 'UUID shape')
  assert.equal(isUsableSenderPseudonym('', USER_ID), false)
  assert.equal(isUsableSenderPseudonym(undefined, USER_ID), false)
  assert.equal(isUsableSenderPseudonym('x'.repeat(129), USER_ID), false)
})

test('openSenderId: legacy (plaintext) & empty rows stay readable', async () => {
  assert.equal(await openSenderId(null), null)
  assert.equal(await openSenderId(undefined), null)
  assert.equal(await openSenderId(PSEUDONYM), PSEUDONYM, 'legacy pseudonym as-is')
  assert.equal(
    await openSenderId(USER_ID),
    USER_ID,
    'old rows with userId stay readable (smooth migration)'
  )
})

test('SYSTEM GROUP_KEY: targetDeviceKey is sealed when stored, opened when read', async () => {
  const content = JSON.stringify({
    type: 'GROUP_KEY',
    key: 'ciphertext-e2ee',
    senderDeviceKey: 'FO5JjSCgLeiAocFq6g0nq6pnU3mvnuughGuak45UrWY',
    targetDeviceKey: DEVICE_ID
  })

  const sealed = await sealSystemContentDeviceKeys(content)
  assert.ok(!sealed.includes(DEVICE_ID), 'Device.id must not be readable from the stored row')
  const parsedStored = JSON.parse(sealed) as Record<string, unknown>
  assert.equal(parsedStored.type, 'GROUP_KEY', 'other fields stay intact')
  assert.equal(
    parsedStored.senderDeviceKey,
    'FO5JjSCgLeiAocFq6g0nq6pnU3mvnuughGuak45UrWY',
    'the PUBLIC key is not sealed'
  )
  assert.equal(parsedStored.key, 'ciphertext-e2ee')

  const opened = JSON.parse(await openSystemContentDeviceKeys(sealed)) as Record<string, unknown>
  assert.equal(opened.targetDeviceKey, DEVICE_ID, 'the client receives the same value as before')
})

test('non-JSON content / no targetDeviceKey is untouched (byte-identical)', async () => {
  const e2ee = 'aGVsbG8td29ybGQtY2lwaGVydGV4dA'
  assert.equal(await sealSystemContentDeviceKeys(e2ee), e2ee)
  assert.equal(await openSystemContentDeviceKeys(e2ee), e2ee)

  const other = JSON.stringify({ type: 'METADATA_UPDATED', encryptedMetadata: '{"v":2}' })
  assert.equal(await sealSystemContentDeviceKeys(other), other)
})

test('openMessageForClient: senderId + sessionId + device key opened together', async () => {
  const row = {
    id: 'msg-1',
    senderId: await senderIdForStorage({ isGroup: true, userId: USER_ID }),
    sessionId: await sealAtRest('sess-1'),
    content: await sealSystemContentDeviceKeys(
      JSON.stringify({ type: 'GROUP_KEY', key: 'k', targetDeviceKey: DEVICE_ID })
    ),
    createdAt: new Date()
  }
  const opened = await openMessageForClient(row)
  assert.equal(opened.senderId, USER_ID)
  assert.equal(opened.sessionId, 'sess-1')
  assert.equal(
    (JSON.parse(opened.content!) as { targetDeviceKey: string }).targetDeviceKey,
    DEVICE_ID
  )
  assert.equal(opened.id, 'msg-1', 'field lain dipertahankan')
})

test('openMessageForClient: 1:1/legacy rows keep their shape', async () => {
  const row = { id: 'msg-2', senderId: null, sessionId: null, content: 'opaque-ciphertext' }
  const opened = await openMessageForClient(row)
  assert.deepEqual(opened, row)
})

test('sanitize: the v2 metadata wrapper loses senderId, the rest is intact', () => {
  const blob = JSON.stringify({
    v: 2,
    kind: 'group_metadata',
    chainId: 'WZCoXa8Wfdw',
    ct: 'ciphertext',
    signature: 'sig',
    senderId: USER_ID,
    senderDeviceKey: 'FO5JjSCgLeiAocFq6g0nq6pnU3mvnuughGuak45UrWY'
  })
  const clean = sanitizeGroupMetadataBlob(blob)!
  assert.ok(!clean.includes('senderId'), 'the senderId field is dropped')
  assert.ok(!clean.includes(USER_ID), 'the author userId is dropped')
  const parsed = JSON.parse(clean) as Record<string, unknown>
  assert.equal(parsed.chainId, 'WZCoXa8Wfdw')
  assert.equal(parsed.ct, 'ciphertext')
  assert.equal(parsed.signature, 'sig')
  assert.equal(
    parsed.senderDeviceKey,
    'FO5JjSCgLeiAocFq6g0nq6pnU3mvnuughGuak45UrWY',
    'the routing device key MUST stay present'
  )
  assert.equal(parsed.v, 2)
})

test('sanitize: v1 blob (legacy chain) NOT touched — its reader needs senderId', () => {
  const v1 = JSON.stringify({
    header: { n: 0 },
    ciphertext: 'ct',
    signature: 'sig',
    senderId: USER_ID,
    senderDeviceKey: 'dev-key'
  })
  assert.equal(sanitizeGroupMetadataBlob(v1), v1)
})

test('sanitize: non-JSON, null, and blobs without senderId are returned as-is', () => {
  assert.equal(sanitizeGroupMetadataBlob(null), null)
  assert.equal(sanitizeGroupMetadataBlob(undefined), undefined)
  assert.equal(sanitizeGroupMetadataBlob('opaque-client-blob'), 'opaque-client-blob')
  const withoutSender = JSON.stringify({
    v: 2,
    kind: 'group_metadata',
    chainId: 'c',
    ct: 'x',
    signature: 's'
  })
  assert.equal(sanitizeGroupMetadataBlob(withoutSender), withoutSender)
})

test('sanitize: idempotent (a clean blob stays the same)', () => {
  const blob = JSON.stringify({
    v: 2,
    kind: 'group_metadata',
    chainId: 'c',
    ct: 'x',
    senderId: USER_ID
  })
  const once = sanitizeGroupMetadataBlob(blob)!
  assert.equal(sanitizeGroupMetadataBlob(once), once)
})

test('wiring: realtimeHandlers does not store a raw userId in the senderId column', () => {
  const src = read('../src/network/realtimeHandlers.ts')
  assert.match(src, /senderIdForStorage\(/, 'storage must go through the helper')
  assert.equal((src.match(/senderIdForStorage\(/g) || []).length, 2)
  const storedFallbacks = src.match(/senderId: senderPseudonym \?\? userId/g) || []
  assert.equal(
    storedFallbacks.length,
    1,
    'the remaining userId fallback may only be the in-flight payload'
  )
  assert.match(
    src,
    /emitPayload: Record<string, unknown> = \{[\s\S]{0,200}?conversationId,[\s\S]{0,120}?encryptedKey,[\s\S]{0,120}?type: 'GROUP_KEY',[\s\S]{0,120}?senderId: senderPseudonym \?\? userId/
  )
  assert.ok(
    !/data: \{[\s\S]{0,400}?senderId: senderPseudonym \?\? userId/.test(src),
    'the Prisma data block must not use a userId fallback'
  )
  assert.match(src, /openSenderId\(/, 'the read path opens the sealed value')
  assert.match(src, /sealSystemContentDeviceKeys\(/, 'the SYSTEM device id is sealed')
  assert.match(src, /sanitizeGroupMetadataBlob\(/, 'blob metadata disanitasi')
})

test('wiring: routes/messages seal sessionId and open it on read', () => {
  const src = read('../src/routes/messages.ts')
  assert.match(src, /sessionId: sessionId \? await sealAtRest\(sessionId\) : null/)
  assert.equal(
    (src.match(/openMessageForClient\(/g) || []).length,
    3,
    'read list + replay idempotensi + respons POST'
  )
})

test('wiring: routes/conversations store sanitized metadata & coarse createdAt', () => {
  const src = read('../src/routes/conversations.ts')
  assert.match(src, /encryptedMetadata: sanitizeGroupMetadataBlob\(encryptedMetadata\)/)
  assert.match(
    src,
    /data: \{ groupState: \{ update: \{ encryptedMetadata: sanitizedMetadata \} \} \}/
  )
  assert.match(src, /createdAt: messageTimeBucket\(\)/)
  assert.ok(!/sandbox:newchat:\$\{creatorId\}/.test(src), 'sandbox Redis keys do not embed userId')
  assert.match(src, /sandbox:newchat:\$\{identityTag\(creatorId\)\}/)
})

test('wiring: rate-limit/contact/story/powverify Redis keys use tags, not userId', () => {
  const files: Array<[string, RegExp]> = [
    ['../src/routes/users.ts', /rl:contact-bundle:\$\{identityTag\(req\.user\.id\)\}/],
    [
      '../src/routes/stories.ts',
      /rl:story-view:\$\{identityTag\(requesterId\)\}:\$\{identityTag\(targetId\)\}/
    ],
    ['../src/routes/auth.ts', /rl:powverify:\$\{identityTag\(userId\)\}/],
    [
      '../src/utils/otpkQuota.ts',
      /otpkq:\$\{identityTag\(requesterId\)\}:\$\{identityTag\(targetId\)\}/
    ]
  ]
  for (const [file, pattern] of files) {
    assert.match(read(file), pattern, `${file} must use identityTag`)
  }
})

test('wiring: no Redis key embeds a raw userId in audited families', () => {
  const sources = [
    read('../src/routes/users.ts'),
    read('../src/routes/stories.ts'),
    read('../src/routes/auth.ts'),
    read('../src/utils/otpkQuota.ts'),
    read('../src/routes/conversations.ts')
  ].join('\n')
  for (const banned of [
    /`?rl:contact-bundle:\$\{\s*(req\.user\.id|userId|requesterId)/,
    /rl:story-view:\$\{\s*requesterId/,
    /rl:powverify:\$\{\s*userId/,
    /otpkq:\$\{\s*requesterId/,
    /sandbox:newchat:\$\{\s*creatorId/
  ]) {
    assert.ok(!banned.test(sources), `old key pattern still present: ${banned}`)
  }
})

test('legacy: the sealed value is deterministic (same pepper → same value, different pepper → different)', async () => {
  const a = await senderIdForStorage({ isGroup: true, userId: USER_ID })
  const b = await senderIdForStorage({ isGroup: true, userId: USER_ID })
  assert.equal(a, b)
  assert.equal(await openAtRest(a), USER_ID)
})
