// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { useAuthStore } from '@store/auth'
import { useConversationStore } from '@store/conversation'
import { asMessageId, asConversationId, asUserId, MAX_MESSAGE_TTL_SECONDS } from '@nyx/shared'
import type { Message, RawServerMessage } from '@nyx/shared'
import { getSodium } from '@lib/sodiumInitializer'
import { shadowVault } from '@lib/shadowVaultDb'
import { sanitizeDisplayFilename } from '@lib/fileUtils'
import { isSafeAttachmentUrl, isSafeMetadataSize, resolveFileMimeType } from '@lib/fileMetadata'
import {
  isPlainObject,
  isFileMetadata,
  isSilentPayload,
  isStoryReplyPayload,
  isSystemMessagePayload,
  type StoryReplyPayload
} from '@utils/typeGuards'
import { handleStoryControlMessage } from '@lib/storyInbox'
import { recordIncomingStoryReply, resolveVerifiedStoryReply } from '@lib/storyReply'
import { createPollState, parsePollCreatePayload } from '@lib/polls'
import { parseLinkPreviewPayload } from '@lib/linkPreview'

export async function resolveCanonicalProfileIdentity(
  conversationId: string,
  rawId: string
): Promise<string> {
  try {
    const { resolvePseudonymToUserId } = await import('@lib/groupPseudonyms')
    const real = resolvePseudonymToUserId(conversationId, rawId)
    return real || rawId
  } catch {
    return rawId
  }
}
import {
  decryptMessage,
  deriveSessionKeyAsRecipient,
  storeRatchetStateSecurely,
  retrieveRatchetStateSecurely
} from '@utils/crypto'
import { createLogger } from './logger'

const logger = createLogger('lib/messagePipeline')

export function createRepliedToForStoryReply(
  conversationId: string,
  storyAuthorId: string,
  storyText: string | null | undefined,
  hasMedia: boolean | undefined
): Message {
  return {
    id: asMessageId('story_mock'),
    conversationId: asConversationId(conversationId),
    senderId: asUserId(storyAuthorId),
    sender: { id: asUserId(storyAuthorId) },
    content: storyText || (hasMedia ? '📷 Story' : 'Story'),
    createdAt: new Date().toISOString(),
    reactions: []
  } as Message
}

async function applyVerifiedStoryReply(
  message: Message,
  metadata: StoryReplyPayload,
  rawMessageId: string
): Promise<Message> {
  const verified = await resolveVerifiedStoryReply({
    storyId: metadata.storyId,
    storyAuthorId: metadata.storyAuthorId,
    conversationId: String(message.conversationId)
  })
  if (!verified) {
    return { ...message, content: metadata.text, repliedTo: undefined }
  }
  const senderId = await resolveCanonicalProfileIdentity(
    String(message.conversationId),
    String(message.senderId)
  )
  void recordIncomingStoryReply({
    storyId: verified.storyId,
    messageId: rawMessageId,
    senderId,
    text: metadata.text ?? '',
    conversationId: String(message.conversationId),
    createdAt: message.createdAt
  }).catch((e) => logger.warn('Failed to record incoming story reply', e))
  return {
    ...message,
    content: metadata.text,
    repliedTo: createRepliedToForStoryReply(
      String(message.conversationId),
      String(verified.senderId),
      verified.text,
      verified.hasMedia
    )
  }
}

export function captureSentAt(parsed: Record<string, unknown>, target: { sentAt?: number }): void {
  const raw = parsed.sentAt
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
  if (Number.isFinite(value) && value > 0) target.sentAt = value
  delete parsed.sentAt
}

export function captureAutoDelete(
  parsed: Record<string, unknown>,
  target: { autoDelete?: boolean }
): void {
  const raw = parsed.autoDelete
  if (raw === true || raw === 'true') target.autoDelete = true
  delete parsed.autoDelete
}

export function captureExpireTimer(
  parsed: Record<string, unknown>,
  target: { expireTimer?: number; autoDelete?: boolean }
): void {
  const raw = parsed.expireTimer
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
  if (Number.isFinite(value) && value > 0) {
    target.expireTimer = Math.min(Math.floor(value), MAX_MESSAGE_TTL_SECONDS)
    target.autoDelete = true
  }
  delete parsed.expireTimer
}

export function captureSilent(
  parsed: Record<string, unknown>,
  target: { isSilent?: boolean }
): void {
  const raw = parsed.silent
  if (raw === true || raw === 'true') target.isSilent = true
  delete parsed.silent
}

function captureLinkPreview(
  parsed: Record<string, unknown>,
  body: string | null,
  target: Message
): void {
  const raw = parsed.linkPreview
  delete parsed.linkPreview
  if (raw === undefined || !body) return
  const preview = parseLinkPreviewPayload(raw, body)
  if (preview) target.linkPreview = preview
}

