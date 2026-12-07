# 05 — UI/UX, i18n, Aksesibilitas

**Limited coverage.** I don't run the app in the browser (need Postgres + Redis + two dev servers; E2E is not running). The findings here come from reading the code and from the automated checks that can be run.

## 5.1 Which is checked automatically

- **i18n key parity:** running on `web/public/locales/{en,es,id,pt-BR}` — **1091 keys, complete in all four languages, 0 keys missing**. The CONTRIBUTING claim ("each key must exist in 4 locales") is fulfilled now.
- **XSS sink:** no `dangerouslySetInnerHTML`, `innerHTML =`, `insertAdjacentHTML`, or `document.write` in `web/src` (grep full, 0 results).
- **Lint:** 0 errors; 190 warning (`no-unused-vars`) — does not affect the UI directly.

## 5.2 UX findings from code

### U-01 — Mutation without CSRF failed with non-actionable message — **Low**
`api.ts:190-215`: if `GET /api/csrf-token` fails (momentary offline, 5xx), `getCsrfToken()` swallows the error and returns `""`; Mutation requests are still sent without headers → `403 Invalid CSRF token`. The message doesn't tell the user that the problem is temporary and can be tried again, and the token cache isn't invalidated unless the error text contains "csrf" (which it does, so the next retry is successful — but the user sees one random failure first). Consider rejecting early with a "network problem, try again" message.

### U-02 — Destructive action: delete device/account and log out
According to the code, `nukeProtocol.executeLocalWipe` calls `/api/auth/logout-all` first (correct, because the HttpOnly cookie cannot be deleted by the client). No findings. **Need to test manually:** confirm backup before wipe (whether UI forces user to save `.nyxbak` first).

### U-03 — Status "waiting for key"
Messages that cannot be decrypted are marked `waiting_for_key` and are **not** error bubbles (by design). UX risk: if the group key never comes, the user sees a placeholder with no action. Client has `reDecryptPendingMessages` + KT banner; there is no "request rekey" button visible on `messagePipeline`. **Needs manual testing** (not a definitive finding).

### U-04 — Full screen for too old client
`pages/ClientVersionRequiredPage.tsx` renders at 426 with build & minimum version; can only reload. This is the correct pattern for permanent failure.

## 5.3 Accessibility (not runtime tested)

Not executed: keyboard navigation, focus trap on modal (`RecoveryModal`, `SecurePhraseModal`), ARIA live region for incoming messages, contrast, touch target, `prefers-reduced-motion`, and RTL layout.

**What can be said from the code:** global modal in `App.tsx` in-`React.lazy` and render-on-demand — this limits costs, but does not guarantee focus traps. There is no automatic proof that Escape closes the modal or that focus returns to the trigger. **Recommendation:** one Playwright spec a11y (ax) for Login, Register, and Chat, plus a manual focus trap check — listed as a manual test, not a finding.

## 5.4 State that humans need to see

Loading / empty / error / offline / permission-denied / session-expired on: chat list, user search, modal attachment, story viewer, call overlay, and settings. I can only confirm the existence of the component, not the quality of its state.

## 5.5 Conclusion of this layer

There are no high-level UX findings that can be proven from the code. One Low finding (U-01) and two areas that must be manually tested (U-02, U-03) plus accessibility.
