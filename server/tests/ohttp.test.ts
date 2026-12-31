// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  OHTTP_AEAD_AES256_GCM,
  OHTTP_KDF_SHA256,
  OHTTP_KEM_P256_SHA256,
  OHTTP_KEM_XWING,
  OHTTP_KEY_ID,
  OHTTP_XWING_ACCEPT,
  OHTTP_XWING_KEY_ID,
  OHTTP_KT_SEARCH_MAX_BODY_BYTES,
  OHTTP_INVITE_CLAIM_MAX_BODY_BYTES,
  OHTTP_MAILBOX_POST_MAX_BODY_BYTES,
  OHTTP_MAILBOX_PULL_MAX_BODY_BYTES,
  OHTTP_MAILBOX_CREDENTIAL_MAX_BODY_BYTES,
  OHTTP_MAX_MESSAGE_BYTES,
  OHTTP_PREVIEW_ALLOWLIST,
  OHTTP_PREVIEW_MAX_BODY_BYTES,
  OHTTP_SYNC_MAX_BODY_BYTES,
  OhttpError,
  assertOhttpKeyPair,
  decodeBinaryHttpRequest,
  decodeBinaryHttpResponse,
  decodeOhttpKeyConfigCollection,
  decapsulateOhttpRequest,
  encodeBinaryHttpRequest,
  encodeBinaryHttpResponse,
  encodeOhttpKeyConfigCollection,
  encapsulateOhttpRequest,
  encapsulateOhttpRequestWithRandomness,
  generateOhttpKeyPair,
  isOhttpTargetAllowed,
  ohttpBodyLimitFor,
  sanitizeOhttpForwardHeaders,
  type OhttpRequest
} from '@nyx/shared'
import jwt from 'jsonwebtoken'
import express from 'express'
import { createServer, type Server } from 'node:http'
import createOhttpRouter from '../src/routes/ohttp.js'
import { createOhttpRelayApp } from '../src/ohttp/relayApp.js'
import { loadOhttpConfig, type OhttpConfig } from '../src/ohttp/config.js'
import { handleOhttpGateway } from '../src/ohttp/gateway.js'
import {
  OHTTP_CLIENT_TAG_HEADER,
  OHTTP_INTERNAL_HEADER,
  invalidTrustedProxyReason,
  ohttpClientAddress,
  setOhttpInternalToken
} from '../src/ohttp/clientTag.js'
import {
  OHTTP_TOKEN_TTL_SEC,
  isOhttpScopeRequestAllowed,
  signOhttpToken
} from '../src/utils/ohttpToken.js'

function hexBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'))
}
import { env } from '../src/config.js'

const sampleRequest: OhttpRequest = {
  method: 'GET',
  scheme: 'https',
  authority: 'nyx.example',
  path: '/api/users/search?q=abc',
  headers: [
    ['cookie', 'session=secret'],
    ['x-nyx-installation-id', 'install-1']
  ],
  content: new Uint8Array()
}

function publicConfigFor(keyId: number, publicKey: Uint8Array, kemId = OHTTP_KEM_P256_SHA256) {
  return {
    keyId,
    kemId,
    kdfId: OHTTP_KDF_SHA256,
    aeadId: OHTTP_AEAD_AES256_GCM,
    publicKey
  }
}

async function makeConfig(keyCount = 1, hybrid = false): Promise<OhttpConfig> {
  const keys = []
  const publicConfigs = []
  for (let index = 0; index < keyCount; index += 1) {
    const keyPair = await generateOhttpKeyPair()
    const keyId = OHTTP_KEY_ID + index
    keys.push({ keyId, privateKey: keyPair.privateKey })
    publicConfigs.push(publicConfigFor(keyId, keyPair.publicKey))
  }
  const pqPublicConfigs = []
  if (hybrid) {
    const keyPair = await generateOhttpKeyPair(OHTTP_KEM_XWING)
    keys.push({ keyId: OHTTP_XWING_KEY_ID, privateKey: keyPair.privateKey })
    pqPublicConfigs.push(publicConfigFor(OHTTP_XWING_KEY_ID, keyPair.publicKey, OHTTP_KEM_XWING))
  }
  return {
    keys,
    publicConfigs,
    pqPublicConfigs,
    relayTarget: 'http://127.0.0.1:4000/api/ohttp/gateway'
  }
}

test('binary HTTP: request known-length round-trip (method/scheme/authority/path/header)', () => {
  const decoded = decodeBinaryHttpRequest(encodeBinaryHttpRequest(sampleRequest))
  assert.equal(decoded.method, 'GET')
  assert.equal(decoded.scheme, 'https')
  assert.equal(decoded.authority, 'nyx.example')
  assert.equal(decoded.path, '/api/users/search?q=abc')
  assert.deepEqual(decoded.headers, sampleRequest.headers)
  assert.equal(decoded.content.length, 0)
})

test('binary HTTP: response known-length round-trip', () => {
  const body = new TextEncoder().encode('{"ok":true}')
  const decoded = decodeBinaryHttpResponse(
    encodeBinaryHttpResponse({
      status: 200,
      headers: [['content-type', 'application/json']],
      content: body
    })
  )
  assert.equal(decoded.status, 200)
  assert.deepEqual(decoded.headers, [['content-type', 'application/json']])
  assert.deepEqual(Array.from(decoded.content), Array.from(body))
})

