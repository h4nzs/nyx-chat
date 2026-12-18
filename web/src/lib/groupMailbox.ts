// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { api } from '@lib/api'
import { getDeliveryTokenMap, getMyDeliveryToken, getMyGroupToken } from '@lib/groupPseudonyms'
import { base64UrlToBytes, bytesToBase64Url } from './base64url'

// Tag = HMAC(memberToken, this label): the server never sees a member id.
export const MAILBOX_TAG_LABEL = 'nyx-mailbox-v1'

export const MAILBOX_MAX_PAYLOAD_BYTES = 8 * 1024

export const MAILBOX_MAX_ITEMS_PER_POST = 32

export const MAILBOX_POLL_INTERVAL_MS = 10_000

export type MailboxKind = 'KEY_REQUEST' | 'KEY_ENVELOPE' | 'META' | 'COVER'

export interface MailboxPostItem {
  kind: MailboxKind
  tag?: string
  payload: string
}

export interface MailboxItem {
  id: string
  kind: string
  tag?: string
  payload: string
  createdAt: string
}

export interface MailboxPullPage {
  epoch: number
  items: MailboxItem[]
  nextCursor: string | null
  truncated: boolean
}

export async function deriveMailboxTag(
  memberToken: string | undefined | null
): Promise<string | undefined> {
  if (!memberToken) return undefined
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(memberToken),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(MAILBOX_TAG_LABEL))
  return bytesToBase64Url(new Uint8Array(signature))
}

export function encodeMailboxPayload(value: unknown): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  if (bytes.length > MAILBOX_MAX_PAYLOAD_BYTES) return null
  return bytesToBase64Url(bytes)
}

export function decodeMailboxPayload<T = Record<string, unknown>>(payload: string): T | null {
  try {
    const bytes = base64UrlToBytes(payload)
    if (bytes.length === 0 || bytes.length > MAILBOX_MAX_PAYLOAD_BYTES) return null
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' ? (parsed as T) : null
  } catch {
    return null
  }
}

export async function postGroupMailboxItems(
  conversationId: string,
  items: readonly MailboxPostItem[]
): Promise<number> {
  if (items.length === 0) return 0
  const token = getMyGroupToken(conversationId)
  if (!token) return 0

  let written = 0
  for (let i = 0; i < items.length; i += MAILBOX_MAX_ITEMS_PER_POST) {
    const chunk = items.slice(i, i + MAILBOX_MAX_ITEMS_PER_POST)
    const res = await api<{ written?: number }>(
      `/api/groups/${encodeURIComponent(conversationId)}/mailbox`,
      {
        method: 'POST',
        body: JSON.stringify({ token, items: chunk }),
        timeoutMs: 15_000,
        anonymous: true
      }
    )
    written += Number(res?.written ?? 0)
  }
  return written
}

export interface KeyEnvelopeInput {
  userId: string
  key: string
  targetDeviceKey?: string
  senderId?: string
  senderDeviceKey?: string
  senderSigningKeyV2?: string
}

export async function postGroupKeyEnvelopes(
  conversationId: string,
  envelopes: readonly KeyEnvelopeInput[],
  skipUserIds?: ReadonlySet<string>
): Promise<Set<string>> {
  const delivered = new Set<string>()
  if (envelopes.length === 0) return delivered

  const tokenMap = getDeliveryTokenMap(conversationId)
  if (!tokenMap || !getMyGroupToken(conversationId)) return delivered

  const items: MailboxPostItem[] = []
  for (const envelope of envelopes) {
    if (!envelope.userId || !envelope.key) continue
    if (skipUserIds?.has(envelope.userId)) continue
    const tag = await deriveMailboxTag(tokenMap[envelope.userId])
    if (!tag) continue
    const payload = encodeMailboxPayload({
      k: envelope.key,
      t: envelope.targetDeviceKey,
      sp: envelope.senderId,
      sd: envelope.senderDeviceKey,
      ss2: envelope.senderSigningKeyV2
    })
    if (!payload) continue
    items.push({ kind: 'KEY_ENVELOPE', tag, payload })
    delivered.add(envelope.userId)
  }
  if (items.length === 0) return delivered

  try {
    const written = await postGroupMailboxItems(conversationId, items)
    if (written < items.length) {
      console.warn(`[Mailbox] ${conversationId}: only ${written}/${items.length} items written`)
      return new Set()
    }
  } catch (error) {
    console.warn('[Mailbox] Envelope post failed, using the old path:', error)
    return new Set()
  }
  return delivered
}

