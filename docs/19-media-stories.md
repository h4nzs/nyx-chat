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
2. Endpoints: `POST /api/uploads/presigned` (authed, folder `avatars`/`attachments`/`groups`, size caps 5 MB avatar / 100 MB FREE / 500 MB SUBSCRIBER) or `POST /api/uploads/burner-presigned` (anonymous, `burner/`, 50 MB). The client sends only `fileType`, `folder`, `fileSize` and retention — **no `fileName`**.
3. R2 object key: `{folder}/{uuid}` (burner: `burner/{uuid}`) — no user id, no extension. Ephemeral files get a `delete-at` metadata timestamp.

### 19.2b Metadata sanitization

- `web/src/lib/imageSanitizer.ts` is the single pre-encryption gate. Every raster image is **redrawn on canvas** (EXIF orientation applied to pixels) and re-encoded, including files < 1 MB and HD mode. EXIF/XMP/IPTC never reach the ciphertext.
- GIFs keep their frames/animation; comment, plain-text, XMP and ICC extension blocks are removed at container level (`stripGifMetadata`).
- A sanitization failure throws `MediaSanitizationError` and fails the upload — it never silently falls back to the original file.
- Videos and PDF/Office documents are **not** transcoded client-side; both upload paths show an explicit warning that container metadata is not removed (`chat:metadata_notice.*`).
- `prepareMediaForUpload` is shared by message attachments, stories, and burner uploads, so all three paths apply the same policy.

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
- `POST /api/stories` (TTL 24 h, payload ≤256 KB, kuota 20/24 jam) → `story.ts` store (`fetchActiveStories`, `postStory`) → `StoryTray` + `StoryViewer`. Media story mengirim `mediaObjectKey` dari presign; server menyimpannya sehingga hapus manual dan expiry menghapus blob R2, bukan hanya baris DB.
- Story keys are stored encrypted at rest (`saveStoryKey`/`getStoryKey`), like other keychain state.
- Story replies are E2EE (`isStoryReplyPayload`).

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
| `web/src/lib/imageSanitizer.ts` | canvas re-encode, GIF block stripping, video/document warnings |
| `web/src/lib/encryptedAvatar.ts` | encrypted avatar upload/decrypt cache |
| `web/src/lib/fileUtils.ts` | type checks |
| `web/src/lib/r2.ts` | `uploadToR2` |
| `web/src/lib/opfsStorage.ts` | encrypted OPFS cache |
| `web/src/utils/blobCache.ts` | decrypted blob RAM cache |
| `web/src/components/FileAttachment.tsx`, `LazyImage.tsx`, `VoiceMessagePlayer.tsx` | rendering |
| `web/src/lib/storyCrypto.ts` | story encryption |
| `web/src/store/story.ts` | story state |
| `server/src/routes/uploads.ts` | presigned URLs |
| `server/src/routes/stories.ts` | story endpoints |
