// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { authFetch } from '@lib/api'
import { bytesToBase64Url } from '@lib/base64url'
import { decideEpochRotation, type LocalEpochState } from '@lib/groupEpochPolicy'
import { createLogger } from './logger'

const logger = createLogger('lib/groupEpochRotation')

export const GROUP_EPOCH_ROTATION_INTERVAL_MS = 15 * 60 * 1000
export const GROUP_EPOCH_ROTATION_INITIAL_DELAY_MS = 2 * 60 * 1000

const KV_KEY = 'nyx_group_epoch_state'

interface StoredEpochState extends LocalEpochState {
  epoch?: number
  pendingToken?: string
}

interface ServerEpochStatus {
  epoch: number
  rotatedAt: string | null
  createdAt: string | null
  messageSeq: number
}

export type EpochRotationOutcome = 'rotated' | 'skipped' | 'not_admin' | 'unavailable'

const memory = new Map<string, StoredEpochState>()
const inFlight = new Map<string, Promise<EpochRotationOutcome>>()

function toMs(value: string | null): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function newEpochToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

async function loadStates(): Promise<Record<string, StoredEpochState>> {
  try {
    const [{ getKvStore }, { decryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(KV_KEY)) ?? {}
    const states: Record<string, StoredEpochState> = {}
    for (const [conversationId, value] of Object.entries(sealed)) {
      const plain = await decryptValueAtRest(value)
      if (plain) states[conversationId] = JSON.parse(plain) as StoredEpochState
    }
    return states
  } catch {
    return {}
  }
}

async function readState(conversationId: string): Promise<StoredEpochState | undefined> {
  if (!memory.has(conversationId)) {
    const stored = await loadStates()
    if (stored[conversationId]) memory.set(conversationId, stored[conversationId]!)
  }
  return memory.get(conversationId)
}

async function writeState(conversationId: string, state: StoredEpochState | null): Promise<void> {
  if (state) memory.set(conversationId, state)
  else memory.delete(conversationId)
  try {
    const [{ getKvStore }, { encryptValueAtRest }] = await Promise.all([
      import('@lib/storage/appKv'),
      import('@lib/keychainDb')
    ])
    const sealed = (await (await getKvStore()).get<Record<string, string>>(KV_KEY)) ?? {}
    if (state) sealed[conversationId] = await encryptValueAtRest(JSON.stringify(state))
    else delete sealed[conversationId]
    await (await getKvStore()).put({ key: KV_KEY, value: sealed })
  } catch {}
}

export async function maybeRotateGroupEpoch(
  conversationId: string,
  options: { force?: boolean; now?: number } = {}
): Promise<EpochRotationOutcome> {
  const active = inFlight.get(conversationId)
  if (active) return active
  const task = rotateGroupEpochOnce(conversationId, options).finally(() => {
    if (inFlight.get(conversationId) === task) inFlight.delete(conversationId)
  })
  inFlight.set(conversationId, task)
  return task
}

async function rotateGroupEpochOnce(
  conversationId: string,
  options: { force?: boolean; now?: number }
): Promise<EpochRotationOutcome> {
  const { amIGroupAdmin, getMyAdminToken, hydrateMyAdminTokens, setLocalGroupToken } =
    await import('@lib/groupPseudonyms')
  if (!amIGroupAdmin(conversationId)) return 'not_admin'
  let adminToken = getMyAdminToken(conversationId)
  if (!adminToken && typeof hydrateMyAdminTokens === 'function') {
    await hydrateMyAdminTokens().catch(() => {})
    adminToken = getMyAdminToken(conversationId)
  }
  if (!adminToken) return 'not_admin'

  const headers = { 'X-Admin-Token': adminToken }
  let status: ServerEpochStatus
  try {
    status = await authFetch<ServerEpochStatus>(`/api/groups/${conversationId}/epoch`, { headers })
  } catch (error) {
    logger.warn(`[Epoch] Era status for ${conversationId} is unreadable:`, error)
    return 'unavailable'
  }

  const local = await readState(conversationId)
  const mustFinish = !!local?.pendingToken
  if (!options.force && !mustFinish) {
    const decision = decideEpochRotation({
      now: options.now ?? Date.now(),
      server: {
        rotatedAt: toMs(status.rotatedAt),
        createdAt: toMs(status.createdAt),
        messageSeq: status.messageSeq
      },
      local: local ?? null
    })
    if (!decision.rotate) return 'skipped'
  }

  let token = local?.pendingToken
  if (!token) {
    token = newEpochToken()
    // Persist the intent before POST so a reload retries the same token.
    await writeState(conversationId, {
      epoch: status.epoch + 1,
      messageSeq: status.messageSeq,
      pendingToken: token
    })
  }

  let epoch: number
  try {
    const rotated = await authFetch<{ token: string; epoch: number }>(
      `/api/groups/${conversationId}/epoch`,
      { method: 'POST', headers, body: JSON.stringify({ token }) }
    )
    epoch = rotated.epoch
  } catch (error) {
    logger.warn(`[Epoch] Group token rotation ${conversationId} failed:`, error)
    return 'unavailable'
  }

  const now = Date.now()
  setLocalGroupToken(conversationId, token)
  await writeState(conversationId, {
    epoch,
    rotatedAt: now,
    messageSeq: status.messageSeq,
    pendingToken: token
  })

  const { rotateGroupKey } = await import('@utils/crypto')
  try {
    await rotateGroupKey(conversationId, 'periodic_rotation', true, token)
  } catch (error) {
    logger.error(`[Epoch] Re-encrypting the new-era metadata for ${conversationId} failed:`, error)
    return 'unavailable'
  }

  await writeState(conversationId, { epoch, rotatedAt: now, messageSeq: status.messageSeq })
  return 'rotated'
}

export async function rotateGroupEpochNow(conversationId: string): Promise<EpochRotationOutcome> {
  return maybeRotateGroupEpoch(conversationId, { force: true })
}

// Reload in the middle of a rotation: finish it with the token already issued by the server.
export async function resumePendingGroupRotation(conversationId: string): Promise<void> {
  const local = await readState(conversationId)
  if (!local?.pendingToken) return
  await maybeRotateGroupEpoch(conversationId)
}

async function defaultListGroups(): Promise<string[]> {
  const { useConversationStore } = await import('@store/conversation')
  return useConversationStore
    .getState()
    .conversations.filter((conversation) => conversation.isGroup)
    .map((conversation) => conversation.id)
}

export async function resumePendingGroupRotations(
  listGroups: () => string[] | Promise<string[]> = defaultListGroups
): Promise<void> {
  for (const conversationId of await listGroups()) {
    const local = await readState(conversationId)
    if (!local?.pendingToken) continue
    try {
      await maybeRotateGroupEpoch(conversationId)
    } catch (error) {
      logger.warn(`[Epoch] Completing the pending rotation failed for ${conversationId}:`, error)
    }
  }
}

export interface GroupEpochLoopOptions {
  intervalMs?: number
  initialDelayMs?: number
  listGroups?: () => string[] | Promise<string[]>
  rotate?: (conversationId: string) => Promise<unknown>
}

export function startGroupEpochLoop(options: GroupEpochLoopOptions = {}): () => void {
  const intervalMs = Math.max(60_000, options.intervalMs ?? GROUP_EPOCH_ROTATION_INTERVAL_MS)
  const initialDelayMs = Math.max(
    0,
    options.initialDelayMs ?? GROUP_EPOCH_ROTATION_INITIAL_DELAY_MS
  )
  const rotate = options.rotate ?? maybeRotateGroupEpoch
  const listGroups = options.listGroups ?? defaultListGroups

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  const schedule = (delay: number) => {
    if (stopped) return
    timer = setTimeout(tick, delay)
  }

  const tick = async () => {
    if (stopped || running) return
    running = true
    try {
      for (const conversationId of await listGroups()) {
        if (stopped) break
        try {
          await rotate(conversationId)
        } catch (error) {
          logger.warn(`[Epoch] Scheduled rotation failed for ${conversationId}:`, error)
        }
      }
    } finally {
      running = false
      schedule(intervalMs)
    }
  }

  schedule(initialDelayMs)

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = undefined
  }
}

export function resetGroupEpochStateForTests(): void {
  memory.clear()
  inFlight.clear()
}
