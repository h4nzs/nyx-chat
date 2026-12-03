# Pass 18 — Scope

- **Putaran:** 18 (tindak lanjut item terbuka P17).
- **Area:** (a) rotasi refresh token, (b) retensi baris saat hapus R2 gagal, (c) gate baca pesan/percakapan + bootstrap keanggotaan pembuat.
- **Sudut pandang:** penyerang antarpengguna (pemegang UUID), kegagalan parsial/data loss, operasional (crash saat rotasi).
- **Berkas yang dibaca:** `server/src/routes/auth.ts` (rotasi refresh), `server/src/routes/messages.ts`, `server/src/routes/conversations.ts`, `server/src/utils/conversationParticipants.ts`, `server/src/utils/routingIdentity.ts`, `server/src/utils/groupTokens.ts`, `server/src/utils/r2.ts`, `server/src/utils/uploadLimits.ts`, `server/tests/conversationParticipants.test.ts`, `server/tests/refreshReplay.test.ts`, `web/src/store/conversation.ts` (startConversation/createGroup), `web/src/utils/crypto.ts` (initialSession), `docs/03`, `docs/09`, `docs/12`.
- **Tidak dibaca:** sisa `auth.ts`, `web/src/store/message.ts` penuh, E2E specs, sidecar Rust, Go `kt-query`, `marketing/` (dikecualikan).
- **Dijalankan:** `npx tsc --noEmit` server + web; `tsx --test tests/conversationParticipants.test.ts tests/refreshReplay.test.ts`; suite server penuh; oxlint; `node scripts/check-status.mjs`; suite web penuh (dijalankan ulang di latar belakang, hasil di `40-fixes.md`).
- **Belum dibuktikan:** E2E Playwright (butuh Postgres/Redis/server/sidecar); uji HTTP dua tab; crash-injection Postgres pada rotasi; MinIO/R2 untuk jalur hapus lampiran.
