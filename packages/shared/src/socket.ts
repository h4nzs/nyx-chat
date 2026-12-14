import type { Conversation, User } from './types.js';
import type { RawServerMessage } from './schemas.js';
import { SubscriptionTier } from './constants.js';

export interface DistributeKeysPayload {
  conversationId: string;
  keys: { userId: string; targetDeviceId?: string; targetDeviceKey?: string; key: string; senderDeviceKey?: string; drHeader?: any }[];
  /** Opaque per-group sender pseudonym, relayed verbatim instead of the
   *  authenticated userId so the key-distribution graph stays unlinkable. */
  senderPseudonym?: string;
}

export interface MessageSendPayload {
  conversationId: string;
  content: string; // ciphertext
  sessionId?: string;
  tempId: number;
  expiresAt?: string;
  pushPayloads?: Record<string, string>; // { userId: encryptedPushPayload }
  repliedToId?: string;
  isViewOnce?: boolean;
  targetRecipients?: string[]; // opaque mailbox recipients
  deleteSecret?: string; // blind authorization for deletion
  /** Opaque per-group sender pseudonym. Absent = legacy. */
  senderPseudonym?: string;
  /** userId -> delivery token, piggybacked on invite messages. */
  targetDeliveryTokens?: Record<string, string>;
}

export interface PushSubscribePayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushVerifyPayload {
  /** The endpoint the subscription was created for; must match the stored row. */
  endpoint: string;
  /** Hex challenge received in the verification push. */
  challenge: string;
}

export interface KeyRequestPayload {
  conversationId: string;
  sessionId: string;
  targetId?: string;
  requesterId?: string;
  requesterPqPublicKey?: string;
  requesterDeviceId?: string;
}

export interface GroupKeyRequestPayload {
  conversationId: string;
  targetSenderId?: string;
  targetDeviceKey?: string;
  requesterId?: string;
  requesterDeviceId?: string;
}

export interface KeyFulfillmentPayload {
  requesterId: string;
  conversationId: string;
  sessionId?: string;
  encryptedKey: string;
  targetDeviceId?: string;
  senderDeviceKey?: string;
  drHeader?: any;
}

export interface ServerToClientEvents {
    connect: () => void;
    disconnect: (reason: string) => void;
    "error": (payload: { message?: string, error?: string }) => void;
    "message:new": (message: RawServerMessage) => void; // RawServerMessage, not the internal Message
    "message:deleted": (payload: { conversationId: string; id: string }) => void;
    "message:viewed": (payload: { messageId: string; conversationId: string }) => void;
    "conversation:new": (conversation: Conversation) => void;
    "conversation:updated": (conversation: Partial<Conversation> & { id: string }) => void;
    "conversation:deleted": (payload: { id: string }) => void;
    "conversation:participant_removed": (payload: { conversationId: string; userId: string }) => void;
    "user:updated": (user: Partial<User> & { id: string }) => void;
    /** One opaque, encrypted receipt batch (no per-message status). */
    "receipt:batch": (payload: {
        conversationId: string;
        id: string;
        ciphertext: string;
        createdAt: string;
    }) => void;
    // Presence and typing are not socket events; they use the conversation-token
    // REST long-poll (web/src/lib/presenceChannel.ts).
    "session:new_key": (payload: {
        conversationId: string;
        sessionId?: string;
        encryptedKey: string;
        type?: 'GROUP_KEY' | 'SESSION_KEY';
        senderId?: string;
        senderDeviceKey?: string;
    }) => void;
    "subscription_updated": (payload: {
        tier: SubscriptionTier;
        expiresAt: string;
    }) => void;
    "group:fulfill_key_request": (payload: {
        conversationId: string;
        requesterId: string;
        requesterPqPublicKey?: string;
        requesterDeviceId?: string;
    }) => void;
    "group:key_request_failed": (payload: { conversationId: string; reason: string }) => void;
    "session:request_key_failed": (payload: { sessionId: string; targetId: string; reason: string }) => void;
    force_logout: (payload?: { jti?: string }) => void;
    'auth:banned': (payload: { reason: string }) => void;
    /**
     * Old device receives a QR token after `auth:request_linking_qr`. The QR holds
     * `${origin}/link?t=<linkingToken>`. The token lasts 5 minutes, one use only.
     */
    'auth:linking_qr_ready': (payload: { linkingToken: string }) => void;
    /**
     * A new device scanned the QR and waits for approval. The decision goes over
     * REST (`/api/auth/link/approve|deny`), not an event, so approval still works
     * while the relay is down.
     */
    'auth:linking_request': (payload: {
        pendingId: string;
        deviceName: string;
        pqPublicKey: string;
        signingKeyV2: string;
        linkToken?: string;
        linkTag?: string;
    }) => void;
    // Emittable events only. Renamed or removed names were deleted so a client
    // cannot listen to a name the server never emits.
    "group:participants_changed": (payload: { conversationId: string }) => void;
    "session:request_key": (payload: { 
        conversationId: string; 
        requesterId: string; 
        sessionId: string;
        requesterPqPublicKey?: string;
        requesterDeviceId?: string;
    }) => void;