test('binary HTTP: wrong framing indicator rejected', () => {
  const responseBytes = encodeBinaryHttpResponse({
    status: 200,
    headers: [],
    content: new Uint8Array()
  })
  assert.throws(() => decodeBinaryHttpRequest(responseBytes), OhttpError)
  const requestBytes = encodeBinaryHttpRequest(sampleRequest)
  assert.throws(() => decodeBinaryHttpResponse(requestBytes), OhttpError)
})

test('key config: collection round-trip keeps key id + public key', async () => {
  const config = await makeConfig()
  const [decoded] = decodeOhttpKeyConfigCollection(
    encodeOhttpKeyConfigCollection(config.publicConfigs)
  )
  assert.ok(decoded)
  assert.equal(decoded.keyId, OHTTP_KEY_ID)
  assert.equal(decoded.kemId, OHTTP_KEM_P256_SHA256)
  assert.equal(decoded.aeadId, OHTTP_AEAD_AES256_GCM)
  assert.deepEqual(Array.from(decoded.publicKey), Array.from(config.publicConfigs[0]!.publicKey))
})

test('key config: X-Wing round-trip uses a 1216-byte public key', async () => {
  const config = await makeConfig(1, true)
  const [decoded] = decodeOhttpKeyConfigCollection(
    encodeOhttpKeyConfigCollection(config.pqPublicConfigs)
  )
  assert.ok(decoded)
  assert.equal(decoded.kemId, OHTTP_KEM_XWING)
  assert.equal(decoded.keyId, OHTTP_XWING_KEY_ID)
  assert.equal(decoded.publicKey.length, 1216)
})

test('key config: two-slot rotation is published and both can be used', async () => {
  const config = await makeConfig(2)
  const collection = encodeOhttpKeyConfigCollection(config.publicConfigs)
  const decoded = decodeOhttpKeyConfigCollection(collection)
  assert.deepEqual(
    decoded.map((item) => item.keyId),
    [OHTTP_KEY_ID, OHTTP_KEY_ID + 1]
  )

  for (const publicConfig of decoded) {
    const client = await encapsulateOhttpRequest(publicConfig, sampleRequest)
    const response = await client.openResponse(
      await handleOhttpGateway(config, client.body, async () => ({
        status: 200,
        headers: [],
        content: new Uint8Array()
      }))
    )
    assert.equal(response.status, 200)
  }
})

test('gateway: X-Wing request/response round-trip (enc 1120 byte)', async () => {
  const config = await makeConfig(1, true)
  const client = await encapsulateOhttpRequest(config.pqPublicConfigs[0]!, sampleRequest)
  assert.ok(client.body.length > 7 + 1120 + 16)
  const response = await client.openResponse(
    await handleOhttpGateway(config, client.body, async () => ({
      status: 200,
      headers: [['content-type', 'application/json']],
      content: new TextEncoder().encode('{"pq":true}')
    }))
  )
  assert.equal(response.status, 200)
  assert.equal(new TextDecoder().decode(response.content), '{"pq":true}')
})

test('gateway: unknown key id rejected as an invalid request', async () => {
  const config = await makeConfig()
  const staleKey = await generateOhttpKeyPair()
  const client = await encapsulateOhttpRequest(
    publicConfigFor(OHTTP_KEY_ID + 7, staleKey.publicKey),
    sampleRequest
  )
  await assert.rejects(
    () =>
      handleOhttpGateway(config, client.body, async () => ({
        status: 200,
        headers: [],
        content: new Uint8Array()
      })),
    /unknown key id/
  )
})

test('allowlist: only narrow targets may pass the gateway', () => {
  assert.equal(isOhttpTargetAllowed('GET', '/api/users/search'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/keys/prekey-bundle/user-1'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/users/search'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir/a/manifest'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir/a/manifest?shard=0'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/pir/a/query'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir/a/query'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/pir/a/manifest'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir/query'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir//manifest'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/pir/ABCD/manifest'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/admin/cleanup'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/ohttp/gateway'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/groups/sync'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/groups/sync'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/groups/sync/anything'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/groups/invites/claim'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/groups/invites/claim'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/groups/invites/claim/extra'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/conversations/invites'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/groups/conv-1/mailbox'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/post'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/mailbox/post'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/pull'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/mailbox/pull'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/post/extra'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/conv-1'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/credential'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/push'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/mailbox/credential'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/mailbox/credential/extra'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/keys/kt/search'), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/keys/kt/search'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/keys/kt/search/anything'), false)

  assert.equal(isOhttpTargetAllowed('GET', '/api/presence/c1'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/presence/c1/poll'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/presence/c1/typing'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/presence/c1/away'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/presence/c1'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/presence/c1/poll'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/presence/c1/typing/extra'), false)

  assert.equal(isOhttpTargetAllowed('POST', '/api/messages'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/messages'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/messages/c1'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/messages/c1'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/messages/c1?limit=250'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/messages/c1/ack'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/messages/c1/receipts'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/messages/c1/receipts'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/messages/c1/view-once-opened'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/messages/c1/ack'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/messages/c1/ack/extra'), false)
  assert.equal(isOhttpTargetAllowed('DELETE', '/api/messages/m1'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/previews'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/previews/image'), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/previews', OHTTP_PREVIEW_ALLOWLIST), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/previews/image', OHTTP_PREVIEW_ALLOWLIST), true)
  assert.equal(isOhttpTargetAllowed('GET', '/api/previews', OHTTP_PREVIEW_ALLOWLIST), false)
  assert.equal(isOhttpTargetAllowed('POST', '/api/previews/extra', OHTTP_PREVIEW_ALLOWLIST), false)
  assert.equal(ohttpBodyLimitFor('/api/previews'), OHTTP_PREVIEW_MAX_BODY_BYTES)
  assert.equal(ohttpBodyLimitFor('/api/previews/image'), OHTTP_PREVIEW_MAX_BODY_BYTES)
  assert.equal(isOhttpTargetAllowed('GET', '/api/conversations/c1/metadata'), true)
  assert.equal(isOhttpTargetAllowed('POST', '/api/conversations/c1/metadata'), false)
  assert.equal(isOhttpTargetAllowed('GET', '/api/conversations/c1/membership-token'), false)
})

test('gateway: mailbox credential bodies have their own limit', async () => {
  for (const [path, limit] of [
    ['/api/groups/invites/claim', OHTTP_INVITE_CLAIM_MAX_BODY_BYTES],
    ['/api/mailbox/credential', OHTTP_MAILBOX_CREDENTIAL_MAX_BODY_BYTES],
    ['/api/mailbox/push', OHTTP_MAILBOX_CREDENTIAL_MAX_BODY_BYTES]
  ] as const) {
    const config = await makeConfig()
    const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
      ...sampleRequest,
      method: 'POST',
      path,
      content: new Uint8Array(limit + 1).fill(0x61)
    })
    let dispatched = false
    const encapsulatedResponse = await handleOhttpGateway(config, client.body, async () => {
      dispatched = true
      return { status: 200, headers: [], content: new Uint8Array() }
    })
    const response = await client.openResponse(encapsulatedResponse)
    assert.equal(dispatched, false)
    assert.equal(response.status, 413)
  }
})