export async function pullGroupMailbox(
  conversationId: string,
  options: { cursor?: string; limit?: number } = {}
): Promise<MailboxPullPage | null> {
  const token = getMyGroupToken(conversationId) ?? getMyDeliveryToken(conversationId)
  if (!token) return null

  type RawPage = {
    epoch?: number
    items?: MailboxItem[]
    nextCursor?: string | null
    truncated?: boolean
  }
  let page: RawPage
  try {
    page = await api<RawPage>(`/api/groups/${encodeURIComponent(conversationId)}/mailbox/pull`, {
      method: 'POST',
      body: JSON.stringify({
        token,
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit ? { limit: options.limit } : {})
      }),
      timeoutMs: 15_000,
      anonymous: true
    })
  } catch (error) {
    const status = (error as { status?: number }).status
    if (status === 403 || status === 404 || status === 429) return null
    throw error
  }

  return {
    epoch: Number(page?.epoch ?? 0),
    items: Array.isArray(page?.items) ? page.items : [],
    nextCursor: typeof page?.nextCursor === 'string' ? page.nextCursor : null,
    truncated: page?.truncated === true
  }
}

const cursors = new Map<string, string>()
const processed = new Set<string>()
const PROCESSED_MAX = 2000

function markProcessed(id: string): void {
  if (processed.has(id)) return
  if (processed.size >= PROCESSED_MAX) {
    const oldest = processed.values().next().value
    if (oldest !== undefined) processed.delete(oldest)
  }
  processed.add(id)
}

const MAX_PAGES_PER_TICK = 5

async function getMyDeviceIdentityKey(): Promise<string | undefined> {
  try {
    const { getMyPqIdentityKeyB64 } = await import('@utils/crypto')
    return await getMyPqIdentityKeyB64()
  } catch {
    return undefined
  }
}

export function resetGroupMailboxStateForTests(): void {
  cursors.clear()
  processed.clear()
}

export async function processGroupMailbox(conversationId: string): Promise<number> {
  const myTag = await deriveMailboxTag(getMyDeliveryToken(conversationId))
  let handled = 0

  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_TICK; pageIndex += 1) {
    const cursor = cursors.get(conversationId)
    const page = await pullGroupMailbox(conversationId, cursor ? { cursor } : {})
    if (!page) return handled
    let retryNeeded = false

    for (const item of page.items) {
      if (processed.has(item.id)) continue
      if (item.kind !== 'KEY_ENVELOPE') {
        markProcessed(item.id)
        continue
      }
      if (item.tag !== myTag) {
        markProcessed(item.id)
        continue
      }

      const envelope = decodeMailboxPayload<{
        k?: string
        t?: string
        sp?: string
        sd?: string
        ss2?: string
      }>(item.payload)
      if (!envelope?.k || !envelope.sp) {
        markProcessed(item.id)
        continue
      }
      if (envelope.t && envelope.t !== (await getMyDeviceIdentityKey())) {
        markProcessed(item.id)
        continue
      }

      try {
        const { storeReceivedSessionKey } = await import('@utils/crypto')
        await storeReceivedSessionKey({
          conversationId,
          encryptedKey: envelope.k,
          type: 'GROUP_KEY',
          senderId: envelope.sp,
          senderDeviceKey: envelope.sd,
          senderSigningKeyV2: envelope.ss2
        })
        markProcessed(item.id)
        handled += 1
      } catch (error) {
        console.warn('[Mailbox] Key envelope failed to process:', error)
        retryNeeded = true
        break
      }
    }

    if (retryNeeded) break
    if (page.nextCursor) cursors.set(conversationId, page.nextCursor)
    if (!page.truncated) break
  }

  return handled
}

export interface GroupMailboxLoopOptions {
  intervalMs?: number
  listGroups?: () => string[] | Promise<string[]>
  process?: (conversationId: string) => Promise<unknown>
}

export function startGroupMailboxLoop(options: GroupMailboxLoopOptions = {}): () => void {
  const intervalMs = Math.max(2_000, options.intervalMs ?? MAILBOX_POLL_INTERVAL_MS)
  const process = options.process ?? processGroupMailbox
  const listGroups =
    options.listGroups ??
    (async () => {
      const { useConversationStore } = await import('@store/conversation')
      return useConversationStore
        .getState()
        .conversations.filter((conversation) => conversation.isGroup)
        .map((conversation) => conversation.id)
    })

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
          await process(conversationId)
        } catch (error) {
          console.warn(`[Mailbox] Poll failed for ${conversationId}:`, error)
        }
      }
    } finally {
      running = false
      schedule(intervalMs)
    }
  }

  schedule(1_000)

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = undefined
  }
}