    // WEBRTC E2EE signaling
    "webrtc:secure_signal": (payload: { from: string; type: string; payload: string }) => void;

    // Device migration tunnel (server -> client).
    // `chunk` is base64url text, not `ArrayBuffer`: the transport JSON-serializes
    // payloads, so a raw ArrayBuffer becomes `{}` and the content is lost.
    "migration:start": (payload: { roomId: string; totalChunks: number; sealedKey: string }) => void;
    "migration:chunk": (payload: { roomId: string; chunkIndex: number; chunk: string }) => void;
    "migration:ack": (payload: { roomId: string; success: boolean }) => void;
    'message:deleted_remotely': (payload: { messageId: string; conversationId: string; deletedBy: string }) => void;
    /** messageSweeper deletes expired messages in bulk. */
    'message:deleted_batch': (payload: { conversationId: string; messageIds: string[] }) => void;
    "burner:receive": (payload: { roomId: string; ciphertext: string }) => void;
    "burner:terminated": (payload: { roomId: string }) => void;
}

export interface ClientToServerEvents {
    "session:request_key": (payload: KeyRequestPayload) => void;
    "session:fulfill_response": (payload: KeyFulfillmentPayload) => void;
    "messages:distribute_keys": (payload: DistributeKeysPayload, callback: (res: { ok: boolean }) => void) => void;
    "group:request_key": (payload: GroupKeyRequestPayload) => void;
    "group:fulfilled_key": (payload: KeyFulfillmentPayload) => void;
    "push:subscribe": (payload: PushSubscribePayload) => void;
    "push:unsubscribe": () => void;
    // Echo of the one-time challenge push. Only a stored, owned subscription can
    // be verified; the challenge is burned on first match.
    "push:verify": (payload: PushVerifyPayload) => void;
    // Used by `LinkDeviceModal`: the server creates a 5-minute token and answers
    // with `auth:linking_qr_ready`. The token binds to the requester session
    // (userId + deviceId), so the payload carries no key.
    "auth:request_linking_qr": (payload: Record<string, never>, callback: (res: { ok: boolean, qrData?: string }) => void) => void;
    
    // WEBRTC E2EE signaling
    "webrtc:secure_signal": (payload: { to: string; type: string; payload: string }) => void;

    // Device migration tunnel (client -> server).
    // `chunk` is base64url text; see `ServerToClientEvents`.
    "migration:join": (roomId: string) => void;
    "migration:start": (payload: { roomId: string; totalChunks: number; sealedKey: string }) => void;
    "migration:chunk": (payload: { roomId: string; chunkIndex: number; chunk: string }) => void;
    "migration:ack": (payload: { roomId: string; success: boolean }) => void;
    'message:unsend': (payload: { messageId: string; conversationId: string }) => void;
    "burner:send": (payload: { roomId: string; targetDeviceId: string; ciphertext: string; hostUserId: string }, callback: (res: { ok: boolean; error?: string }) => void) => void;
    // ACKs are required: join returns the room state so a guest learns the room
    // was destroyed without waiting for an event, and reply/destroy report
    // failures instead of failing silently in the UI.
    "burner:join": (
      payload: { roomId: string },
      callback: (res: { ok: boolean; terminated?: boolean }) => void
    ) => void;
    "burner:reply": (
      payload: { roomId: string; ciphertext: string },
      callback: (res: { ok: boolean; error?: string; notified?: number }) => void
    ) => void;
    "burner:destroy": (
      payload: { roomId: string; hostUserId?: string },
      callback: (res: { ok: boolean; notified?: number }) => void
    ) => void;
}