test('gateway: mailbox post body near the 1 MB limit reaches the dispatcher', async () => {
  const config = await makeConfig()
  const content = new Uint8Array(OHTTP_MAILBOX_POST_MAX_BODY_BYTES - 1024).fill(0x61)
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/mailbox/post',
    content
  })
  let received = 0
  const encapsulatedResponse = await handleOhttpGateway(config, client.body, async (request) => {
    received = request.content.length
    return { status: 201, headers: [], content: new Uint8Array() }
  })
  const response = await client.openResponse(encapsulatedResponse)
  assert.equal(received, content.length)
  assert.equal(response.status, 201)
})

test('gateway: mailbox routes have their own body limits and drop the relay client tag', async () => {
  for (const [path, limit] of [
    ['/api/mailbox/post', OHTTP_MAILBOX_POST_MAX_BODY_BYTES],
    ['/api/mailbox/pull', OHTTP_MAILBOX_PULL_MAX_BODY_BYTES]
  ] as const) {
    const config = await makeConfig()
    const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
      ...sampleRequest,
      method: 'POST',
      path,
      content: new Uint8Array(limit + 1).fill(0x61)
    })
    let dispatched = false
    const encapsulatedResponse = await handleOhttpGateway(config, client.body, async () => {
      dispatched = true
      return { status: 200, headers: [], content: new Uint8Array() }
    })
    const response = await client.openResponse(encapsulatedResponse)
    assert.equal(dispatched, false)
    assert.equal(response.status, 413)
  }

  const config = await makeConfig()
  const sealedClient = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/mailbox/pull',
    content: new TextEncoder().encode('{}')
  })
  let sealedHeaders: [string, string][] = []
  const sealedResponse = await sealedClient.openResponse(
    await handleOhttpGateway(
      { ...config, internalToken: 't'.repeat(32) },
      sealedClient.body,
      async (request) => {
        sealedHeaders = request.headers
        return { status: 200, headers: [], content: new Uint8Array() }
      },
      undefined,
      { clientTag: 'relay-client-tag-1234' }
    )
  )
  assert.equal(sealedResponse.status, 200)
  assert.equal(
    sealedHeaders.some(
      ([name]) =>
        name === OHTTP_CLIENT_TAG_HEADER ||
        name === OHTTP_INTERNAL_HEADER ||
        name.toLowerCase() === 'authorization'
    ),
    false,
    'sealed mailbox paths must not receive the relay JWT'
  )

  const authClient = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/groups/sync',
    content: new TextEncoder().encode('{}')
  })
  const authResponse = await authClient.openResponse(
    await handleOhttpGateway(
      { ...config, internalToken: 't'.repeat(32) },
      authClient.body,
      async (request) => {
        assert.ok(
          request.headers.some(
            ([name, value]) => name.toLowerCase() === 'authorization' && value === 'Bearer relay'
          )
        )
        return { status: 200, headers: [], content: new Uint8Array() }
      },
      undefined,
      { injectedAuthorization: 'Bearer relay' }
    )
  )
  assert.equal(authResponse.status, 200)

  const syncClient = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/groups/sync',
    content: new TextEncoder().encode('{}')
  })
  let syncHeaders: [string, string][] = []
  await syncClient.openResponse(
    await handleOhttpGateway(
      { ...config, internalToken: 't'.repeat(32) },
      syncClient.body,
      async (request) => {
        syncHeaders = request.headers
        return { status: 200, headers: [], content: new Uint8Array() }
      },
      undefined,
      { clientTag: 'relay-client-tag-1234' }
    )
  )
  assert.equal(
    syncHeaders.some(([name]) => name === OHTTP_CLIENT_TAG_HEADER),
    true
  )
})

