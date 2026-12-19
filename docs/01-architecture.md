# 01 — Architecture

## 1.1 Repository layout

```
nyx-chat/
├── web/                      # React 19 + Vite 8 PWA (the messenger client)
│   ├── src/
│   │   ├── components/       # UI components (69 files)
│   │   ├── pages/            # Lazy-loaded route pages (Login, Register, Chat, Settings…)
│   │   ├── store/            # 22 Zustand stores
│   │   ├── hooks/            # Reusable React hooks
│   │   ├── lib/              # Infrastructure: api, transport, storage, crypto proxies
│   │   ├── utils/            # Pure helpers (crypto.ts is the biggest; kept monolithic by design)
│   │   ├── workers/          # crypto.worker.ts (E2EE), transport.worker.ts (WebTransport), ohttp.worker.ts (OHTTP)
│   │   ├── main.tsx          # Entry — imports zodSetup FIRST, then boots i18n before render
│   │   ├── App.tsx           # Routing + global modals (lazy, render-on-demand)
│   │   └── sw.ts             # Service worker (precache + app-shell fallback + push; no /api caching)
│   ├── public/locales/       # i18n: en, es, id, pt-BR × 7 runtime namespaces
│   └── e2e/                  # Playwright specs
├── server/                   # Express 5 API (ESM TS, run via tsx)
│   ├── src/
│   │   ├── routes/           # 25 mounted route modules
│   │   ├── middleware/       # requireAuth, rateLimiter, clientVersion
│   │   ├── network/          # redisBridge.ts — Redis pub/sub ↔ Rust sidecar
│   │   ├── jobs/             # messageSweeper, systemSweeper, cleanup, ktSnapshot, pirSnapshot (node-cron)
│   │   ├── lib/              # prisma.ts, redis.ts, sodium.ts
│   │   └── utils/            # sessionUtils, validate (safeEqualStrings), mappers, jwt…
│   ├── prisma/               # schema.prisma, seed, migrations (baseline 0_init)
│   ├── scripts/              # reset-test-env.ts (E2E DB wipe) + drill, snapshot and load scripts
│   └── transport-sidecar/    # Rust WebTransport server (wtransport crate)
├── packages/
│   ├── shared/               # @nyx/shared — types, zod schemas, opcodes, constants (consumed from dist/)
│   ├── keytrans-v2/          # Modified fork of Signal libsignal-keytrans (verifier)
│   ├── keytrans-wasm-v2/     # WASM build of the KT v2 verifier
│   └── spqr-wasm/            # WASM build of the SPQR ratchet
├── marketing/                # Astro static site (independent; no imports from web/)
├── docs/                     # This documentation
└── .github/workflows/        # ci.yml, deploy.yml, codeql.yml, nightly.yml, drills.yml, dependabot-lockfile.yml
```

## 1.2 Runtime architecture

Production topology is **tier 5-host** (`docs/10` §10.1, `docs/43` §43.6.4). A single VPS is the tier 4 equivalent with the compromises written in `docs/43` §43.6.3. `core-b` adds a second API/relay and a PostgreSQL standby (`ops/ha`).

