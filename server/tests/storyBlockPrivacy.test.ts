// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { openAtRest } from '../src/utils/atRestSecrets.js'
import {
  blockedUserTag,
  purgeSealedUserRows,
  resolveRoutingUser,
  routingCandidates,
  routingIdentity,
  storyAuthorTag,
  type SealedOwnedRowsPrisma
} from '../src/utils/routingIdentity.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(path.join(here, p), 'utf8')

function modelBody(schema: string, model: string): string {
  const match = schema.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))
  assert.ok(match, `model ${model} must exist`)
  return match[1]!
}

test('D8: storyAuthorTag is deterministic, sealed, and openable by the server', async () => {
  const tag = await storyAuthorTag('u-han')
  assert.equal(tag, await routingIdentity('u-han'), 'Tag = the same sealed identity primitive')
  assert.notEqual(tag, 'u-han', 'not the real userId (D8)')
  assert.equal(
    await resolveRoutingUser(tag),
    'u-han',
    'the server can still derive the author for a request'
  )
  assert.notEqual(await storyAuthorTag('u-ken'), tag)
})

test('D9: blockedUserTag is used for both sides of the relation (block/unblock/gating)', async () => {
  const blocker = await blockedUserTag('u-han')
  const blocked = await blockedUserTag('u-ken')
  assert.notEqual(blocker, blocked, 'the two sides of the relation must not collide')
  assert.equal(await resolveRoutingUser(blocker), 'u-han')
  assert.equal(await resolveRoutingUser(blocked), 'u-ken')

  const rows = [{ blockerTag: blocker, blockedTag: blocked, createdAt: new Date() }]
  const isBlocked = rows.some((r) => r.blockerTag === blocker && r.blockedTag === blocked)
  const isBlockedReverse = rows.some((r) => r.blockerTag === blocked && r.blockedTag === blocker)
  assert.equal(isBlocked, true, 'block direction detected')
  assert.equal(isBlockedReverse, false, 'the reverse direction is not the same relation')
})

test('D2/D8/D9: purgeSealedUserRows cleans membership, Story & BlockedUser without FK cascade', async () => {
  const calls: Array<{ model: string; where: Record<string, unknown> }> = []
  const fake: SealedOwnedRowsPrisma = {
    userHiddenConversation: {
      deleteMany: async ({ where }) => {
        calls.push({ model: 'userHiddenConversation', where })
        return { count: 1 }
      }
    },
    story: {
      deleteMany: async ({ where }) => {
        calls.push({ model: 'story', where })
        return { count: 2 }
      }
    },
    blockedUser: {
      deleteMany: async ({ where }) => {
        calls.push({ model: 'blockedUser', where })
        return { count: 3 }
      }
    },
    report: {
      deleteMany: async ({ where }) => {
        calls.push({ model: 'report', where })
        return { count: 4 }
      }
    },
    messageRequest: {
      deleteMany: async ({ where }) => {
        calls.push({ model: 'messageRequest', where })
        return { count: 5 }
      }
    }
  }

  await purgeSealedUserRows(fake, 'u-han')

  const candidates = await routingCandidates('u-han')
  assert.deepEqual(
    calls[0],
    { model: 'userHiddenConversation', where: { userId: { in: candidates } } },
    'group membership deleted via sealed + legacy candidates'
  )
  assert.deepEqual(
    calls[1],
    { model: 'story', where: { authorTag: { in: candidates } } },
    'stories deleted by all possible author tags'
  )
  assert.deepEqual(
    calls[2],
    {
      model: 'blockedUser',
      where: { OR: [{ blockerTag: { in: candidates } }, { blockedTag: { in: candidates } }] }
    },
    'blocks deleted in BOTH directions of the relation'
  )
  assert.deepEqual(
    calls[3],
    {
      model: 'report',
      where: {
        OR: [{ reporterSealed: { in: candidates } }, { reportedSealed: { in: candidates } }]
      }
    },
    'reports (reporter OR reported) are also deleted'
  )
  assert.deepEqual(
    calls[4],
    { model: 'messageRequest', where: { userId: { in: candidates } } },
    'message-request rows owned by the deleted account go too'
  )
})

test('D8/D9 schema: raw identity columns gone, replaced by sealed tags', () => {
  const schema = read('../prisma/schema.prisma')
  const story = modelBody(schema, 'Story')
  const blocked = modelBody(schema, 'BlockedUser')

  assert.doesNotMatch(story, /^\s*senderId\s+\S/m, 'Story no longer has a senderId column')
  assert.doesNotMatch(story, /sender\s+User/, 'FK relation to User removed')
  assert.match(story, /authorTag\s+String\s/, 'author stored as a sealed tag (NOT NULL)')

  assert.doesNotMatch(blocked, /^\s*blockerId\s+\S/m, 'no blockerId column')
  assert.doesNotMatch(blocked, /^\s*blockedId\s+\S/m, 'no blockedId column')
  assert.doesNotMatch(blocked, /User\s+@relation/, 'no FK relation to User')
  assert.match(
    blocked,
    /blockerTag\s+String\s[\s\S]*blockedTag\s+String\s/,
    'sealed tag pair (NOT NULL)'
  )
  assert.match(
    blocked,
    /@@unique\(\[blockerTag, blockedTag\]\)/,
    'uniqueness dipertahankan (idempoten)'
  )

  const user = modelBody(schema, 'User')
  assert.doesNotMatch(user, /stories\s+Story\[\]/, 'User.stories relation removed')
  assert.doesNotMatch(user, /blockedUsers\s+BlockedUser\[\]/, 'User.blockedUsers relation removed')
})