test('gateway: sync body over 64 KB rejected with encrypted 413', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/groups/sync',
    content: new Uint8Array(OHTTP_SYNC_MAX_BODY_BYTES + 1).fill(0x61)
  })
  let dispatched = false
  const encapsulatedResponse = await handleOhttpGateway(config, client.body, async () => {
    dispatched = true
    return { status: 200, headers: [], content: new Uint8Array() }
  })
  const response = await client.openResponse(encapsulatedResponse)
  assert.equal(dispatched, false)
  assert.equal(response.status, 413)
  assert.match(new TextDecoder().decode(response.content), /OHTTP_BODY_TOO_LARGE/)
})

test('gateway: KT search body over 4 KB rejected with encrypted 413', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    method: 'POST',
    path: '/api/keys/kt/search',
    content: new Uint8Array(OHTTP_KT_SEARCH_MAX_BODY_BYTES + 1).fill(0x61)
  })
  let dispatched = false
  const encapsulatedResponse = await handleOhttpGateway(config, client.body, async () => {
    dispatched = true
    return { status: 200, headers: [], content: new Uint8Array() }
  })
  const response = await client.openResponse(encapsulatedResponse)
  assert.equal(dispatched, false)
  assert.equal(response.status, 413)
  assert.match(new TextDecoder().decode(response.content), /OHTTP_BODY_TOO_LARGE/)
})

test('gateway: network identity headers are stripped before dispatch', () => {
  const filtered = sanitizeOhttpForwardHeaders([
    ['cookie', 'session=secret'],
    ['x-forwarded-for', '203.0.113.9'],
    ['cf-connecting-ip', '203.0.113.9'],
    ['authorization', 'Bearer abc']
  ])
  assert.deepEqual(filtered, [
    ['cookie', 'session=secret'],
    ['authorization', 'Bearer abc']
  ])
})

test('config: on by default, misconfiguration fails hard, explicit 0 = off', async () => {
  assert.throws(() => loadOhttpConfig({}), /OHTTP_PRIVATE_KEY is required/)
  assert.equal(loadOhttpConfig({ OHTTP_ENABLED: '0' }), null)
  const keyPair = await generateOhttpKeyPair()
  const config = loadOhttpConfig({
    OHTTP_ENABLED: '1',
    OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
    OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url')
  })
  assert.ok(config)
  assert.equal(config.keys.length, 1)
  assert.deepEqual(config.pqPublicConfigs, [])
  await assertOhttpKeyPair(config.keys[0]!.privateKey, config.publicConfigs[0]!.publicKey)

  const xwing = await generateOhttpKeyPair(OHTTP_KEM_XWING)
  const hybrid = loadOhttpConfig({
    OHTTP_ENABLED: '1',
    OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
    OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url'),
    OHTTP_XWING_PRIVATE_KEY: Buffer.from(xwing.privateKey).toString('base64url'),
    OHTTP_XWING_PUBLIC_KEY: Buffer.from(xwing.publicKey).toString('base64url')
  })
  assert.ok(hybrid)
  assert.equal(hybrid.keys.length, 2)
  assert.equal(hybrid.pqPublicConfigs[0]?.kemId, OHTTP_KEM_XWING)
  assert.equal(hybrid.pqPublicConfigs[0]?.publicKey.length, 1216)
  await assertOhttpKeyPair(
    hybrid.keys[1]!.privateKey,
    hybrid.pqPublicConfigs[0]!.publicKey,
    OHTTP_KEM_XWING
  )
  assert.throws(
    () =>
      loadOhttpConfig({
        OHTTP_ENABLED: '1',
        OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
        OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url'),
        OHTTP_XWING_PRIVATE_KEY: Buffer.from(xwing.privateKey).toString('base64url')
      }),
    /OHTTP_XWING_PRIVATE_KEY and OHTTP_XWING_PUBLIC_KEY/
  )

  assert.throws(
    () =>
      loadOhttpConfig({
        OHTTP_ENABLED: '1',
        OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
        OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url'),
        OHTTP_NEXT_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url')
      }),
    /must be set together/
  )

  const next = await generateOhttpKeyPair()
  const rotated = loadOhttpConfig({
    OHTTP_ENABLED: '1',
    OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
    OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url'),
    OHTTP_NEXT_PRIVATE_KEY: Buffer.from(next.privateKey).toString('base64url'),
    OHTTP_NEXT_PUBLIC_KEY: Buffer.from(next.publicKey).toString('base64url')
  })
  assert.ok(rotated)
  assert.deepEqual(
    rotated.publicConfigs.map((item) => item.keyId),
    [OHTTP_KEY_ID, OHTTP_KEY_ID + 1]
  )
})

test('config: the token-off internal token is deterministic across workers (F-06)', async () => {
  const keyPair = await generateOhttpKeyPair()
  const base = {
    OHTTP_ENABLED: '1',
    OHTTP_PRIVATE_KEY: Buffer.from(keyPair.privateKey).toString('base64url'),
    OHTTP_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64url'),
    OHTTP_TOKEN_MODE: 'off',
    JWT_SECRET: 'jwt-secret-the-same-on-every-worker'
  }

  const a = loadOhttpConfig(base)
  const b = loadOhttpConfig(base)
  assert.ok(a?.internalToken)
  assert.equal(a!.internalToken, b!.internalToken)

  const explicit = loadOhttpConfig({ ...base, OHTTP_INTERNAL_TOKEN: 'e'.repeat(32) })
  assert.equal(explicit!.internalToken, 'e'.repeat(32))

  assert.throws(
    () => loadOhttpConfig({ ...base, JWT_SECRET: '' }),
    /OHTTP_INTERNAL_TOKEN or JWT_SECRET/
  )
  assert.throws(
    () => loadOhttpConfig({ ...base, OHTTP_INTERNAL_TOKEN: 'short' }),
    /must be at least 32 characters/
  )

  const on = loadOhttpConfig({ ...base, OHTTP_TOKEN_MODE: 'on' })
  assert.equal(on!.internalToken, undefined)
})

