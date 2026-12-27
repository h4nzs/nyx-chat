// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { getKvStore } from './storage/appKv'
import { decryptValueAtRest, encryptValueAtRest } from './keychainDb'
import { KT_CONFIRMATION_TTL_MS } from './ktBundleProof'
import { createLogger } from './logger'

const logger = createLogger('lib/peerIdentityTrust')

const KV_KEY = 'nyx_peer_identity_v1'

type KtVerdictListener = (peerId: string) => void
const ktVerdictListeners = new Set<KtVerdictListener>()

export function onKtVerdictChange(listener: KtVerdictListener): () => void {
  ktVerdictListeners.add(listener)
  return () => ktVerdictListeners.delete(listener)
}

function emitKtVerdict(peerId: string): void {
  for (const listener of ktVerdictListeners) {
    try {
      listener(peerId)
    } catch (error) {
      logger.warn('[PeerIdentityTrust] KT verdict listener failed:', error)
    }
  }
}

export interface PeerIdentityTrust {
  trustedKey: string
  firstSeenAt: number
  previousKey?: string
  changedAt?: number
  pendingKey?: string
  signingKeyV2?: string
  pendingSigningKeyV2?: string
  ktVerifiedAt?: number
  ktKeyVersion?: number
  ktMismatch?: { servedKey: string; logKey: string; at: number }
  ktLastVerdict?: string
  ktCheckedAt?: number
}

export type IdentityChangeSource = 'tofu' | 'kt'

export type IdentityObservation =
  | { status: 'new' }
  | { status: 'unchanged' }
  | { status: 'changed'; trustedKey: string; pendingKey: string; source: IdentityChangeSource }

export interface ObserveOptions {
  username?: string | null
  usernameHash?: string | null
  signingKeyV2?: string | null
  resolveUsername?: (userId: string) => Promise<string | undefined>
  checkKeyTransparency?: (input: {
    userId: string
    username?: string | null
    pqIdentityKey: string
    signingKeyV2?: string | null
  }) => Promise<{ status: string; keyVersion?: number; logPqIdentityKey?: string; reason?: string }>
  now?: number
}

let chain: Promise<unknown> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn)
  chain = run.catch(() => undefined)
  return run
}

async function loadMap(): Promise<Record<string, PeerIdentityTrust>> {
  try {
    const stored = await (await getKvStore()).get<string>(KV_KEY)
    if (!stored) return {}
    const plain = await decryptValueAtRest(stored)
    if (!plain) return {}
    const parsed = JSON.parse(plain) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, PeerIdentityTrust>
  } catch (e) {
    logger.warn('[PeerIdentityTrust] Failed to read the identity pin (fail-open, no pin):', e)
    return {}
  }
}

async function saveMap(map: Record<string, PeerIdentityTrust>): Promise<void> {
  try {
    await (
      await getKvStore()
    ).put({ key: KV_KEY, value: await encryptValueAtRest(JSON.stringify(map)) })
  } catch (e) {
    logger.error('[PeerIdentityTrust] Failed to save the identity pin:', e)
  }
}

export async function getPeerIdentityTrust(peerId: string): Promise<PeerIdentityTrust | undefined> {
  return (await loadMap())[peerId]
}

