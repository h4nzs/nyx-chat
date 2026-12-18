// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

// Link state lives in Redis sealed; pendingId is a bearer secret only the new device holds.

import { randomUUID } from 'node:crypto'

export const LINK_PENDING_TTL_SECONDS = 300

export const LINK_TOKEN_PATTERN = /^[0-9a-f]{64}$/

export const linkTokenKey = (token: string) => `linking_token:${token}`
export const pendingLinkKey = (pendingId: string) => `link_pending:${pendingId}`
export const linkStateKey = (pendingId: string) => `link_state:${pendingId}`

export interface LinkingStore {
  get(key: string): Promise<string | null>
  setEx(key: string, ttlSeconds: number, value: string): Promise<unknown>
  del(...keys: string[]): Promise<unknown>
  // GETDEL: a QR token must be read and burned in one atomic step.
  getDel(key: string): Promise<string | null>
  compareAndSet(key: string, expected: string, value: string, ttlSeconds: number): Promise<boolean>
}

export interface LinkingSealer {
  seal(plaintext: string): Promise<string>
  open(sealed: string | null | undefined): Promise<string | null>
}

export interface LinkTokenOwner {
  userId: string
  deviceId: string
}

export interface PendingDeviceLink {
  userId: string
  requestDeviceId: string
  deviceName?: string
  pqPublicKey: string
  signingKeyV2: string
  encryptedPrivateKey: string
  // Device binding is captured at claim, not approve, or the new device would bind the old fingerprint.
  fingerprint?: string
  installationTag?: string | null
  // The server only relays the QR MAC; the old device verifies it.
  linkTag: string
}

export interface ApprovedDeviceLink {
  pending: PendingDeviceLink
  deviceId: string
}

export type LinkState = 'pending' | 'approved' | 'expired'

const STATE_APPROVED_PREFIX = 'approved:'
const STATE_APPROVING = 'approving'

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function parseTokenOwner(raw: string | null): LinkTokenOwner | null {
  const obj = parseObject(raw)
  const userId = nonEmptyString(obj?.userId)
  const deviceId = nonEmptyString(obj?.deviceId) ?? ''
  return userId ? { userId, deviceId } : null
}

function parsePending(raw: string | null): PendingDeviceLink | null {
  const obj = parseObject(raw)
  if (!obj) return null
  const userId = nonEmptyString(obj.userId)
  const pqPublicKey = nonEmptyString(obj.pqPublicKey)
  const signingKeyV2 = nonEmptyString(obj.signingKeyV2)
  const encryptedPrivateKey = nonEmptyString(obj.encryptedPrivateKey)
  const linkTag = nonEmptyString(obj.linkTag)
  if (!userId || !pqPublicKey || !signingKeyV2 || !encryptedPrivateKey || !linkTag) return null
  return {
    userId,
    requestDeviceId: nonEmptyString(obj.requestDeviceId) ?? '',
    deviceName: nonEmptyString(obj.deviceName) ?? undefined,
    pqPublicKey,
    signingKeyV2,
    encryptedPrivateKey,
    fingerprint: nonEmptyString(obj.fingerprint) ?? undefined,
    installationTag: nonEmptyString(obj.installationTag) ?? null,
    linkTag
  }
}

export async function readLinkToken(
  store: LinkingStore,
  sealer: LinkingSealer,
  token: string
): Promise<LinkTokenOwner | null> {
  if (!LINK_TOKEN_PATTERN.test(token)) return null
  const sealed = await store.get(linkTokenKey(token))
  if (!sealed) return null
  return parseTokenOwner(await sealer.open(sealed))
}

export async function consumeLinkToken(
  store: LinkingStore,
  sealer: LinkingSealer,
  token: string
): Promise<LinkTokenOwner | null> {
  if (!LINK_TOKEN_PATTERN.test(token)) return null
  const sealed = await store.getDel(linkTokenKey(token))
  if (!sealed) return null
  return parseTokenOwner(await sealer.open(sealed))
}

