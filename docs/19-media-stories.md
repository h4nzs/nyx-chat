# 19 — Media, Attachments & Stories

How images, videos, files, and voice notes are encrypted, uploaded, cached, decrypted, and rendered — plus the Stories feature.

## 19.1 Attachment encryption (streaming)

```mermaid
flowchart LR
    F[File] --> C{isImage?} -->|yes| Z[prepareMediaForUpload<br/>sanitizeImage: canvas re-encode]
    Z --> E[worker file_encrypt]
    C -->|no| W[warning: video/document metadata] --> E
    E -->|secretstream header+1MB chunks+TAG_FINAL| B[encrypted blob]
    B --> P[presigned PUT to R2]
    P --> M[message JSON carries 32-byte fileKey]
```

- **`file_encrypt`** (`crypto.worker.ts`): libsodium `crypto_secretstream_xchacha20poly1305` — output = `header || chunk(1MB)…` with `TAG_FINAL` on the last chunk. The worker allocates once and streams; it never buffers the whole file.
- **`file_decrypt`** reverses it; truncated files are rejected (missing `TAG_FINAL`).
- The random 32-byte key is delivered **inside the E2EE message metadata** — the server never sees it.
- **View-once media** uses a shorter retention window (`fileRetention`).

## 19.2 Upload path

1. `messageInput.uploadFile` (or `BurnerChat.handleFileUpload` for guests) sanitizes images, encrypts via the worker, caches the ciphertext to OPFS, requests a presigned URL, and PUTs the blob with `Content-Type: application/octet-stream`.
2. Endpoints: `POST /api/uploads/presigned` (authed, folder `avatars`/`attachments`/`groups`/`stories`, size caps 5 MB avatar/group / 500 MB attachments / 50 MB stories) or `POST /api/uploads/burner-presigned` (anonymous, `burner/`, 50 MB). The client sends only `fileType`, `folder`, `fileSize` and retention — **no `fileName`**.
3. R2 object key: `{folder}/{uuid}` (burner: `burner/{uuid}`) — no user id, no extension. Ephemeral files get a `delete-at` metadata timestamp.

### 19.2b Metadata sanitization

- `web/src/lib/mediaUpload.ts` is the shared pre-encryption gate for messages, stories, and burner uploads.
- Raster images are **redrawn on canvas** (`imageSanitizer.ts`, EXIF orientation applied to pixels) and re-encoded, including files < 1 MB and HD mode. EXIF/XMP/IPTC never reach the ciphertext. GIFs keep their frames/animation; comment, plain-text, XMP and ICC blocks are removed at container level (`stripGifMetadata`).
- WebP is stripped of ICC/EXIF/XMP chunks and validated by `webpsan`; MP4 is stripped of `udta`/`meta`/`uuid`/`XMP_` metadata and validated by `mp4san`. Both run through the raw WASM module in `packages/mediasan-wasm/dist/mediasan.wasm` (vendored MIT crates, `NOTICE` §5).
- PDF documents have Info/XMP fields blanked in place; OOXML/ODF archives replace `docProps/*`, `meta.xml`, `manifest.rdf` with neutral metadata and drop thumbnails. Legacy Office/RTF formats are rejected as `UNSUPPORTED_DOCUMENT`, not uploaded raw. Other file types pass through unchanged.
- Display filenames are sanitized with `sanitizeDisplayFilename`: bidi overrides/isolates, control/zero-width/tag characters, path separators and trailing dots are removed before the sanitized file object is created. The original `File` is never modified.
- A sanitization failure throws `MediaSanitizationError` and fails the upload — it never silently falls back to the original file.

### 19.2c Avatars are encrypted

- User and group avatars use the same file encryption: `uploadEncryptedAvatar` sanitizes, encrypts with `file_encrypt`, and uploads the ciphertext to `avatars/` or `groups/`.
- The file key + MIME type travel inside the **encrypted profile JSON** (`avatarKey`, `avatarType`) or the **encrypted group metadata**, so only contacts/members can read the image. The R2 URL alone is useless.
- UI resolves ciphertext to a `blob:` URL (`useDecryptedAvatar` for groups; `profile` store for users) and falls back to `DefaultAvatar` on failure. Legacy plaintext avatar URLs keep working when no `avatarKey` is present.
- Avatars are still cropped through the canvas cropper before upload; the sanitizer then re-encodes the crop, so EXIF is also stripped there.

## 19.3 Decrypt & render