```mermaid
flowchart TB
    subgraph Browser["Browser (PWA)"]
        UI[React UI]
        ZS[Zustand stores]
        CW[crypto.worker<br/>E2EE: PQX3DH, ratchets]
        TW[transport.worker<br/>WebTransport client]
        OW[ohttp.worker<br/>OHTTP encapsulation]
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
        ZS --> OW
        TW <-->|QUIC / WebTransport| WT
    end

    subgraph CORE["core host (10.44.0.1)"]
        NG[Nginx + Cloudflare Tunnel]
        subgraph PM2["PM2"]
            API2[nyx-api<br/>Express cluster]
            WSS[nyx-relay<br/>socket.io :4001]
        end
        RD[(Redis)]
        PG[(PostgreSQL 18<br/>local)]
        NG --> API2
        NG --> WSS
        API2 <-->|pg / Prisma 7 adapter| PG
        WSS <-->|pg / Prisma 7 adapter| PG
        API2 <-->|pub/sub + cache| RD
        WSS <-->|pub/sub + cache| RD
    end

    subgraph EDGE["edge host (10.44.0.2)"]
        WT[WebTransport server :33333] --> SC[nyx-sidecar<br/>Rust WebTransport]
        OHTTP[nyx-ohttp-relay<br/>:4100]
        TURN[coturn<br/>TURN/STUN]
    end

    subgraph KTHOST["kt host (10.44.0.3)"]
        KTQ[nyx-kt-query-v2<br/>KT log: LevelDB]
    end

    subgraph PIRA["pir-a host (10.44.0.4)"]
        PIRA_S[PIR A sidecar :9470]
    end

    subgraph PIRB["pir-b-ops host (10.44.0.5)"]
        PIRB_S[PIR B sidecar :9471]
        KTA[nyx-kt-auditor-v2]
        OPS[Prometheus + Alertmanager + Grafana]
    end

    SC <-->|nyx:upstream / nyx:downstream| RD
    OHTTP -->|gateway| API2
    API2 <-->|KT write :8088 · read :8089| KTQ
    KTA -->|audit :8087 / read :8089| KTQ
    API2 <-->|PIR query| PIRA_S
    API2 <-->|PIR query| PIRB_S
    CF[Cloudflare<br/>CDN / Turnstile / R2] --- NG
    R2[(Cloudflare R2<br/>encrypted blobs + KT snapshot archive)] <--> API2
```

- **API is a blind relay.** All message content, profiles, and keys are encrypted client-side. The server never holds plaintext.
- **Realtime path:** browser → QUIC → Rust sidecar → Redis pub/sub → Node (`redisBridge`) → Prisma → Redis → sidecar → recipient. When WebTransport is unavailable, the client falls back to socket.io through whichever process serves the gateway: `nyx-relay` in the target split topology, or the API while `WSS_GATEWAY=api` (current default).
- **WSS fallback placement:** `nyx-relay` is a **separate pm2 process on `core`** (`127.0.0.1:4001`), not on `edge`. It reuses the same gateway, sees session identity, and needs Redis/Postgres, so it belongs with the API trust boundary. nginx/cloudflared routes `/socket.io` to it when `WSS_GATEWAY=relay`.
- **REST path:** browser → Cloudflare → nginx → Express → Prisma/Redis (auth, keys, uploads, sync, admin).
- **Key Transparency:** `nyx-kt-query-v2` (Go, ML-DSA-65 log) is the single owner of the KT log (LevelDB + verified daily snapshots) since the v1 path was retired (`docs/38`); `nyx-api` writes entries over gRPC (`:8088`), proxies proof reads for `/api/keys/kt/*` (`:8089`), and uploads the newest snapshot to R2 — see `docs/10` §10.13/§10.15. The independent auditor `nyx-kt-auditor-v2` runs on `pir-b-ops` and reads the log over `:8087`/`:8089`.
- **OHTTP and PIR:** `nyx-ohttp-relay` is a separate process on `edge` (`:4100`); the API stops serving `/api/ohttp/relay` when `OHTTP_RELAY_EXTERNAL=1`. Two PIR sidecars (`:9470` on `pir-a`, `:9471` on `pir-b-ops`) answer XOR-PIR queries; the API only forwards them (`docs/42`).
- **Observability:** Prometheus agents on each host remote-write to the central Prometheus on `pir-b-ops`; all exporters are loopback-only (`docs/10` §10.12).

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

- **Web:** `web/src/main.tsx` → `App.tsx` → routes; store wiring in `web/src/lib/socketListeners.ts` (`initSocketListeners()` is called once at module scope in `App.tsx`).
- **Server:** `server/src/index.ts` → connects Redis first, then loads `app.ts` and `redisBridge.ts`; HTTP server on `:4000`. The WSS fallback lives in `server/src/realtime/relay.ts` (separate process, `:4001`) and is attached to the API only when `WSS_GATEWAY=api`.
- **Sidecar:** `server/transport-sidecar/src/main.rs` — binds UDP `:33333`, accepts WebTransport sessions, publishes to `nyx:upstream:<op>`.