export async function observePeerIdentityKey(
  peerId: string,
  pqIdentityKey: string,
  options: ObserveOptions = {}
): Promise<IdentityObservation> {
  if (!peerId || !pqIdentityKey) return { status: 'unchanged' }

  const now = options.now ?? Date.now()
  const existing = await getPeerIdentityTrust(peerId)

  const kt = await checkLog({
    peerId,
    pqIdentityKey,
    signingKeyV2: options.signingKeyV2,
    username: options.username,
    usernameHash: options.usernameHash,
    resolveUsername: options.resolveUsername,
    existing,
    now,
    check: options.checkKeyTransparency
  })

  if (kt.verdict !== null) {
    await rememberVerdict(
      peerId,
      kt.verdict,
      kt.keyVersion,
      now,
      pqIdentityKey,
      options.signingKeyV2
    )
  }

  if (!existing) {
    if (kt.verdict === 'mismatch') {
      await enqueue(async () => {
        const map = await loadMap()
        if (map[peerId]) return
        map[peerId] = {
          trustedKey: pqIdentityKey,
          firstSeenAt: now,
          pendingKey: pqIdentityKey,
          changedAt: now,
          ktMismatch: { servedKey: pqIdentityKey, logKey: kt.logPqIdentityKey ?? '', at: now },
          ktLastVerdict: 'mismatch',
          ktCheckedAt: now
        }
        await saveMap(map)
      })
      emitKtVerdict(peerId)
      return {
        status: 'changed',
        trustedKey: pqIdentityKey,
        pendingKey: pqIdentityKey,
        source: 'kt'
      }
    }

    const verdictFields =
      kt.verdict === 'confirmed'
        ? {
            ktVerifiedAt: now,
            ktKeyVersion: kt.keyVersion,
            ktCheckedAt: now,
            ...(options.signingKeyV2 ? { signingKeyV2: options.signingKeyV2 } : {})
          }
        : kt.verdict !== null
          ? { ktLastVerdict: kt.verdict, ktCheckedAt: now }
          : {}
    await enqueue(async () => {
      const map = await loadMap()
      const current = map[peerId]
      if (current) {
        // A concurrent observation may have created the pin without this confirmed verdict.
        if (kt.verdict === 'confirmed' && current.trustedKey === pqIdentityKey) {
          current.ktVerifiedAt = now
          current.ktKeyVersion = kt.keyVersion
          current.ktCheckedAt = now
          current.ktLastVerdict = 'confirmed'
          if (options.signingKeyV2) current.signingKeyV2 = options.signingKeyV2
          await saveMap(map)
        }
        return
      }
      map[peerId] = {
        trustedKey: pqIdentityKey,
        firstSeenAt: now,
        ...verdictFields
      }
      await saveMap(map)
    })
    if (kt.verdict === 'confirmed' || kt.verdict === 'unavailable') emitKtVerdict(peerId)
    return { status: 'new' }
  }

  if (existing.trustedKey === pqIdentityKey && kt.verdict !== 'mismatch') {
    if (existing.pendingKey || existing.ktMismatch) {
      await enqueue(async () => {
        const map = await loadMap()
        const rec = map[peerId]
        if (!rec || rec.trustedKey !== pqIdentityKey) return
        if (rec.ktMismatch && kt.verdict !== 'confirmed') return
        delete rec.pendingKey
        delete rec.pendingSigningKeyV2
        delete rec.changedAt
        delete rec.ktMismatch
        await saveMap(map)
      })
    }
    return { status: 'unchanged' }
  }

  const trustedKey = existing.trustedKey
  const fromKt = kt.verdict === 'mismatch'
  await enqueue(async () => {
    const map = await loadMap()
    const rec = map[peerId] ?? { trustedKey, firstSeenAt: now }
    rec.trustedKey = trustedKey
    rec.pendingKey = pqIdentityKey
    rec.changedAt = now
    if (fromKt) {
      rec.ktMismatch = { servedKey: pqIdentityKey, logKey: kt.logPqIdentityKey ?? '', at: now }
    } else if (kt.verdict === 'confirmed') {
      delete rec.ktMismatch
      if (options.signingKeyV2) rec.pendingSigningKeyV2 = options.signingKeyV2
    }
    map[peerId] = rec
    await saveMap(map)
  })
  return {
    status: 'changed',
    trustedKey,
    pendingKey: pqIdentityKey,
    source: fromKt ? 'kt' : 'tofu'
  }
}

// Policy decision (docs/45 Phase 3): only `mismatch` blocks sending. `unavailable`
// (KT service/network down), `unverifiable` (stale anchor or rejected proof) and
// `unknown-subject` (no peer username yet) stay fail-open so a KT outage or a
// missing profile cannot stop messaging. `unavailable` and `unverifiable` show
// the KT banner; `unverifiable` must not look like a confirmed key.
async function checkLog(input: {
  peerId: string
  pqIdentityKey: string
  signingKeyV2?: string | null
  username?: string | null
  usernameHash?: string | null
  resolveUsername?: ObserveOptions['resolveUsername']
  existing?: PeerIdentityTrust
  now: number
  check?: ObserveOptions['checkKeyTransparency']
}): Promise<{ verdict: string | null; keyVersion?: number; logPqIdentityKey?: string }> {
  const signingMatches = !input.signingKeyV2 || input.existing?.signingKeyV2 === input.signingKeyV2
  const fresh =
    input.existing?.trustedKey === input.pqIdentityKey &&
    signingMatches &&
    typeof input.existing?.ktVerifiedAt === 'number' &&
    input.now - (input.existing.ktVerifiedAt as number) < KT_CONFIRMATION_TTL_MS
  if (fresh) return { verdict: null }

  const usernameHash =
    typeof input.usernameHash === 'string' && /^[A-Za-z0-9_-]{43}$/.test(input.usernameHash)
      ? input.usernameHash
      : undefined
  const username = usernameHash ? undefined : await resolveUsernameFor(input)
  if (!username && !usernameHash) return { verdict: 'unknown-subject' }

  try {
    const check =
      input.check ?? (await import('@lib/ktBundleProof')).checkBundleAgainstKeyTransparency
    const verdict = await check({
      userId: input.peerId,
      ...(username ? { username } : {}),
      ...(usernameHash ? { usernameHash } : {}),
      pqIdentityKey: input.pqIdentityKey,
      signingKeyV2: input.signingKeyV2
    })
    return {
      verdict: verdict.status,
      keyVersion: verdict.keyVersion,
      logPqIdentityKey: verdict.logPqIdentityKey
    }
  } catch (error) {
    logger.warn('[PeerIdentityTrust] KT log check failed:', error)
    return { verdict: 'unavailable' }
  }
}