test('gateway: encrypted request opened, dispatched, and the response can be opened by the client', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, sampleRequest)
  assert.ok(client.body.length > 0)
  assert.ok(client.body.length <= OHTTP_MAX_MESSAGE_BYTES)

  let seenPath = ''
  const encapsulatedResponse = await handleOhttpGateway(config, client.body, async (request) => {
    seenPath = request.path
    assert.equal(request.method, 'GET')
    return {
      status: 200,
      headers: [['content-type', 'application/json']],
      content: new TextEncoder().encode('{"users":[]}')
    }
  })

  const response = await client.openResponse(encapsulatedResponse)
  assert.equal(seenPath, '/api/users/search?q=abc')
  assert.equal(response.status, 200)
  assert.equal(new TextDecoder().decode(response.content), '{"users":[]}')
})

test('gateway: a target outside the allowlist gets an encrypted 403 and dispatch is not called', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    path: '/api/admin/cleanup'
  })
  let dispatched = false
  const encapsulatedResponse = await handleOhttpGateway(config, client.body, async () => {
    dispatched = true
    return { status: 200, headers: [], content: new Uint8Array() }
  })
  const response = await client.openResponse(encapsulatedResponse)
  assert.equal(dispatched, false)
  assert.equal(response.status, 403)
  assert.match(new TextDecoder().decode(response.content), /OHTTP_TARGET_NOT_ALLOWED/)
})

test('gateway: a modified envelope is rejected (fail-closed)', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, sampleRequest)
  const tampered = client.body.slice()
  tampered[tampered.length - 1] ^= 0xff
  await assert.rejects(
    () =>
      handleOhttpGateway(config, tampered, async () => ({
        status: 200,
        headers: [],
        content: new Uint8Array()
      })),
    OhttpError
  )
})

