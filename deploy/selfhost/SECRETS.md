# Secret inventory

Never put values in these files or in git. Value source: `server/.env`,
`web/.env`, `~/nyx-selfhost/*/*.env`, `~/nyx-selfhost/kt/v2/etc/*`.

## Must be maintained (cannot be regenerated)

| Name | Location | Consequences if lost/changed |
|---|---|---|
| `NYX_AT_REST_PEPPER` | `server/.env` | DB blind index does not match; old data cannot be read |
| `GROUP_ISSUER_KEY_PKCS8` + version | `server/.env` | Old group can't verify issuer |
| `BACKUP_KEY_SECRET` | `server/.env` | Old R2 backups cannot be decrypted |
| `NYX_OPRF_SEED` | `server/.env` | Invalid old OPRF token |
| `PIR_SIGNING_KEY_FILE` (ML-DSA-65) | file 0600 on server | `keyId` manifest changed; client pinning old key refused (`PIR_DESYNC`/signature failed) |
| `OHTTP_PRIVATE_KEY`, `OHTTP_NEXT_PRIVATE_KEY` | `server/.env` | Old OHTTP token/gateway not compatible |
| `KT v2 log keys` | `kt/v2/etc/config.yaml` | Proof of old KT cannot be verified |
| `KT v2 auditor key` | `kt/v2/etc/auditor.key` | The auditor cannot continue state |
| `JWT_SECRET`, `CHAT_SECRET`, `CSRF_SECRET` | `server/.env` | All sessions/tokens logout |
| `VAPID_PRIVATE_KEY` | `server/.env` | Push dead old subscriptions |
| `R2_*` | `server/.env` | Cannot access old object |
| `CF_TURN_*`, `TURNSTILE_SECRET_KEY` | `server/.env` | TURN/Turnstile berhenti |
| `NOWPAYMENTS_*` | `server/.env` | IPN/pembayaran berhenti |
| `DATABASE_URL`, `DIRECT_URL` | `server/.env` | Can't restore DB |

## Boleh diregenerasi

- Grafana admin password and `secret_key`.
- Token/topic ntfy.
- DSN postgres-exporter.
- WebTransport sidecar certificate (dev client needs new hash).
- `VITE_*` marker (build-time; `web/.env` still needs to be rebuilt).
- Cloudflare tunnel token (create new tunnel; update DNS).

## Rotasi

After migration, short-term credential rotation (Grafana, ntfy, exporter). Don't
rotation of “must maintain” items without special procedures; `NYX_AT_REST_PEPPER` and
KT v2 keys in particular should not be changed.