export async function decryptMessageObject(
  rawMsg: RawServerMessage | Message,
  seenIds = new Set<string>(),
  depth = 0,
  options: { skipRetries?: boolean } = {}
): Promise<Message | null> {
  const currentUser = useAuthStore.getState().user

  let parsedTempId: number | undefined = undefined
  if (typeof rawMsg.tempId === 'number' && Number.isSafeInteger(rawMsg.tempId)) {
    parsedTempId = rawMsg.tempId
  } else if (typeof rawMsg.tempId === 'string' && /^\d+$/.test(rawMsg.tempId)) {
    const num = Number(rawMsg.tempId)
    if (Number.isSafeInteger(num)) parsedTempId = num
  }

  let finalMessage: Message = {
    id: asMessageId(rawMsg.id),
    tempId: parsedTempId,
    type: rawMsg.type,
    conversationId: asConversationId(rawMsg.conversationId),
    senderId: asUserId(rawMsg.senderId),
    sender: rawMsg.sender
      ? {
          ...rawMsg.sender,
          id: asUserId(rawMsg.sender.id)
        }
      : undefined,
    seq: rawMsg.seq,
    createdAt: rawMsg.createdAt,
    content: rawMsg.content,
    fileUrl: rawMsg.fileUrl && !isSafeAttachmentUrl(rawMsg.fileUrl) ? undefined : rawMsg.fileUrl,
    fileKey: rawMsg.fileKey,
    fileKeyToken: rawMsg.fileKeyToken,
    fileName: rawMsg.fileName ? sanitizeDisplayFilename(rawMsg.fileName) : rawMsg.fileName,
    fileType: rawMsg.fileType
      ? resolveFileMimeType(rawMsg.fileType, rawMsg.fileName)
      : rawMsg.fileType,
    fileSize: isSafeMetadataSize(rawMsg.fileSize) ? rawMsg.fileSize : undefined,
    sessionId: rawMsg.sessionId,
    isBlindAttachment: rawMsg.isBlindAttachment,
    repliedToId: rawMsg.repliedToId ? asMessageId(rawMsg.repliedToId) : undefined,
    expiresAt: rawMsg.expiresAt,
    isViewOnce: rawMsg.isViewOnce,
    reactions: []
  }

  if (seenIds.has(rawMsg.id) || depth > 10) {
    return finalMessage
  }
  seenIds.add(rawMsg.id)

  const conversation = useConversationStore
    .getState()
    .conversations.find((c) => c.id === rawMsg.conversationId)
  const isGroup = conversation?.isGroup || false

  try {
    if (currentUser && !isGroup && (rawMsg.senderId === currentUser.id || !rawMsg.senderId)) {
      const { retrieveMessageKeySecurely } = await import('@utils/crypto')
      let mk = await retrieveMessageKeySecurely(rawMsg.id)
      if (!mk && rawMsg.tempId) {
        mk = await retrieveMessageKeySecurely(`temp_${rawMsg.tempId}`)
      }

      if (mk) {
        const { worker_crypto_secretbox_xchacha20poly1305_open_easy } =
          await import('@lib/crypto-worker-proxy')
        const sodium = await getSodium()

        const rawCipher: unknown = rawMsg.content
        let cipherTextToUse: string | null | undefined =
          rawCipher === null ? null : rawCipher === undefined ? undefined : String(rawCipher)

        const unwrap = (str: string): string => {
          if (str && typeof str === 'string' && str.trim().startsWith('{')) {
            try {
              const p = JSON.parse(str) as { ciphertext?: string }
              if (p.ciphertext) return unwrap(String(p.ciphertext))
            } catch (_e) {}
          }
          return str
        }

        cipherTextToUse = unwrap(cipherTextToUse || '')

        if (cipherTextToUse) {
          try {
            const combined = sodium.from_base64(
              cipherTextToUse,
              sodium.base64_variants.URLSAFE_NO_PADDING
            )
            const nonce = combined.slice(0, 24)
            const encrypted = combined.slice(24)
            const decryptedBytes = await worker_crypto_secretbox_xchacha20poly1305_open_easy(
              encrypted,
              nonce,
              mk
            )
            const { trimPaddedPlaintext } = await import('@lib/drProtocol')
            let plainText = sodium.to_string(trimPaddedPlaintext(decryptedBytes))

            if (plainText && plainText.trim().startsWith('{')) {
              try {
                const parsed = JSON.parse(plainText)
                if (!isPlainObject(parsed)) return finalMessage
                captureSentAt(parsed as Record<string, unknown>, finalMessage)
                captureAutoDelete(parsed as Record<string, unknown>, finalMessage)
                captureExpireTimer(parsed as Record<string, unknown>, finalMessage)
                captureSilent(parsed as Record<string, unknown>, finalMessage)
                const previewBody =
                  parsed.content !== undefined
                    ? String(parsed.content)
                    : parsed.text !== undefined
                      ? String(parsed.text)
                      : null
                captureLinkPreview(parsed as Record<string, unknown>, previewBody, finalMessage)
                if (parsed.senderId) {
                  finalMessage.senderId = asUserId(String(parsed.senderId))
                  if (!finalMessage.sender)
                    finalMessage.sender = { id: asUserId(String(parsed.senderId)) }
                  else finalMessage.sender.id = asUserId(String(parsed.senderId))
                }
                if (parsed.profileKey) {
                  const { saveProfileKey } = await import('@lib/keychainDb')
                  const profileKeyToSave = String(parsed.profileKey)
                  const canonicalId = await resolveCanonicalProfileIdentity(
                    String(finalMessage.conversationId),
                    String(finalMessage.senderId || '')
                  )
                  await saveProfileKey(canonicalId, profileKeyToSave).catch((e: unknown) =>
                    logger.warn('[pipeline] save profile key failed', e)
                  )
                  delete parsed.profileKey
                }
                delete parsed.senderId
                delete parsed.senderDeviceKey
                const innerValue =
                  parsed.content !== undefined
                    ? String(parsed.content)
                    : parsed.text !== undefined
                      ? String(parsed.text)
                      : null
                if (innerValue !== null && Object.keys(parsed).length === 1) {
                  plainText = innerValue
                  try {
                    const innerParsed = JSON.parse(plainText)
                    if (isPlainObject(innerParsed) && innerParsed.profileKey) {
                      const { saveProfileKey } = await import('@lib/keychainDb')
                      await saveProfileKey(
                        finalMessage.senderId || '',
                        String(innerParsed.profileKey)
                      ).catch((e: unknown) =>
                        logger.warn('[pipeline] save profile key (in message) failed', e)
                      )
                      delete innerParsed.profileKey
                      if (innerParsed.text !== undefined && Object.keys(innerParsed).length === 1) {
                        plainText = String(innerParsed.text)
                      } else if (
                        innerParsed.content !== undefined &&
                        Object.keys(innerParsed).length === 1
                      ) {
                        plainText = String(innerParsed.content)
                      } else {
                        plainText = JSON.stringify(innerParsed)
                      }
                    }
                  } catch (_e) {}
                } else {
                  plainText = JSON.stringify(parsed)
                }
              } catch (_e) {}
            }

            finalMessage = { ...finalMessage, content: plainText }

            if (
              finalMessage.content &&
              finalMessage.content.startsWith('{') &&
              finalMessage.content.includes('"type":"file"')
            ) {
              try {
                const parsed = JSON.parse(finalMessage.content)
                if (isFileMetadata(parsed)) {
                  const metadata = parsed
                  finalMessage = {
                    ...finalMessage,
                    fileUrl: metadata.url,
                    fileKey: metadata.key,
                    fileKeyToken: metadata.keyToken,
                    fileName: metadata.name
                      ? sanitizeDisplayFilename(metadata.name)
                      : metadata.name,
                    fileSize: metadata.size,
                    fileType: resolveFileMimeType(metadata.mimeType, metadata.name),
                    content: null,
                    isBlindAttachment: true
                  }
                }
              } catch (_e) {}
            } else if (
              finalMessage.content &&
              finalMessage.content.startsWith('{') &&
              finalMessage.content.includes('"type":"story_reply"')
            ) {
              try {
                const parsed = JSON.parse(finalMessage.content)
                if (isStoryReplyPayload(parsed)) {
                  finalMessage = await applyVerifiedStoryReply(
                    finalMessage,
                    parsed,
                    String(rawMsg.id)
                  )
                }
              } catch (_e) {}
            }
            if (rawMsg.repliedTo) {
              const repl = await decryptMessageObject(
                rawMsg.repliedTo as RawServerMessage,
                seenIds,
                depth + 1,
                options
              )
              if (repl) finalMessage.repliedTo = repl
            } else if (rawMsg.repliedToId) {
              try {
                const { shadowVault } = await import('@lib/shadowVaultDb')
                const localRepliedMsg = await shadowVault.getMessage(rawMsg.repliedToId)
                if (localRepliedMsg) finalMessage.repliedTo = localRepliedMsg
              } catch (e) {
                logger.error('[Vault] Failed to fetch replied message locally', e)
              }
            }
            return finalMessage
          } catch (e) {
            logger.error('Self-decrypt failed with stored key:', e)
          }
        }
      }
      if (rawMsg.senderId === currentUser.id) {
        return finalMessage
      }
    }

    const rawContent: unknown = rawMsg.content
    let contentToDecrypt: string | undefined =
      rawContent === undefined ? undefined : String(rawContent)

    if (!contentToDecrypt) {
      contentToDecrypt =
        (('fileKey' in rawMsg ? rawMsg.fileKey : undefined) || rawMsg.content) ?? undefined
    }

    if (
      !contentToDecrypt ||
      contentToDecrypt === 'waiting_for_key' ||
      contentToDecrypt === '[Requesting key to decrypt...]'
    ) {
      return finalMessage
    }

    const isLikelyEncrypted = (str: string) => {
      const trimmed = str.trim()
      if (
        trimmed.startsWith('{') &&
        (trimmed.includes('"header"') ||
          trimmed.includes('"ciphertext"') ||
          trimmed.includes('"dr"'))
      ) {
        return true
      }
      const base64Regex = /^[A-Za-z0-9+/_-]+={0,2}$/
      if (base64Regex.test(trimmed) && trimmed.length > 20) {
        return true
      }
      return false
    }

    if (!isLikelyEncrypted(contentToDecrypt)) {
      return finalMessage
    }

    if (!isGroup && contentToDecrypt.startsWith('{') && contentToDecrypt.includes('"x3dh":')) {
      const existingState = await retrieveRatchetStateSecurely(rawMsg.conversationId)
      if (!existingState) {
        try {
          const payload = JSON.parse(contentToDecrypt) as {
            ciphertext?: string
            x3dh?: {
              initiatorSigningKey: string
              initiatorCiphertexts: string
              otpkId?: number
              handshakeVersion?: number
              initiatorSigningKeyV2?: string
            }
          }
          const { retrieveMessageKeySecurely } = await import('@utils/crypto')
          const mk = await retrieveMessageKeySecurely(rawMsg.id)

          if (mk) {
            contentToDecrypt = payload.ciphertext
          } else if (payload.x3dh && payload.ciphertext) {
            const { initiatorCiphertexts, otpkId, handshakeVersion, initiatorSigningKeyV2 } =
              payload.x3dh

            let initiatorV2KeyMismatch = false
            try {
              const { fetchPreKeyBundle } = await import('@utils/crypto')
              const myId = useAuthStore.getState().user?.id
              const conv = (await import('@store/conversation')).useConversationStore
                .getState()
                .conversations.find((c) => c.id === rawMsg.conversationId)
              const peerId =
                conv?.participants.find((p) => (('userId' in p ? p.userId : p.id) || p.id) !== myId)
                  ?.userId || rawMsg.senderId

              if (peerId) {
                const bundle = await fetchPreKeyBundle(peerId)
                if (
                  handshakeVersion === 2 &&
                  bundle.signingKeyV2 &&
                  initiatorSigningKeyV2 &&
                  bundle.signingKeyV2 !== initiatorSigningKeyV2
                ) {
                  initiatorV2KeyMismatch = true
                }
                const { observePeerIdentityKey } = await import('@lib/peerIdentityTrust')
                const observation = await observePeerIdentityKey(
                  peerId,
                  bundle.pqIdentityKey ?? '',
                  {
                    signingKeyV2: bundle.signingKeyV2
                  }
                )
                if (observation.status === 'changed') {
                  const { t } = await import('i18next')
                  const { default: toast } = await import('react-hot-toast')
                  const useDynamicIslandStore = (await import('@store/dynamicIsland')).default

                  const peerName = rawMsg.sender?.name || t('common:defaults.unknown_user')
                  const warningText = t('common:security_key_changed', { name: peerName })

                  ;(await import('@store/message')).useMessageStore
                    .getState()
                    .addSystemMessage(rawMsg.conversationId, warningText)
                  toast.error(warningText, { icon: '🛡️', duration: 6000 })

                  useDynamicIslandStore.getState().addActivity(
                    {
                      type: 'notification',
                      sender: { name: 'NYX_SHIELD' },
                      message: warningText,
                      link: `/chat/${rawMsg.conversationId}`
                    },
                    6000
                  )
                }
              }
            } catch (e) {
              logger.error('[X3DH] Failed to verify peer identity', e)
            }

            if (initiatorV2KeyMismatch) {
              throw new Error('X3DH v2: initiator verification key does not match the peer bundle')
            }

            const { getPqEncryptionKeyPair, getPqSignedPreKeyPair } = useAuthStore.getState()

            const myPqIdentityKeyPair = await getPqEncryptionKeyPair()
            const myPqSignedPreKeyPair = await getPqSignedPreKeyPair()

            const sessionKey = await deriveSessionKeyAsRecipient(
              myPqIdentityKeyPair,
              myPqSignedPreKeyPair,
              initiatorCiphertexts,
              otpkId,
              handshakeVersion,
              initiatorSigningKeyV2
            )

            const { worker_dr_init_bob } = await import('@lib/crypto-worker-proxy')
            const newState = await worker_dr_init_bob({
              sk: sessionKey,
              myPqSignedPreKey: myPqSignedPreKeyPair
            })

            const { attachClientProtocolFields } = await import('@lib/drProtocol')
            const { rotateSpqrStateForNewSession } = await import('@lib/spqrState')
            await rotateSpqrStateForNewSession(rawMsg.conversationId)
            const sodiumForBraid = await getSodium()
            const bobState = attachClientProtocolFields(
              newState,
              {},
              {
                spqrAuthKey: sodiumForBraid.to_base64(
                  sessionKey,
                  sodiumForBraid.base64_variants.URLSAFE_NO_PADDING
                ),
                spqrDirection: 'B2A'
              }
            )

            await storeRatchetStateSecurely(rawMsg.conversationId, bobState)
            contentToDecrypt = JSON.stringify(payload)
          }
        } catch (e) {
          logger.error('[X3DH] Failed to parse/derive from header:', e)
          if (
            e instanceof Error &&
            (e.message.includes('Account upgrade required') ||
              e.message.includes('PQ keys missing'))
          ) {
            throw e
          }
        }
      }
    }

    let result
    let attempts = 0
    const MAX_ATTEMPTS = options.skipRetries ? 1 : 3

    const sessionOrSenderId = isGroup
      ? rawMsg.senderId
      : ('sessionId' in rawMsg ? rawMsg.sessionId : '') || ''

    while (attempts < MAX_ATTEMPTS) {
      result = await decryptMessage(
        contentToDecrypt || '',
        rawMsg.conversationId,
        isGroup,
        sessionOrSenderId,
        rawMsg.id
      )

      if (result.status === 'success' || result.status === 'error') {
        break
      }

      if (result.status === 'pending') {
        attempts++
        if (attempts < MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 800))
        }
      }
    }

    if (result?.status === 'success') {
      let plainText = String(result.value)

      if (!plainText.trimStart().startsWith('{')) {
        finalMessage = { ...finalMessage, content: plainText }
      } else {
        const stripProfileKey = async (text: string): Promise<string> => {
          if (!text || !text.trim().startsWith('{')) return text
          try {
            const parsed = JSON.parse(text)
            if (!isPlainObject(parsed)) return text

            captureSentAt(parsed as Record<string, unknown>, finalMessage)
            captureAutoDelete(parsed as Record<string, unknown>, finalMessage)
            captureExpireTimer(parsed as Record<string, unknown>, finalMessage)
            captureSilent(parsed as Record<string, unknown>, finalMessage)
            const previewBody =
              parsed.content !== undefined
                ? String(parsed.content)
                : parsed.text !== undefined
                  ? String(parsed.text)
                  : null
            captureLinkPreview(parsed as Record<string, unknown>, previewBody, finalMessage)

            if (parsed.senderId) {
              finalMessage.senderId = asUserId(String(parsed.senderId))
              const canonicalId = await resolveCanonicalProfileIdentity(
                String(finalMessage.conversationId),
                String(parsed.senderId)
              )
              if (!finalMessage.sender) finalMessage.sender = { id: asUserId(canonicalId) }
              else finalMessage.sender.id = asUserId(canonicalId)
            }

            if (parsed.profileKey) {
              const { saveProfileKey } = await import('@lib/keychainDb')
              const { useProfileStore } = await import('@store/profile')
              const canonicalId = await resolveCanonicalProfileIdentity(
                String(finalMessage.conversationId),
                String(finalMessage.senderId)
              )
              await saveProfileKey(canonicalId, String(parsed.profileKey))
              const ep =
                typeof parsed.encryptedProfile === 'string'
                  ? parsed.encryptedProfile
                  : rawMsg.sender?.encryptedProfile || null
              useProfileStore.getState().decryptAndCache(canonicalId, ep)
              if (ep && finalMessage.sender) {
                finalMessage.sender.encryptedProfile = ep
                finalMessage.sender.id = asUserId(canonicalId)
              }
              delete parsed.profileKey
              delete parsed.encryptedProfile
            }

            delete parsed.senderId
            delete parsed.senderDeviceKey

            if (parsed.text !== undefined && Object.keys(parsed).length === 1)
              return await stripProfileKey(String(parsed.text))
            if (parsed.content !== undefined && Object.keys(parsed).length === 1)
              return await stripProfileKey(String(parsed.content))

            if (parsed.content && typeof parsed.content === 'string') {
              const inner = await stripProfileKey(parsed.content)
              if (inner !== parsed.content) return inner
            }
            if (parsed.text && typeof parsed.text === 'string') {
              const inner = await stripProfileKey(parsed.text)
              if (inner !== parsed.text) return inner
            }

            return JSON.stringify(parsed)
          } catch {
            return text
          }
        }

        plainText = await stripProfileKey(plainText)
        finalMessage = { ...finalMessage, content: plainText }

        let parsedPayload: unknown
        try {
          parsedPayload = JSON.parse(plainText)
        } catch (_e) {
          parsedPayload = undefined
        }

        if (isFileMetadata(parsedPayload)) {
          const metadata = parsedPayload
          finalMessage = {
            ...finalMessage,
            fileUrl: metadata.url,
            fileKey: metadata.key,
            fileKeyToken: metadata.keyToken,
            fileName: metadata.name ? sanitizeDisplayFilename(metadata.name) : metadata.name,
            fileSize: metadata.size,
            fileType: resolveFileMimeType(metadata.mimeType, metadata.name),
            content: null,
            isBlindAttachment:
              metadata.type === 'file'
                ? ((metadata as { isBlindAttachment?: boolean }).isBlindAttachment ??
                  finalMessage.isBlindAttachment)
                : finalMessage.isBlindAttachment
          }
        } else if (isStoryReplyPayload(parsedPayload)) {
          finalMessage = await applyVerifiedStoryReply(
            finalMessage,
            parsedPayload,
            String(rawMsg.id)
          )
        } else if (isPlainObject(parsedPayload) && parsedPayload.type === 'poll') {
          const pollPayload = parsePollCreatePayload(plainText)
          if (!pollPayload) {
            logger.warn(`[Poll] Ignored invalid poll payload in ${rawMsg.id}`)
            return null
          }
          const authorId = await resolveCanonicalProfileIdentity(
            String(finalMessage.conversationId),
            String(finalMessage.senderId)
          )
          finalMessage = { ...finalMessage, poll: createPollState(pollPayload, authorId) }
        }
      }
    } else if (result?.status === 'pending') {
      // An own message that will not decrypt shows waiting_for_key; it never throws.
      finalMessage.content = result.reason || 'waiting_for_key'
    } else {
      logger.warn(`[Decrypt] Failed for msg ${rawMsg.id}:`, result?.error)
      const errMsg = (result?.error as Error)?.message || ''
      if (errMsg.includes('waiting for key') || errMsg.includes('Missing sender')) {
        finalMessage.content = 'waiting_for_key'
      } else if (
        errMsg.includes('Ratchet Advanced!') ||
        errMsg.includes('ciphertext cannot be decrypted')
      ) {
        if (rawMsg.type !== 'USER') {
          return null
        }
        if (currentUser && rawMsg.senderId === currentUser.id) {
          finalMessage.content = 'waiting_for_key'
        } else {
          finalMessage.content = '🔒 Failed to decrypt message (Key expired)'
          finalMessage.error = true
        }
      } else if (errMsg.includes('older than current state')) {
        if (rawMsg.type !== 'USER') {
          return null
        }
        finalMessage.content = '[Message too old to decrypt]'
        finalMessage.error = true
      } else {
        if (rawMsg.type !== 'USER') {
          return null
        }
        finalMessage.content = '[Decryption Failed: Key out of sync]'
        finalMessage.error = true
      }
      finalMessage.type = 'SYSTEM'
    }

    if (finalMessage.autoDelete && finalMessage.expireTimer) {
      const own = !!currentUser && finalMessage.senderId === currentUser.id
      if (own) {
        const start = finalMessage.sentAt ?? Date.parse(finalMessage.createdAt)
        if (Number.isFinite(start) && !finalMessage.expiresAt) {
          finalMessage.expiresAt = new Date(start + finalMessage.expireTimer * 1000).toISOString()
        }
      } else {
        // Receiver timer starts on read, not at the sender's send time.
        finalMessage.expiresAt = undefined
      }
    }

    if (rawMsg.repliedTo) {
      const repl = await decryptMessageObject(
        rawMsg.repliedTo as RawServerMessage,
        seenIds,
        depth + 1,
        options
      )
      if (repl) finalMessage.repliedTo = repl
    } else if (rawMsg.repliedToId) {
      const localRepliedMsg = await shadowVault.getMessage(rawMsg.repliedToId)
      if (localRepliedMsg) finalMessage.repliedTo = localRepliedMsg
    }

    return finalMessage
  } catch (e) {
    logger.error('Critical error in decryptMessageObject:', e)
    return { ...finalMessage, content: '🔒 Decryption Error', type: 'SYSTEM' }
  }
}