async function resolveUsernameFor(input: {
  peerId: string
  username?: string | null
  resolveUsername?: ObserveOptions['resolveUsername']
}): Promise<string | undefined> {
  const explicit = input.username?.trim()
  if (explicit) return explicit
  try {
    const resolve = input.resolveUsername ?? (await import('@lib/ktSubject')).resolvePeerUsername
    return await resolve(input.peerId)
  } catch (error) {
    logger.warn('[PeerIdentityTrust] Failed to derive the peer username for the KT log:', error)
    return undefined
  }
}

async function rememberVerdict(
  peerId: string,
  verdict: string,
  keyVersion: number | undefined,
  now: number,
  pqIdentityKey?: string,
  signingKeyV2?: string | null
): Promise<void> {
  await enqueue(async () => {
    const map = await loadMap()
    const rec = map[peerId]
    if (!rec) return
    if (rec.ktLastVerdict === verdict && verdict !== 'confirmed') return
    const changed = rec.ktLastVerdict !== verdict
    rec.ktLastVerdict = verdict
    rec.ktCheckedAt = now
    if (verdict === 'confirmed') {
      rec.ktVerifiedAt = now
      if (keyVersion !== undefined) rec.ktKeyVersion = keyVersion
      if (pqIdentityKey && rec.trustedKey === pqIdentityKey && signingKeyV2) {
        rec.signingKeyV2 = signingKeyV2
      }
    }
    await saveMap(map)
    if (changed) emitKtVerdict(peerId)
  })
}

export async function hasPendingPeerIdentityChange(peerId: string): Promise<boolean> {
  const record = await getPeerIdentityTrust(peerId)
  if (!record) return false
  if (record.ktMismatch) return true
  return !!record.pendingKey && record.pendingKey !== record.trustedKey
}

export async function listPendingPeerIdentityChanges(): Promise<
  Array<{
    peerId: string
    previousKey: string
    pendingKey: string
    changedAt: number
    source: IdentityChangeSource
  }>
> {
  const map = await loadMap()
  return Object.entries(map)
    .filter(
      ([, rec]) => (!!rec.pendingKey && rec.pendingKey !== rec.trustedKey) || !!rec.ktMismatch
    )
    .map(([peerId, rec]) => ({
      peerId,
      previousKey: rec.trustedKey,
      pendingKey: rec.pendingKey ?? rec.trustedKey,
      changedAt: rec.changedAt ?? rec.ktMismatch?.at ?? 0,
      source: rec.ktMismatch ? ('kt' as const) : ('tofu' as const)
    }))
}

export async function listKtUnavailablePeers(): Promise<
  Array<{ peerId: string; checkedAt: number }>
> {
  const map = await loadMap()
  return Object.entries(map)
    .filter(
      ([, rec]) => rec.ktLastVerdict === 'unavailable' || rec.ktLastVerdict === 'unverifiable'
    )
    .map(([peerId, rec]) => ({ peerId, checkedAt: rec.ktCheckedAt ?? 0 }))
}

export async function getKtMismatch(
  peerId: string
): Promise<{ servedKey: string; logKey: string; at: number } | undefined> {
  const record = await getPeerIdentityTrust(peerId)
  return record?.ktMismatch
}

export async function acceptPendingPeerIdentity(peerId: string): Promise<string | null> {
  return await enqueue(async () => {
    const map = await loadMap()
    const rec = map[peerId]
    if (!rec) return null
    const hasPending = !!rec.pendingKey && rec.pendingKey !== rec.trustedKey
    if (!hasPending && !rec.ktMismatch) return null
    const accepted = hasPending ? rec.pendingKey! : rec.trustedKey
    const signingKeyV2 = rec.pendingSigningKeyV2 ?? rec.signingKeyV2
    map[peerId] = {
      trustedKey: accepted,
      firstSeenAt: rec.firstSeenAt || Date.now(),
      previousKey: rec.trustedKey,
      changedAt: rec.changedAt ?? Date.now(),
      ...(signingKeyV2 ? { signingKeyV2 } : {}),
      ktLastVerdict: rec.ktMismatch ? 'mismatch-acknowledged' : rec.ktLastVerdict,
      ktCheckedAt: rec.ktCheckedAt
    }
    await saveMap(map)
    return accepted
  })
}

export async function hasPendingIdentityChangeForConversation(
  conversationId: string
): Promise<boolean> {
  try {
    const { useConversationStore } = await import('@store/conversation')
    const { getParticipantUserId } = await import('@nyx/shared')
    const { useAuthStore } = await import('@store/auth')
    const myId = useAuthStore.getState().user?.id
    const conversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversationId)
    if (!conversation || conversation.isGroup) return false
    const peer = conversation.participants.find((p) => getParticipantUserId(p) !== myId)
    if (!peer) return false
    return await hasPendingPeerIdentityChange(getParticipantUserId(peer))
  } catch {
    return false
  }
}

export async function clearPeerIdentityTrust(): Promise<void> {
  await enqueue(async () => {
    try {
      await (await getKvStore()).delete(KV_KEY)
    } catch (e) {
      logger.warn('[PeerIdentityTrust] Failed to delete the identity pin:', e)
    }
  })
}
