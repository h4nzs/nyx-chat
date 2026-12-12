import 'dotenv/config'
import { readFileSync } from 'fs';
import { URL } from 'url';
import { resolveWebAuthnConfig } from './utils/webauthnConfig.js';

// Validate required environment variables
const requiredEnvVars = ['PORT', 'CORS_ORIGIN', 'JWT_SECRET'];
const missingEnvVars = requiredEnvVars.filter(envVar => !process.env[envVar]);
const packageJsonPath = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version: string };

if (missingEnvVars.length > 0) {
  console.warn(`⚠️  Missing required environment variables: ${missingEnvVars.join(', ')}`);
}

// Validate JWT secret in production
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'dev-secret')) {
  throw new Error('JWT_SECRET must be set to a secure value in production environment');
}

// Warn if CSRF_SECRET is not explicitly set (recommended for defense in depth)
const csrfSecretRaw = (process.env.CSRF_SECRET || '').trim();
if (!csrfSecretRaw && process.env.NODE_ENV === 'production') {
  console.warn('⚠️  CSRF_SECRET not set (or empty). Falling back to JWT_SECRET for CSRF protection. For better security isolation, set CSRF_SECRET to an independent random value in your PRODUCTION .env file (the one copied over server/.env on deploy).');
}

// [docs/31 §31.6 phase 3] Secret for deriving backup object keys (HMAC). When
// unset it falls back to JWT_SECRET — but rotating JWT_SECRET then orphans old
// cloud backups, so production should set an independent, stable value.
const backupKeySecretRaw = (process.env.BACKUP_KEY_SECRET || '').trim();
if (!backupKeySecretRaw && process.env.NODE_ENV === 'production') {
  console.warn('⚠️  BACKUP_KEY_SECRET not set. Falling back to JWT_SECRET for backup object keys; rotating JWT_SECRET will orphan existing cloud backups. Set BACKUP_KEY_SECRET to an independent stable random value in your PRODUCTION .env file.');
}

/**
 * [OPS 2026-10-25] Domain for the session cookies (`at`/`rt`) and the CSRF cookie.
 *
 * The official deployment splits origins: REST is served on `app.nyx-app.my.id`
 * (relative `/api`), while the realtime relay is served on `api.nyx-app.my.id`.
 * A cookie without `Domain` is **host-only**: the browser sends it back only to
 * the host that issued it. The socket.io handshake to `api.nyx-app.my.id` then
 * carries no `at`, the gateway refuses (`unauthorized`), and the client sits at
 * `ESTABLISHING_UPLINK` forever — the 2026-10-25 incident.
 *
 * Empty = the old behaviour (host-only). A single-domain deployment (self-host)
 * genuinely does not need to set this.
 */
function normalizeCookieDomain(raw: string | undefined): string | undefined {
  const value = (raw || '').trim();
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value) || value.includes('/')) {
    console.warn('⚠️  COOKIE_DOMAIN must be a domain (e.g. `.nyx-app.my.id`), not a URL — ignored.');
    return undefined;
  }
  // `Domain=.localhost` is rejected by browsers; the dot is only added to a
  // dotted name (subdomain) so the canonical `.example.tld` form is kept.
  if (value.includes('.') && !value.startsWith('.')) return `.${value}`;
  return value;
}

const webauthn = resolveWebAuthnConfig(process.env);

export const env = {
  port: parseInt(process.env.PORT || '4000', 10),
  corsOrigin: (process.env.CORS_ORIGIN || 'https://app.nyx-app.my.id')
  .split(',')
  .map(url => url.trim()),
  // [AUDIT self-host passkeys] Jangan hardcode domain resmi di route WebAuthn.
  webauthnRpID: webauthn.rpID,
  webauthnOrigins: webauthn.origins,

  // --- DITAMBAHKAN AGAR BUILD BERHASIL ---
  appUrl: process.env.APP_URL || 'https://api.nyx-app.my.id',
  // ---------------------------------------

  jwtSecret: process.env.JWT_SECRET || (() => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET is required in production environment')
    }
    return 'dev-secret'
  })(),
  csrfSecret: csrfSecretRaw || process.env.JWT_SECRET || (() => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CSRF_SECRET is required in production environment')
    }
    return 'dev-csrf-secret'
  })(),
  nodeEnv: process.env.NODE_ENV || 'development',
  cookieDomain: normalizeCookieDomain(process.env.COOKIE_DOMAIN),
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
  chatSecret: process.env.CHAT_SECRET || '',
  backupKeySecret: backupKeySecretRaw || process.env.JWT_SECRET || 'dev-backup-secret',
  // [docs/40] Arsip riwayat untuk perangkat hasil link. Kill switch operator:
  // `off`/`0`/`false` → the router is not mounted at all (404), so the client
  // shows no "include history" option and no new R2 path exists.
  linkHistoryEnabled: !['off', '0', 'false'].includes(
    (process.env.LINK_HISTORY_ENABLED || 'on').trim().toLowerCase()
  ),
  // [docs/41 §6.6] Endpoint S3 eksplisit untuk uji jalur sukses object storage
  // (MinIO di CI). Kosong = perilaku produksi: Cloudflare R2 dari account id.
  r2Endpoint: process.env.R2_ENDPOINT || "",
  r2AccountId: process.env.R2_ACCOUNT_ID || "",
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID || "",
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY || "",
  r2BucketName: process.env.R2_BUCKET_NAME || "",
  r2PublicDomain: process.env.R2_PUBLIC_DOMAIN || "",
  discordReportWebhookUrl: process.env.DISCORD_REPORT_WEBHOOK_URL,
  // [docs/44 D] Retensi laporan abuse/bug. 90 hari default; operator dapat
  // lengthen or shorten it without a code change. Invalid value = the default.
  reportRetentionDays: (() => {
    const parsed = Number(process.env.REPORT_RETENTION_DAYS ?? 90)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 90
  })(),
  // [docs/44 E] Username reservation after account deletion (Signal uses 30d).
  deletedAccountRetentionDays: (() => {
    const parsed = Number(process.env.DELETED_ACCOUNT_RETENTION_DAYS ?? 30)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 30
  })(),
  appVersion: pkg.version,

  cfAccountId: process.env.CF_ACCOUNT_ID || '',
  cfTurnKeyId: process.env.CF_TURN_KEY_ID || '',
  cfTurnApiToken: process.env.CF_TURN_API_TOKEN || '',
}