- On render, `FileAttachment` / `LazyImage` / `VoiceMessagePlayer` check the RAM `blobCache` first, then OPFS, then fetch the R2 blob, decrypt with the file key, and cache the object URL.
- **OPFS** (`opfsStorage.ts`): 500 MB LRU cache of *encrypted* blobs keyed by file key — avoids re-downloading.
- **RAM blob cache** (`blobCache.ts`): decrypted `blob:` URLs for instant re-render.
- **SVG sanitization:** SVGs are run through DOMPurify after decryption before rendering (XSS guard).
- Preview surface: images via `LazyImage`, PDF via `react-pdf` (`FileAttachment`), video/audio via native elements, others as download cards; gallery/lightbox via `Lightbox`/`MediaGallery`.

## 19.4 Stories

- A story is a single encrypted payload (`storyCrypto.ts` → `encryptStoryPayload` with a per-story `storyKey`).
- `POST /api/stories` (TTL 24 h, payload ≤256 KB, quota 20/24 hours) stores only the encrypted payload and optional `mediaObjectKey` (from the `stories` presign, 50 MB cap); there are **no public GET story endpoints**. A client can never enumerate another user's story list or ask for a story by id.
- Delivery is end-to-end encrypted: the author sends a `STORY_KEY` silent message containing the story envelope (`id`, `senderId`, `encryptedPayload`, `createdAt`, `expiresAt`, `allowsReplies`, `shareViewReceipts`) and the per-story key to each selected 1:1 contact and/or group conversation. Recipients store the story and key only after the envelope sender matches `story.senderId` and the payload decrypts. Keys are stored encrypted at rest (`saveStoryKey`/`getStoryKey`) and the first accepted key cannot be replaced.
- Stories, read state, distribution lists and privacy preferences are local (sealed app-storage rows): `stories`, `storyReads`, `storyLists`, `storyPrefs`. `story.ts` hydrates locally, prunes expired stories/keys/read rows, and removes cached `story:<id>` blobs on expiry or `STORY_DELETE`.
- Lifecycle controls are silent E2EE messages: `STORY_DELETE` (author only), `STORY_VIEW` (read receipt, unique per viewer), `STORY_REACTION` (allowed emoji set). Expiry and deletes are applied locally; the server sweeper removes expired rows and R2 media.
- Story replies are E2EE (`story_reply` with `storyId` + `storyAuthorId`). The quote is built only after resolving the story in the local store, verifying the author, expiry, reply permission, and conversation scope; untrusted `storyText`/`hasMedia` fields are ignored. Replies are recorded on the author's own story record.
- Story videos are validated client-side: MP4 container, ≤50 MB, ≤30.999 s (playback capped at 30 s); images use the normal sanitizer path. The viewer supports hold/pause, mute, keyboard arrows/Space/Escape, swipe, hover arrows, caption expansion, reaction row, delete confirmation, and a views/replies/details panel with failed-delivery retry.

## 19.5 Media tools (client)

| Component | Purpose |
|---|---|
| `ImageCropperModal` | avatar/story crop (canvas-based, `canvasUtils`) |
| `ImageEditorModal` | paint/annotate (react-sketch-canvas) |
| `AttachmentCropperModal` | attachment crop before staging |
| `Lightbox` / `MediaGallery` | full-screen viewer / chat media grid |

## 19.6 Files to know

| File | Role |
|---|---|
| `web/src/store/messageInput.ts` | upload orchestration, staging |
| `web/src/lib/mediaUpload.ts` | shared prepare/sanitize path (message/story/burner) |
| `web/src/lib/mediaSanitizer.ts` | MP4/WebP WASM validation, PDF/OOXML/ODF metadata stripping |
| `web/src/lib/imageSanitizer.ts` | canvas re-encode, GIF block stripping, legacy metadata warnings |
| `web/src/lib/encryptedAvatar.ts` | encrypted avatar upload/decrypt cache |
| `web/src/lib/fileUtils.ts` | type checks, display filename sanitization |
| `web/src/lib/r2.ts` | `uploadToR2` |
| `web/src/lib/opfsStorage.ts` | encrypted OPFS cache |
| `web/src/utils/blobCache.ts` | decrypted blob RAM cache |
| `web/src/components/FileAttachment.tsx`, `LazyImage.tsx`, `VoiceMessagePlayer.tsx` | rendering |
| `web/src/lib/storyCrypto.ts` | story encryption |
| `web/src/lib/storyStorage.ts` | sealed local story, read-state, list and preference rows |
| `web/src/lib/storyInbox.ts` | story envelope validation, key integrity, delete/view/reaction controls |
| `web/src/lib/storyReply.ts` | verified story reply quote resolution and author reply recording |
| `web/src/lib/storyMedia.ts` | story video validation and playback duration |
| `web/src/store/story.ts` | local story state, E2EE delivery, retries, expiry cleanup |
| `server/src/routes/uploads.ts` | presigned URLs |
| `server/src/routes/stories.ts` | story create/delete endpoints only |