export async function createPendingLink(
  store: LinkingStore,
  sealer: LinkingSealer,
  pending: PendingDeviceLink
): Promise<string> {
  const pendingId = randomUUID()
  await store.setEx(
    pendingLinkKey(pendingId),
    LINK_PENDING_TTL_SECONDS,
    await sealer.seal(JSON.stringify(pending))
  )
  await store.setEx(linkStateKey(pendingId), LINK_PENDING_TTL_SECONDS, 'pending')
  return pendingId
}

export async function readPendingLink(
  store: LinkingStore,
  sealer: LinkingSealer,
  pendingId: string
): Promise<PendingDeviceLink | null> {
  const sealed = await store.get(pendingLinkKey(pendingId))
  if (!sealed) return null
  return parsePending(await sealer.open(sealed))
}

export async function getApprovedDeviceId(
  store: LinkingStore,
  pendingId: string
): Promise<string | null> {
  const state = await store.get(linkStateKey(pendingId))
  if (!state || !state.startsWith(STATE_APPROVED_PREFIX)) return null
  const deviceId = state.slice(STATE_APPROVED_PREFIX.length)
  return deviceId.length > 0 ? deviceId : null
}

export async function getLinkState(store: LinkingStore, pendingId: string): Promise<LinkState> {
  const state = await store.get(linkStateKey(pendingId))
  if (!state) return 'expired'
  if (state.startsWith(STATE_APPROVED_PREFIX)) return 'approved'
  return (await store.get(pendingLinkKey(pendingId))) ? 'pending' : 'expired'
}

// Approve twice must not create a second device.
export async function approvePendingLink(
  store: LinkingStore,
  sealer: LinkingSealer,
  pendingId: string,
  approverUserId: string,
  deviceId: string
): Promise<ApprovedDeviceLink | null> {
  const pending = await readPendingLink(store, sealer, pendingId)
  if (!pending || pending.userId !== approverUserId) return null
  if ((await getLinkState(store, pendingId)) !== 'pending') return null
  const claimed = await store.compareAndSet(
    linkStateKey(pendingId),
    'pending',
    `${STATE_APPROVED_PREFIX}${deviceId}`,
    LINK_PENDING_TTL_SECONDS
  )
  if (!claimed) return null
  return { pending, deviceId }
}

export async function claimPendingApproval(
  store: LinkingStore,
  sealer: LinkingSealer,
  pendingId: string,
  approverUserId: string
): Promise<PendingDeviceLink | null> {
  const pending = await readPendingLink(store, sealer, pendingId)
  if (!pending || pending.userId !== approverUserId) return null
  const claimed = await store.compareAndSet(
    linkStateKey(pendingId),
    'pending',
    STATE_APPROVING,
    LINK_PENDING_TTL_SECONDS
  )
  return claimed ? pending : null
}

export async function finishPendingApproval(
  store: LinkingStore,
  pendingId: string,
  deviceId: string
): Promise<boolean> {
  return store.compareAndSet(
    linkStateKey(pendingId),
    STATE_APPROVING,
    `${STATE_APPROVED_PREFIX}${deviceId}`,
    LINK_PENDING_TTL_SECONDS
  )
}

export async function releasePendingApproval(
  store: LinkingStore,
  pendingId: string
): Promise<void> {
  await store.compareAndSet(
    linkStateKey(pendingId),
    STATE_APPROVING,
    'pending',
    LINK_PENDING_TTL_SECONDS
  )
}

export async function denyPendingLink(store: LinkingStore, pendingId: string): Promise<void> {
  await store.del(pendingLinkKey(pendingId), linkStateKey(pendingId))
}

export async function takeApprovedLink(
  store: LinkingStore,
  sealer: LinkingSealer,
  pendingId: string
): Promise<ApprovedDeviceLink | null> {
  const state = await store.get(linkStateKey(pendingId))
  if (!state || !state.startsWith(STATE_APPROVED_PREFIX)) return null
  const consumed = await store.getDel(linkStateKey(pendingId))
  if (!consumed || !consumed.startsWith(STATE_APPROVED_PREFIX)) return null
  const deviceId = consumed.slice(STATE_APPROVED_PREFIX.length)
  const pending = await readPendingLink(store, sealer, pendingId)
  await store.del(pendingLinkKey(pendingId))
  if (!pending || !deviceId) return null
  return { pending, deviceId }
}
