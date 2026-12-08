# 01 — Architecture

## 1.1 Repository layout

```
nyx-chat/
├── web/                      # React 19 + Vite 8 PWA (the messenger client)
│   ├── src/
│   │   ├── components/       # UI components (77 files)
│   │   ├── pages/            # Lazy-loaded route pages (Login, Register, Chat, Settings…)
│   │   ├── store/            # 22 Zustand stores
│   │   ├── hooks/            # Reusable React hooks
│   │   ├── lib/              # Infrastructure: api, transport, storage, crypto proxies
│   │   ├── utils/            # Pure helpers (crypto.ts is the biggest; kept monolithic by design)
│   │   ├── workers/          # crypto.worker.ts (E2EE) + transport.worker.ts (WebTransport)
│   │   ├── main.tsx          # Entry — imports zodSetup FIRST, then boots i18n before render
│   │   ├── App.tsx           # Routing + global modals (lazy, render-on-demand)
│   │   └── sw.ts             # Service worker (precache only, no /api caching)
│   ├── public/locales/       # i18n: en, es, id, pt-BR × 7 runtime namespaces
│   └── e2e/                  # Playwright specs
├── server/                   # Express 5 API (ESM TS, run via tsx)
│   ├── src/
│   │   ├── routes/           # 23 mounted route modules
│   │   ├── middleware/       # requireAuth, rateLimiter, clientVersion
│   │   ├── network/          # redisBridge.ts — Redis pub/sub ↔ Rust sidecar
│   │   ├── jobs/             # messageSweeper, systemSweeper, cleanup, ktSnapshot, pirSnapshot (node-cron)
│   │   ├── lib/              # prisma.ts, redis.ts, sodium.ts
│   │   └── utils/            # sessionUtils, validate (safeEqualStrings), mappers, jwt…
│   ├── prisma/               # schema.prisma, seed, migrations (baseline 0_init)
│   ├── scripts/              # reset-test-env.ts (E2E DB wipe)
│   └── transport-sidecar/    # Rust WebTransport server (wtransport crate)
├── packages/
│   ├── shared/               # @nyx/shared — types, zod schemas, opcodes, constants (consumed from dist/)
│   └── (nyx-sdk removed — do not recreate)
├── marketing/                # Astro static site (independent; no imports from web/)
├── docs/                     # This documentation
└── .github/workflows/        # ci.yml, deploy.yml, codeql, gemini-* agent workflows
```

## 1.2 Runtime architecture

```mermaid
flowchart TB
    subgraph Browser["Browser (PWA)"]
        UI[React UI]
        ZS[Zustand stores]
        CW[crypto.worker<br/>E2EE: PQX3DH, ratchets]
        TW[transport.worker<br/>WebTransport client]
        API[api.ts REST client]
        DB[(SQLite OPFS<br/>Shadow Vault + Keychain)]
        IDB[(IndexedDB<br/>bootstrap key vault)]
        OPFS[(OPFS<br/>encrypted attachments)]
        UI --> ZS
        ZS --> CW
        ZS --> API
        ZS --> DB
        ZS --> IDB
        ZS --> OPFS
        ZS --> TW
        TW <-->|QUIC / WebTransport| WT
    end

    subgraph VPS["VPS (Debian, 4 core / 8GB RAM / 4GB swap)"]
        NG[Nginx + Cloudflare Tunnel]
        subgraph PM2["PM2"]
            API2[nyx-api<br/>Express cluster]
            WSS[nyx-relay<br/>socket.io :4001]
            SC[nyx-sidecar<br/>Rust WebTransport]
        end
        RD[(Redis)]
        PG[(PostgreSQL 18<br/>local)]
        KT[nyx-kt-query-v2<br/>KT log: LevelDB]
        NG --> API2
        NG --> WSS
        WT[WebTransport server :33333] --> SC
        API2 <-->|pg / Prisma 7 adapter| PG
        WSS <-->|pg / Prisma 7 adapter| PG
        API2 <-->|pub/sub + cache| RD
        WSS <-->|pub/sub + cache| RD
        SC <-->|nyx:upstream / nyx:downstream| RD
        API2 <-->|KT write :8088 · read :8089| KT
    end

    CF[Cloudflare<br/>CDN / Turnstile / R2] --- NG
    R2[(Cloudflare R2<br/>encrypted blobs + arsip snapshot KT)] <--> API2
```

- **API is a blind relay.** All message content, profiles, and keys are encrypted client-side. The server never holds plaintext.
- **Realtime path:** browser → QUIC → Rust sidecar → Redis pub/sub → Node (`redisBridge`) → Prisma → Redis → sidecar → recipient. When WebTransport is unavailable, the client falls back to socket.io through whichever process serves the gateway: `nyx-relay` in the target split topology, or the API while `WSS_GATEWAY=api` (current default).
- **WSS fallback placement:** `nyx-relay` is a **separate pm2 process on `core`** (`127.0.0.1:4001`), not on `edge`. It reuses the same gateway, sees session identity, and needs Redis/Postgres, so it belongs with the API trust boundary. nginx/cloudflared routes `/socket.io` to it when `WSS_GATEWAY=relay`.
- **REST path:** browser → Cloudflare → nginx → Express → Prisma/Redis (auth, keys, uploads, sync, admin).
- **Key Transparency:** `nyx-kt-query-v2` (Go, ML-DSA-65 log) is the single owner of the KT log (LevelDB + verified daily snapshots) since the v1 path was retired (`docs/38`); `nyx-api` writes entries over loopback gRPC (`:8088`), proxies proof reads for `/api/keys/kt/*` (`:8089`), and uploads the newest snapshot to R2 — see `docs/10` §10.13/§10.15.

## 1.3 Dependency boundaries (verified)

- `@nyx/shared` is imported by web and server **from `dist/`** (`main: dist/index.js`). Always rebuild it before typechecking consumers.
- Web and server share no runtime code besides `@nyx/shared`.
- `marketing/` is fully independent (no imports from `web/src`).
- `server/transport-sidecar` communicates with Node **only** through Redis pub/sub — no HTTP between them.
- The crypto worker is reached exclusively through `crypto-worker-proxy.ts` (typed request/response protocol with request IDs).

## 1.4 Data ownership

| Data | Location | Plaintext ever? |
|---|---|---|
| Messages | Sender device SQLite/OPFS (Shadow Vault) + server DB (ciphertext, ≤14 days) | Only on end devices |
| Keys (ratchet/session/chain) | Device SQLite/OPFS `KeyStore` (values sealed with `ENC1:`) | In memory during use |
| Profiles | Server DB (encrypted blob) + device SQLite `profileCache` | During UI render |
| Attachments | Cloudflare R2 (encrypted blobs) + OPFS cache (encrypted) | During render |
| Stories | Server DB (encrypted) + local story keys | During render |

## 1.5 Key entry points

- **Web:** `web/src/main.tsx` → `App.tsx` → routes; store wiring in `web/src/lib/socketListeners.ts` (`initSocketListeners` runs once at import).
- **Server:** `server/src/index.ts` → connects Redis first, then loads `app.ts` and `redisBridge.ts`; HTTP server on `:4000`. The WSS fallback lives in `server/src/realtime/relay.ts` (separate process, `:4001`) and is attached to the API only when `WSS_GATEWAY=api`.
- **Sidecar:** `server/transport-sidecar/src/main.rs` — binds UDP `:33333`, accepts WebTransport sessions, publishes to `nyx:upstream:<op>`.