test('config route: old clients stay P-256, hybrid clients get X-Wing', async () => {
  const config = await makeConfig(1, true)
  const app = express()
  app.use('/api/ohttp', createOhttpRouter(config))
  const server: Server = await new Promise((resolve) => {
    const instance = createServer(app).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const classicResponse = await fetch(`${base}/api/ohttp/config`)
    const classic = decodeOhttpKeyConfigCollection(
      new Uint8Array(await classicResponse.arrayBuffer())
    )
    assert.equal(classic[0]?.kemId, OHTTP_KEM_P256_SHA256)
    assert.match(classicResponse.headers.get('vary') ?? '', /Accept/i)

    const hybridResponse = await fetch(`${base}/api/ohttp/config`, {
      headers: { accept: OHTTP_XWING_ACCEPT }
    })
    const hybrid = decodeOhttpKeyConfigCollection(
      new Uint8Array(await hybridResponse.arrayBuffer())
    )
    assert.equal(hybrid[0]?.kemId, OHTTP_KEM_XWING)
    assert.equal(hybrid[0]?.keyId, OHTTP_XWING_KEY_ID)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('token carriage: short-lived, ohttp scope, only for allowlisted GET targets', () => {
  const token = signOhttpToken({ userId: 'user-1', deviceId: 'dev-1', jti: 'jti-1' })
  const payload = jwt.verify(token, env.jwtSecret) as Record<string, unknown>
  assert.equal(payload.scope, 'ohttp')
  assert.equal(payload.aud, 'ohttp')
  assert.equal(payload.id, 'user-1')
  assert.equal(payload.jti, 'jti-1')
  assert.equal(Number(payload.exp) - Number(payload.iat), OHTTP_TOKEN_TTL_SEC)

  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/users/search?q=abc'), true)
  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/keys/prekey-bundle/u1'), true)
  assert.equal(isOhttpScopeRequestAllowed('POST', '/api/users/search'), false)
  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/messages'), false)
  assert.equal(isOhttpScopeRequestAllowed('POST', '/api/messages'), false)
  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/messages/c1'), false)
  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/conversations/c1/metadata'), true)
  assert.equal(isOhttpScopeRequestAllowed('GET', '/api/admin/cleanup'), false)
  assert.equal(isOhttpScopeRequestAllowed('POST', '/api/groups/sync'), true)
  assert.equal(isOhttpScopeRequestAllowed('POST', '/api/groups/sync/other'), false)
})

test('real relay: client → relay → gateway → dispatch → response opened', async () => {
  const config = await makeConfig()
  let received: OhttpRequest | null = null
  const app = express()
  app.use(
    '/api/ohttp',
    createOhttpRouter(config, {
      dispatch: async (request) => {
        received = request
        return {
          status: 200,
          headers: [['content-type', 'application/json']],
          content: new TextEncoder().encode('{"users":[]}')
        }
      }
    })
  )

  const server: Server = await new Promise((resolve) => {
    const instance = createServer(app).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  ;(config as { relayTarget: string }).relayTarget = `${base}/api/ohttp/gateway`

  try {
    const configResponse = await fetch(`${base}/api/ohttp/config`)
    assert.equal(configResponse.status, 200)
    assert.equal(
      configResponse.headers.get('content-type')?.includes('application/ohttp-keys'),
      true
    )
    const published = decodeOhttpKeyConfigCollection(
      new Uint8Array(await configResponse.arrayBuffer())
    )
    assert.equal(published[0]?.keyId, OHTTP_KEY_ID)

    const client = await encapsulateOhttpRequest(published[0]!, {
      ...sampleRequest,
      headers: [
        ['authorization', 'Bearer scoped-token'],
        ['x-forwarded-for', '203.0.113.9']
      ]
    })
    const relayResponse = await fetch(`${base}/api/ohttp/relay`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req' },
      body: Buffer.from(client.body)
    })
    assert.equal(relayResponse.status, 200)
    assert.equal(relayResponse.headers.get('content-type')?.includes('message/ohttp-res'), true)

    const opened = await client.openResponse(new Uint8Array(await relayResponse.arrayBuffer()))
    assert.equal(opened.status, 200)
    assert.equal(new TextDecoder().decode(opened.content), '{"users":[]}')
    assert.ok(received)
    const forwardedHeaders = (received as OhttpRequest).headers.map(([name]) => name.toLowerCase())
    assert.deepEqual(forwardedHeaders, ['authorization'])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('relay token-off: auth guard, server prints the token, client cookies not forwarded', async () => {
  const config: OhttpConfig = {
    ...(await makeConfig()),
    tokenMode: 'off',
    internalToken: 'internal-secret'
  }
  let received: OhttpRequest | null = null
  const app = express()
  app.use(
    '/api/ohttp',
    createOhttpRouter(config, {
      relayGuards: [
        (req, _res, next) => {
          req.user = { id: 'user-1' }
          req.deviceId = 'dev-1'
          next()
        }
      ],
      dispatch: async (request) => {
        received = request
        return {
          status: 200,
          headers: [['content-type', 'application/json']],
          content: new TextEncoder().encode('{"users":[]}')
        }
      }
    })
  )

  const server: Server = await new Promise((resolve) => {
    const instance = createServer(app).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  ;(config as { relayTarget: string }).relayTarget = `${base}/api/ohttp/gateway`

  try {
    const configResponse = await fetch(`${base}/api/ohttp/config`)
    const published = decodeOhttpKeyConfigCollection(
      new Uint8Array(await configResponse.arrayBuffer())
    )
    const client = await encapsulateOhttpRequest(published[0]!, {
      ...sampleRequest,
      headers: [
        ['authorization', 'Bearer client-forged'],
        ['cookie', 'session=secret']
      ]
    })

    const relayResponse = await fetch(`${base}/api/ohttp/relay`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req' },
      body: Buffer.from(client.body)
    })
    assert.equal(relayResponse.status, 200)
    const opened = await client.openResponse(new Uint8Array(await relayResponse.arrayBuffer()))
    assert.equal(opened.status, 200)

    assert.ok(received)
    const forwarded = (received as OhttpRequest).headers
    assert.deepEqual(
      forwarded.map(([name]) => name.toLowerCase()),
      ['authorization']
    )
    const authorization = forwarded.find(([name]) => name.toLowerCase() === 'authorization')?.[1]
    assert.match(authorization ?? '', /^Bearer /)
    const payload = jwt.verify(authorization!.slice('Bearer '.length), env.jwtSecret) as Record<
      string,
      unknown
    >
    assert.equal(payload.id, 'user-1')
    assert.equal(payload.deviceId, 'dev-1')
    assert.equal(payload.scope, 'ohttp')

    const direct = await fetch(`${base}/api/ohttp/gateway`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req' },
      body: Buffer.from(client.body)
    })
    assert.equal(direct.status, 403)
    assert.match(await direct.text(), /OHTTP_GATEWAY_FORBIDDEN/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('gateway: the relay client tag is forwarded, claims from inside the envelope are dropped', async () => {
  const config: OhttpConfig = {
    ...(await makeConfig()),
    internalToken: 'internal-secret'
  }
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    headers: [
      [OHTTP_INTERNAL_HEADER, 'internal-palsu'],
      [OHTTP_CLIENT_TAG_HEADER, 'fake-tag-from-envelope']
    ]
  })

  let received: OhttpRequest | null = null
  await handleOhttpGateway(
    config,
    client.body,
    async (request) => {
      received = request
      return { status: 200, headers: [], content: new Uint8Array() }
    },
    undefined,
    { clientTag: 'tag-from-relay' }
  )

  const headers = (received as OhttpRequest).headers
  const matching = (name: string) => headers.filter(([key]) => key.toLowerCase() === name)
  assert.deepEqual(matching(OHTTP_CLIENT_TAG_HEADER), [[OHTTP_CLIENT_TAG_HEADER, 'tag-from-relay']])
  assert.deepEqual(matching(OHTTP_INTERNAL_HEADER), [[OHTTP_INTERNAL_HEADER, 'internal-secret']])
})

test('gateway: the client tag is not forwarded when the relay does not sign it', async () => {
  const config = await makeConfig()
  const client = await encapsulateOhttpRequest(config.publicConfigs[0]!, {
    ...sampleRequest,
    headers: [
      [OHTTP_CLIENT_TAG_HEADER, 'tag-palsu'],
      [OHTTP_INTERNAL_HEADER, 'internal-palsu']
    ]
  })

  let received: OhttpRequest | null = null
  await handleOhttpGateway(config, client.body, async (request) => {
    received = request
    return { status: 200, headers: [], content: new Uint8Array() }
  })

  const names = (received as OhttpRequest).headers.map(([key]) => key.toLowerCase())
  assert.ok(!names.includes(OHTTP_CLIENT_TAG_HEADER))
  assert.ok(!names.includes(OHTTP_INTERNAL_HEADER))
})

async function postGateway(
  base: string,
  headers: Record<string, string>,
  count: number
): Promise<number[]> {
  const statuses: number[] = []
  for (let index = 0; index < count; index += 1) {
    const response = await fetch(`${base}/api/ohttp/gateway`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req', ...headers },
      body: Buffer.from([1])
    })
    statuses.push(response.status)
    await response.arrayBuffer()
  }
  return statuses
}

test('gateway limiter: bucket per relay tag, not one shared loopback', async () => {
  const secret = 'internal-limiter-secret'
  setOhttpInternalToken(secret)
  const config: OhttpConfig = { ...(await makeConfig()), internalToken: secret }
  const app = express()
  app.use(
    '/api/ohttp',
    createOhttpRouter(config, {
      dispatch: async () => ({ status: 200, headers: [], content: new Uint8Array() })
    })
  )
  const server: Server = await new Promise((resolve) => {
    const instance = createServer(app).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const signed = (tag: string) => ({
    [OHTTP_INTERNAL_HEADER]: secret,
    [OHTTP_CLIENT_TAG_HEADER]: tag
  })

  try {
    const tagA = `tag-a-${'a'.repeat(20)}`
    const tagB = `tag-b-${'b'.repeat(20)}`
    const mixed: number[] = []
    for (let index = 0; index < 140; index += 1) {
      const [status] = await postGateway(base, signed(index % 2 === 0 ? tagA : tagB), 1)
      mixed.push(status!)
    }
    assert.deepEqual(
      mixed.filter((status) => status === 429),
      [],
      'the gateway limiter still uses one shared bucket'
    )

    const single = await postGateway(base, signed(`tag-c-${'c'.repeat(20)}`), 121)
    assert.equal(single.filter((status) => status === 429).length, 1)
    assert.equal(single[120], 429)
  } finally {
    setOhttpInternalToken(undefined)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('gateway limiter: OHTTP_API_RATE_LIMIT overrides the default', async () => {
  const previous = process.env.OHTTP_API_RATE_LIMIT
  process.env.OHTTP_API_RATE_LIMIT = '2'
  const secret = 'internal-limiter-secret'
  setOhttpInternalToken(secret)
  const config: OhttpConfig = { ...(await makeConfig()), internalToken: secret }
  const app = express()
  app.use(
    '/api/ohttp',
    createOhttpRouter(config, {
      dispatch: async () => ({ status: 200, headers: [], content: new Uint8Array() })
    })
  )
  const server: Server = await new Promise((resolve) => {
    const instance = createServer(app).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const statuses = await postGateway(
      base,
      {
        [OHTTP_INTERNAL_HEADER]: secret,
        [OHTTP_CLIENT_TAG_HEADER]: `tag-limit-${'d'.repeat(20)}`
      },
      4
    )
    assert.ok(!statuses.slice(0, 2).includes(429))
    assert.deepEqual(statuses.slice(2), [429, 429])
  } finally {
    if (previous === undefined) delete process.env.OHTTP_API_RATE_LIMIT
    else process.env.OHTTP_API_RATE_LIMIT = previous
    setOhttpInternalToken(undefined)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('relay limiter: 140 different clients do not hit 429, one client is still limited', async () => {
  const stub = express()
  stub.post('/relay', express.raw({ type: () => true }), (_req, res) => {
    res.type('message/ohttp-res').send(Buffer.alloc(0))
  })
  const stubServer: Server = await new Promise((resolve) => {
    const instance = createServer(stub).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const stubAddress = stubServer.address()
  assert.ok(stubAddress && typeof stubAddress === 'object')

  const relay = createOhttpRelayApp({
    gatewayTarget: `http://127.0.0.1:${stubAddress.port}/relay`,
    internalToken: 'internal-limiter-secret'
  })
  const relayServer: Server = await new Promise((resolve) => {
    const instance = createServer(relay).listen(0, '127.0.0.1', () =>
      resolve(instance as unknown as Server)
    )
  })
  const relayAddress = relayServer.address()
  assert.ok(relayAddress && typeof relayAddress === 'object')
  const base = `http://127.0.0.1:${relayAddress.port}`

  const send = async (clientIp: string): Promise<number> => {
    const response = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req', 'cf-connecting-ip': clientIp },
      body: Buffer.from([1])
    })
    await response.arrayBuffer()
    return response.status
  }

  try {
    const distinct: number[] = []
    for (let index = 0; index < 140; index += 1) {
      distinct.push(await send(`10.0.${Math.floor(index / 256)}.${index % 256}`))
    }
    assert.deepEqual(
      distinct.filter((status) => status === 429),
      []
    )

    const single: number[] = []
    for (let index = 0; index < 121; index += 1) single.push(await send('203.0.113.77'))
    assert.equal(single.filter((status) => status === 429).length, 1)
    assert.equal(single[120], 429)
  } finally {
    await new Promise<void>((resolve) => relayServer.close(() => resolve()))
    await new Promise<void>((resolve) => stubServer.close(() => resolve()))
  }
})

test('relay address: CF-Connecting-IP is ignored when the hop is not a trusted proxy', () => {
  const addressOf = (peer: string, options?: { trustedProxies: readonly string[] }) =>
    ohttpClientAddress(
      {
        headers: { 'cf-connecting-ip': '203.0.113.9' },
        ip: peer,
        socket: { remoteAddress: peer }
      } as never,
      options
    )

  assert.equal(addressOf('198.51.100.20'), '198.51.100.20')
  assert.equal(addressOf('::ffff:127.0.0.1'), '203.0.113.9')
  assert.equal(addressOf('172.18.0.5', { trustedProxies: ['172.16.0.0/12'] }), '203.0.113.9')
  assert.equal(addressOf('172.18.0.5', { trustedProxies: ['10.0.0.0/8'] }), '172.18.0.5')
  assert.equal(addressOf('fd00::5', { trustedProxies: ['fd00::/8'] }), '203.0.113.9')
  assert.equal(addressOf('fd00::5', { trustedProxies: ['fd00:1::/32'] }), 'fd00::5')
  assert.equal(addressOf('fd00::5', { trustedProxies: ['fd00::/129'] }), 'fd00::5')
  assert.equal(addressOf('203.0.113.9', { trustedProxies: ['10.0.0.0/'] }), '203.0.113.9')
  assert.equal(addressOf('fd00::5', { trustedProxies: ['fd00::/'] }), 'fd00::5')
  assert.equal(addressOf('172.18.0.5', { trustedProxies: ['172.16.0.0/8/8'] }), '172.18.0.5')
  assert.equal(addressOf('172.18.0.5', { trustedProxies: ['0.0.0.0/0'] }), '203.0.113.9')
})

test('OHTTP_TRUSTED_PROXIES: invalid entries are reported, not silently ignored', () => {
  assert.equal(invalidTrustedProxyReason('172.16.0.0/12'), null)
  assert.equal(invalidTrustedProxyReason('fd00::/8'), null)
  assert.equal(invalidTrustedProxyReason('::1'), null)
  assert.match(invalidTrustedProxyReason('fd00::/129') ?? '', /IPv6/)
  assert.match(invalidTrustedProxyReason('172.16.0.0/33') ?? '', /IPv4/)
  assert.equal(invalidTrustedProxyReason('nginx.internal'), 'not an IP address')
  assert.match(invalidTrustedProxyReason('10.0.0.0/') ?? '', /empty prefix after the slash/)
  assert.match(invalidTrustedProxyReason('fd00::/') ?? '', /empty prefix after the slash/)
  assert.match(invalidTrustedProxyReason('10.0.0.0/8/8') ?? '', /more than one slash/)
  assert.match(invalidTrustedProxyReason('10.0.0.0/eight') ?? '', /is not a number/)
  assert.equal(invalidTrustedProxyReason('0.0.0.0/0'), null)
})

test('X-Wing: an Encapsulated Request from rust-hpke can be decapsulated by the gateway', async () => {
  const vector = JSON.parse(
    readFileSync(new URL('./fixtures/hpke-xwing-ohttp.json', import.meta.url), 'utf8')
  ) as {
    keyId: number
    kemId: number
    privateKey: string
    enc: string
    plaintext: string
    encapsulatedRequest: string
  }
  assert.equal(vector.kemId, OHTTP_KEM_XWING)
  assert.equal(vector.privateKey.length, 64)
  assert.equal(hexBytes(vector.enc).length, 1120)

  const opened = await decapsulateOhttpRequest({
    keyId: vector.keyId,
    privateKey: hexBytes(vector.privateKey),
    encapsulatedRequest: hexBytes(vector.encapsulatedRequest)
  })
  assert.equal(opened.request.method, 'GET')
  assert.equal(opened.request.scheme, 'https')
  assert.equal(opened.request.authority, 'nyx.example')
  assert.equal(opened.request.path, '/api/users/search?q=xwing-vector')
  assert.deepEqual(opened.request.headers, [['accept', 'application/json']])
  assert.deepEqual(Array.from(opened.request.content), [])
  assert.deepEqual(
    Array.from(encodeBinaryHttpRequest(opened.request)),
    Array.from(hexBytes(vector.plaintext))
  )

  const empty204 = { status: 204, headers: [], content: new Uint8Array() }
  const sealed = await opened.sealResponse(empty204)
  assert.equal(sealed.length, 32 + encodeBinaryHttpResponse(empty204).length + 16)
})

test('X-Wing: TS client encapsulation matches rust-hpke with fixed ekm', async () => {
  const vector = JSON.parse(
    readFileSync(new URL('./fixtures/hpke-xwing-ohttp.json', import.meta.url), 'utf8')
  ) as {
    keyId: number
    kemId: number
    kdfId: number
    aeadId: number
    publicKey: string
    encapsulationRandomness: string
    plaintext: string
    encapsulatedRequest: string
  }
  const config = {
    keyId: vector.keyId,
    kemId: vector.kemId,
    kdfId: vector.kdfId,
    aeadId: vector.aeadId,
    publicKey: hexBytes(vector.publicKey)
  }
  const request = decodeBinaryHttpRequest(hexBytes(vector.plaintext))
  const sealed = await encapsulateOhttpRequestWithRandomness(
    config,
    request,
    hexBytes(vector.encapsulationRandomness)
  )
  assert.equal(
    Buffer.from(sealed.body).toString('hex'),
    vector.encapsulatedRequest,
    'the TS body must exactly match the rust-hpke body'
  )
})
