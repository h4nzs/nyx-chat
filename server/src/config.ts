// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import 'dotenv/config'
import { readFileSync } from 'fs'
import { URL } from 'url'
import { resolveWebAuthnConfig } from './utils/webauthnConfig.js'

const requiredEnvVars = ['PORT', 'CORS_ORIGIN', 'JWT_SECRET']
const missingEnvVars = requiredEnvVars.filter((envVar) => !process.env[envVar])
const packageJsonPath = new URL('../package.json', import.meta.url)
const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version: string }

if (missingEnvVars.length > 0) {
  console.warn(`⚠️  Missing required environment variables: ${missingEnvVars.join(', ')}`)
}

if (
  process.env.NODE_ENV === 'production' &&
  (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'dev-secret')
) {
  throw new Error('JWT_SECRET must be set to a secure value in production environment')
}

const csrfSecretRaw = (process.env.CSRF_SECRET || '').trim()
if (!csrfSecretRaw && process.env.NODE_ENV === 'production') {
  console.warn(
    '⚠️  CSRF_SECRET not set (or empty). Falling back to JWT_SECRET for CSRF protection. For better security isolation, set CSRF_SECRET to an independent random value in your PRODUCTION .env file (the one copied over server/.env on deploy).'
  )
}

// An independent stable value matters: rotating JWT_SECRET orphans old backups.
const backupKeySecretRaw = (process.env.BACKUP_KEY_SECRET || '').trim()
if (!backupKeySecretRaw && process.env.NODE_ENV === 'production') {
  console.warn(
    '⚠️  BACKUP_KEY_SECRET not set. Falling back to JWT_SECRET for backup object keys; rotating JWT_SECRET will orphan existing cloud backups. Set BACKUP_KEY_SECRET to an independent stable random value in your PRODUCTION .env file.'
  )
}

// A host-only cookie is not sent to the relay host, so the socket.io handshake
// fails with `unauthorized` on a split-origin deployment.
function normalizeCookieDomain(raw: string | undefined): string | undefined {
  const value = (raw || '').trim()
  if (!value) return undefined
  if (/^https?:\/\//i.test(value) || value.includes('/')) {
    console.warn('⚠️  COOKIE_DOMAIN must be a domain (e.g. `.nyx.example`), not a URL — ignored.')
    return undefined
  }
  // Browsers reject `Domain=.localhost`, so the dot is only added to a dotted name.
  if (value.includes('.') && !value.startsWith('.')) return `.${value}`
  return value
}

const webauthn = resolveWebAuthnConfig(process.env)

export const env = {
  port: parseInt(process.env.PORT || '4000', 10),
  corsOrigin: (process.env.CORS_ORIGIN || 'https://app.nyx.example')
    .split(',')
    .map((url) => url.trim()),
  // Comes from config: the official domain is not hardcoded.
  webauthnRpID: webauthn.rpID,
  webauthnOrigins: webauthn.origins,

  appUrl: process.env.APP_URL || 'https://api.nyx.example',

  jwtSecret:
    process.env.JWT_SECRET ||
    (() => {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('JWT_SECRET is required in production environment')
      }
      return 'dev-secret'
    })(),
  csrfSecret:
    csrfSecretRaw ||
    process.env.JWT_SECRET ||
    (() => {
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
  // Kill switch: off/0/false unmounts the router (404).
  linkHistoryEnabled: !['off', '0', 'false'].includes(
    (process.env.LINK_HISTORY_ENABLED || 'on').trim().toLowerCase()
  ),
  // Content-free mailbox wake-up. Strict mode disables it entirely.
  mailboxPushWakeupEnabled:
    (process.env.PRIVACY_STRICT_MODE || '').trim() !== '1' &&
    !['off', '0', 'false'].includes((process.env.MAILBOX_PUSH_WAKEUP || 'on').trim().toLowerCase()),
  // Explicit S3 endpoint for MinIO in CI; empty means Cloudflare R2.
  r2Endpoint: process.env.R2_ENDPOINT || '',
  r2AccountId: process.env.R2_ACCOUNT_ID || '',
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID || '',
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  r2BucketName: process.env.R2_BUCKET_NAME || '',
  r2PublicDomain: process.env.R2_PUBLIC_DOMAIN || '',
  discordReportWebhookUrl: process.env.DISCORD_REPORT_WEBHOOK_URL,
  reportRetentionDays: (() => {
    const parsed = Number(process.env.REPORT_RETENTION_DAYS ?? 90)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 90
  })(),
  deletedAccountRetentionDays: (() => {
    const parsed = Number(process.env.DELETED_ACCOUNT_RETENTION_DAYS ?? 30)
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 30
  })(),
  appVersion: pkg.version,

  cfAccountId: process.env.CF_ACCOUNT_ID || '',
  cfTurnKeyId: process.env.CF_TURN_KEY_ID || '',
  cfTurnApiToken: process.env.CF_TURN_API_TOKEN || ''
}