test('D8: sealed tags are NEVER sent to the client (response whitelist)', () => {
  const stories = read('../src/routes/stories.ts')

  assert.doesNotMatch(
    stories,
    /json\(\{ \.\.\.story/,
    'spreading raw records is forbidden (it would leak authorTag)'
  )
  assert.doesNotMatch(
    stories,
    /stories\.map\(s => \(\{ \.\.\.s/,
    'the story list must also go through the whitelist'
  )
  assert.match(stories, /function toClientStory\(/, 'mapper whitelist ada')
  assert.match(
    stories,
    /res\.json\(\s*stories\.map\(\(?s\)?\s*=>\s*toClientStory\(s, userId\)\)\s*\)/,
    'list uses the mapper'
  )
  assert.match(stories, /res\.json\(toClientStory\(story, authorId\)\)/, 'by-id uses the mapper')

  const mapper = stories.slice(stories.indexOf('function toClientStory'))
  const mapperBody = mapper.slice(0, mapper.indexOf('\n}'))
  assert.doesNotMatch(mapperBody, /authorTag/, 'authorTag must not be in the response')
  assert.match(
    mapperBody,
    /senderId/,
    'senderId (real identity, resolved by the server) is still sent → client contract intact'
  )
})

test('D9: the block endpoint uses tag pairs & still returns identity for the UI', () => {
  const users = read('../src/routes/users.ts')

  assert.match(
    users,
    /blockedUser\.findFirst\(\{/,
    'block = check tag pairs first (two key formats)'
  )
  assert.match(
    users,
    /data: \{ blockerTag: blockerCandidates\[0\]!, blockedTag: blockedCandidates\[0\]! \}/,
    'new rows use the active key tag'
  )
  assert.doesNotMatch(
    users,
    /blockerId_blockedId/,
    'D9 regression: the old identity-based compound key'
  )
  assert.match(
    users,
    /where: \{ blockerTag: \{ in: await tagCandidates\(userId\) \} \}/,
    'blocked list uses tag candidates'
  )
  assert.match(
    users,
    /resolveRoutingUser\(r\.blockedTag\)/,
    'the blocked identity is opened for the response (client contract)'
  )
  assert.match(
    users,
    /purgeSealedUserRows\(prisma as unknown as SealedOwnedRowsPrisma, userId\)/,
    'account deletion cleans rows without FK'
  )

  assert.match(
    users,
    /blockedUser\.deleteMany\(\{[\s\S]*?tagCandidates\(blockerId\)/,
    'unblock deletes both formats'
  )
  const stories = read('../src/routes/stories.ts')
  assert.match(
    stories,
    /blockerTag: \{ in: await tagCandidates\(targetId\) \}/,
    'gating story = kandidat tag'
  )
})

test('D8/D9: the dead man switch also cleans up the user rows', () => {
  const cleanup = read('../src/jobs/cleanup.ts')
  assert.match(
    cleanup,
    /await purgeUser\(user\.id\)/,
    'auto-destruct cleans sealed rows before the account is deleted'
  )
  assert.ok(
    cleanup.indexOf('await purgeUser(user.id)') <
      cleanup.indexOf('await deleteUserWithTombstone(db as unknown as UserDeletionDb, {'),
    'right order: clean first, then delete the account'
  )
  const accountDeletion = read('../src/utils/accountDeletion.ts')
  assert.match(accountDeletion, /tx\.user\.deleteMany\(\{ where: \{ id: input\.userId \} \}\)/)

  const sweeper = read('../src/jobs/systemSweeper.ts')
  assert.match(
    sweeper,
    /purgeUser: \(userId\) => purgeSealedUserRows\(prisma, userId\)/,
    'the sweeper injects the real cleaner'
  )
})

test('story: payload/quota is limited and media is bound to the R2 ledger', () => {
  const stories = read('../src/routes/stories.ts')

  assert.match(stories, /STORY_MAX_PAYLOAD_BYTES = 256 \* 1024/, '256 KB maximum payload')
  assert.match(
    stories,
    /encryptedPayload: z\.string\(\)\.min\(1\)\.max\(STORY_MAX_PAYLOAD_BYTES\)/,
    'payload limits enforced via Zod, not just typeof'
  )
  assert.match(stories, /STORY_CREATE_DAILY_LIMIT = 20/, 'quota of 20 stories/24h')
  assert.match(
    stories,
    /rl:story-create:\$\{identityTag\(userId\)\}/,
    'per-account bucket (tag, not userId)'
  )
  assert.match(stories, /count > STORY_CREATE_DAILY_LIMIT/, 'quota checked before insert')
  assert.match(
    stories,
    /uploadedObject\.findFirst\(/,
    'story media must be owned by the user (ledger)'
  )
  assert.match(
    stories,
    /deleteObjectsAndForget\(prisma as unknown as UploadLedgerDb, \[story\.mediaObjectKey\]\)/,
    'deleting a story deletes the R2 blob, not only the DB row'
  )
})

test('D8/D9: NULL/plaintext values do not throw, but are not recognized either', async () => {
  assert.equal(await resolveRoutingUser(null), null, 'NULL → null, not a crash')
  assert.equal(
    await resolveRoutingUser('u-old'),
    null,
    'plaintext identities are no longer readable'
  )
  assert.equal(await openAtRest('u-old'), null, 'plaintext is not ciphertext')
})