export const evaluateControlMessage = async (
  decrypted: Message,
  conversationId: string
): Promise<boolean> => {
  if (
    (decrypted as Record<string, unknown>).type === 'STORY_KEY' ||
    (decrypted.content && decrypted.content.startsWith('STORY_KEY:'))
  ) {
    try {
      const payloadStr = decrypted.content ? decrypted.content.replace('STORY_KEY:', '') : ''
      const parsed = JSON.parse(payloadStr)
      if (isSilentPayload(parsed)) {
        await handleStoryControlMessage({
          conversationId,
          senderId: String(decrypted.senderId),
          createdAt: decrypted.createdAt,
          payload: parsed
        })
      }
    } catch (e) {
      logger.error('[Stories] Failed to parse incoming story key message', e)
    }
    return true
  }

  if (decrypted.content && decrypted.content.startsWith('{')) {
    try {
      const parsed = JSON.parse(decrypted.content)
      if (!isSystemMessagePayload(parsed)) return true
      const data = parsed

      if (data.type === 'SYSTEM_KEY_REQUEST' && data.targetUserId) {
        const authStore = (await import('@store/auth')).useAuthStore.getState()
        if (authStore.user?.id === data.targetUserId) {
          const requestorId = decrypted.senderId || data.senderId
          if (!requestorId) return true

          const rateLimitKey = `sys_key_req_reply_${conversationId}_${requestorId}` as keyof Window
          const lastReq = (window[rateLimitKey] as number | undefined) || 0
          if (Date.now() - lastReq < 10000) {
            return true
          }
          window[rateLimitKey] = Date.now() as never

          import('@utils/crypto').then(async ({ fulfillGroupKeyRequest }) => {
            try {
              await fulfillGroupKeyRequest({
                conversationId,
                requesterId: requestorId
              })
            } catch (err) {
              logger.error('[System Key Request] Error distributing key', err)
            }
          })
        }
        return true
      }

      if (data.type === 'TIMER' && 'expireTimer' in data) {
        const { canSenderChangeTimer } = await import('@lib/groupPseudonyms')
        const senderId = decrypted.senderId || data.senderId || ''
        if (!senderId || !canSenderChangeTimer(conversationId, String(senderId))) {
          logger.warn('[Timer] Ignored group timer change from a non-admin sender')
          return true
        }
        const raw = (data as { expireTimer?: unknown }).expireTimer
        const seconds =
          typeof raw === 'number' && Number.isFinite(raw) && raw > 0
            ? Math.min(Math.floor(raw), MAX_MESSAGE_TTL_SECONDS)
            : null
        const { useConversationStore } = await import('@store/conversation')
        const conv = useConversationStore
          .getState()
          .conversations.find((c) => c.id === conversationId)
        if ((conv?.expireTimer ?? null) === seconds) return true
        await useConversationStore
          .getState()
          .setConversationTimer(conversationId, seconds, { broadcast: false })
        const { notifyTimerChange } = await import('@lib/disappearingMessages')
        const realId = conv?.isGroup
          ? ((await import('@lib/groupPseudonyms')).resolvePseudonymToUserId(
              conversationId,
              String(senderId)
            ) ?? String(senderId))
          : String(senderId)
        const participant = conv?.participants?.find(
          (p) => String(p.id) === realId || String(p.userId ?? '') === realId
        )
        await notifyTimerChange(
          conversationId,
          seconds,
          decrypted.sender?.name || participant?.name
        )
        return true
      }

      if (data.type === 'PROTOCOL_RESET') {
        logger.warn(
          `[Protocol Reset] Received reset request for conversation ${conversationId}. Forcing key rotation...`
        )
        const { useConversationStore } = await import('@store/conversation')
        useConversationStore.getState().markKeyRotationNeeded(conversationId, true)

        const senderId = decrypted.senderId || data.senderId
        if (senderId) {
          try {
            const { listGroupReceiverStates, deleteGroupReceiverState, deleteRatchetSession } =
              await import('@lib/keychainDb')
            const staleStates = (await listGroupReceiverStates(conversationId))
              .filter((s) => s.senderId === senderId)
              .map((s) => s.id)
            for (const id of staleStates) await deleteGroupReceiverState(id)
            await deleteRatchetSession(conversationId)

            const { fetchPreKeyBundle, establishSessionFromPreKeyBundle } =
              await import('@utils/crypto')
            const { getPeerIdentityTrust } = await import('@lib/peerIdentityTrust')
            const { t } = await import('i18next')
            const { default: toast } = await import('react-hot-toast')
            const useDynamicIslandStore = (await import('@store/dynamicIsland')).default
            const { useMessageStore } = await import('@store/message')

            const existingKey = (await getPeerIdentityTrust(senderId))?.trustedKey
            let retries = 6

            const pollForNewBundle = async () => {
              try {
                const bundle = await fetchPreKeyBundle(senderId)

                if (existingKey && bundle.pqIdentityKey !== existingKey) {
                  await establishSessionFromPreKeyBundle(bundle, senderId)

                  const conv = useConversationStore
                    .getState()
                    .conversations.find((c) => c.id === conversationId)
                  const peer = conv?.participants.find(
                    (p) => (p.userId || p.user?.id || p.id) === senderId
                  )
                  const peerName =
                    peer?.name || peer?.user?.name || t('common:defaults.unknown_user')
                  const warningText = t('common:security_key_changed', { name: peerName })

                  useMessageStore.getState().addSystemMessage(conversationId, warningText)
                  toast.error(warningText, { icon: '🛡️', duration: 6000 })

                  useDynamicIslandStore.getState().addActivity(
                    {
                      type: 'notification',
                      sender: { name: 'NYX_SHIELD' },
                      message: warningText,
                      link: `/chat/${conversationId}`
                    },
                    6000
                  )

                  const { emitGroupKeyRequest } = await import('@lib/transportClient')
                  emitGroupKeyRequest(conversationId)
                } else if (retries > 0) {
                  retries--
                  setTimeout(pollForNewBundle, 1500)
                } else {
                  logger.warn(
                    '[Protocol Reset] Polling timed out waiting for the new PreKeyBundle.'
                  )
                }
              } catch (err) {
                logger.error('[Protocol Reset] Polling error:', err)
              }
            }

            setTimeout(pollForNewBundle, 1000)
          } catch (e) {
            logger.error('Failed to perform real-time security check:', e)
          }
        }
        return true
      }

      if (data.type === 'GROUP_KEY_DISTRIBUTION' || data.type === 'GROUP_KEY') {
        try {
          const { getMyPqIdentityKeyB64, storeReceivedSessionKey } = await import('@utils/crypto')
          const myIdentityKeyB64 = await getMyPqIdentityKeyB64()

          if (data.targetDeviceKey && data.targetDeviceKey !== myIdentityKeyB64) {
            return true
          }

          const authStore = (await import('@store/auth')).useAuthStore.getState()
          const myId = authStore.user?.id

          const myDistributions =
            data.distributions?.filter(
              (d: {
                targetUserId?: string
                userId: string
                targetDeviceKey?: string
                encryptedKey?: string
                key?: string
              }) =>
                (d.targetUserId === myId || d.userId === myId) &&
                (!d.targetDeviceKey || d.targetDeviceKey === myIdentityKeyB64)
            ) || []

          let success = false
          if (myDistributions.length > 0) {
            for (const dist of myDistributions) {
              const extractedKey = dist.encryptedKey || dist.key
              if (!extractedKey) continue
              try {
                await storeReceivedSessionKey({
                  conversationId: data.conversationId || conversationId || '',
                  encryptedKey: extractedKey,
                  type: 'GROUP_KEY',
                  senderId: decrypted.senderId || data.senderId || '',
                  senderDeviceKey: dist.senderDeviceKey || data.senderDeviceKey,
                  senderSigningKeyV2:
                    (dist as { senderSigningKeyV2?: string }).senderSigningKeyV2 ||
                    (data as { senderSigningKeyV2?: string }).senderSigningKeyV2
                })
                success = true
                break
              } catch {}
            }
          } else if (data.encryptedKey || data.key) {
            await storeReceivedSessionKey({
              conversationId: data.conversationId || conversationId || '',
              encryptedKey: data.encryptedKey || data.key || '',
              type: 'GROUP_KEY',
              senderId: decrypted.senderId || data.senderId || '',
              senderDeviceKey: data.senderDeviceKey,
              senderSigningKeyV2: (data as { senderSigningKeyV2?: string }).senderSigningKeyV2
            })
            success = true
          }

          if (success) {
            ;(await import('@store/message')).useMessageStore
              .getState()
              .reDecryptPendingMessages(data.conversationId || conversationId)
            try {
              const { useConversationStore } = await import('@store/conversation')
              const convId = data.conversationId || conversationId
              const conv = useConversationStore
                .getState()
                .conversations.find((c) => c.id === convId)
              if (conv?.isGroup && conv.encryptedMetadata && !conv.decryptedMetadata) {
                await useConversationStore.getState().addOrUpdateConversation({ ...conv })
              }
            } catch (metaErr) {
              logger.warn('[Group Ratchet] Retry decrypt metadata failed:', metaErr)
            }
          } else {
            const requestorId = decrypted.senderId || data.senderId
            if (requestorId) {
              const reqPayload = JSON.stringify({
                type: 'SYSTEM_KEY_REQUEST',
                targetUserId: requestorId
              })
              ;(await import('@store/message')).useMessageStore
                .getState()
                .sendMessage(conversationId, { content: reqPayload, type: 'SYSTEM' }, undefined, {
                  control: true
                })
            }
          }
        } catch (e) {
          logger.error(`[Group Ratchet] Failed to process real-time group key`, e)
        }
        return true
      }
    } catch (e) {
      logger.error(
        `[Shield] Error processing protocol message for conversation ${conversationId}`,
        { error: e, content: decrypted.content }
      )
    }
  }
  return false
}
