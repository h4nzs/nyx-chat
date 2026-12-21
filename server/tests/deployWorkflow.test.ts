// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const deploy = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8')

test('deploy: pm2 runs the API with NODE_ENV=production', () => {
  assert.match(
    deploy,
    /NODE_ENV=production pm2 start/,
    'without NODE_ENV=production, the session cookie loses Secure and production CSP is off'
  )
})

test('deploy: the production secrets guard runs before pm2 delete', () => {
  const guard = deploy.indexOf('Verify production secrets')
  const del = deploy.indexOf('pm2 delete nyx-api')
  assert.ok(guard > 0, 'the production secrets verification step is missing')
  assert.ok(
    del > guard,
    'verification must come BEFORE old processes are deleted, or the service dies when the guard fails'
  )
  assert.match(
    deploy,
    /JWT_SECRET empty\/placeholder/,
    'the JWT_SECRET failure message must name the cause'
  )
})

test('deploy: prisma db push does not swallow failures', () => {
  assert.doesNotMatch(
    deploy,
    /prisma db push \|\| true/,
    '`|| true` makes deploy green with an old DB schema'
  )
  assert.match(
    deploy,
    /if ! PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION=.*prisma db push; then/,
    'push must be fail-closed'
  )
})

test('deploy: verify required columns after push', () => {
  assert.match(deploy, /nyx-verify-schema\.mjs/, 'information_schema verification missing')
  for (const needle of [
    'UserHiddenConversation',
    'tokenHash',
    'adminSecretHash',
    'GroupMailboxItem'
  ]) {
    assert.ok(deploy.includes(needle), `schema verification must check ${needle}`)
  }
})

test('deploy: the SSH key action does not use a moving ref', () => {
  assert.doesNotMatch(
    deploy,
    /uses:\s*'?appleboy\/(ssh|scp)-action@(master|main)/,
    'pin to a SHA, not master'
  )
  assert.match(deploy, /appleboy\/ssh-action@[0-9a-f]{40}/)
  assert.match(deploy, /appleboy\/scp-action@[0-9a-f]{40}/)
})

test('deploy: uses an SSH key, not a password', () => {
  assert.doesNotMatch(
    deploy,
    /password:\s*\$\{\{\s*secrets\.VPS_PASSWORD/,
    'deploy still sends the VPS password'
  )
  assert.equal(
    (deploy.match(/key:\s*\$\{\{\s*secrets\.VPS_SSH_KEY/g) || []).length,
    2,
    'scp and ssh must both use secrets.VPS_SSH_KEY'
  )
})

test('deploy: permission token minimum', () => {
  assert.match(
    deploy,
    /^permissions:\n  contents: read$/m,
    'the deploy job needs no GITHUB write permission'
  )
})

test('deploy: production profile turns on PIR, OPRF and OHTTP', () => {
  assert.match(
    deploy,
    /VITE_OHTTP_ENABLED:\s*"1"[\s\S]{0,300}VITE_PIR_ENABLED:\s*"1"[\s\S]{0,200}VITE_PIR_OPRF_ENABLED:\s*"1"/,
    'the web build must bake the production privacy flags on'
  )
  assert.match(deploy, /VITE_PIR_MANIFEST_KEYS:\s*\$\{\{\s*secrets\.VITE_PIR_MANIFEST_KEYS/)
  assert.match(deploy, /VITE_PIR_RELAYS:\s*\$\{\{\s*secrets\.VITE_PIR_RELAYS/)
  assert.match(
    deploy,
    /validateProductionPrivacyProfile\(process\.env\)/,
    'the VPS env guard must validate the real OHTTP/PIR config before pm2 delete'
  )
  assert.match(
    deploy,
    /from '\.\/dist\/utils\/productionProfileGuard\.js'/,
    'the guard must import the compiled production profile validator'
  )
  const guard = deploy.indexOf('validateProductionPrivacyProfile(process.env)')
  const del = deploy.indexOf('pm2 delete nyx-api')
  assert.ok(guard > 0 && del > guard, 'config validation must run before pm2 delete')
})
