#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Alertmanager -> ntfy bridge. Alertmanager has no native ntfy receiver, only a
 * generic `webhook_configs`, and its JSON payload is not a message ntfy can show,
 * so this process translates it. A community binary would add a supply chain for
 * about 100 lines of logic.
 *
 * Rules kept here: loopback only, because the relay exposes alert content to an
 * outer channel; one alert per line, capped, because Alertmanager already groups;
 * failure answers 502 so Alertmanager retries instead of losing the alert; and the
 * topic and token never reach the log.
 *
 * Env: NTFY_URL (default https://ntfy.sh), NTFY_TOPIC (required), NTFY_TOKEN,
 * LISTEN_ADDR (default 127.0.0.1:9095), NTFY_ICON. Use port 9095, not 9094:
 * Alertmanager uses 9094 for HA gossip and fails to start otherwise.
 * Self-test: `node ops/alertmanager/ntfy-relay.mjs --self-test`.
 */

import http from 'node:http'
import process from 'node:process'

/** Body limit; a real Alertmanager payload is a few KB. */
const MAX_BODY_BYTES = 1024 * 1024
/** ntfy rejects messages over 4096 bytes; keep room for title and tags. */
const MAX_MESSAGE_CHARS = 3500
/** Alerts written in full per notification; the rest become a count. */
const MAX_ALERTS_PER_MESSAGE = 5
/** Publish timeout; Alertmanager owns the retry. */
const PUBLISH_TIMEOUT_MS = 10_000

/**
 * ntfy priority (1..5) from the Alertmanager `severity` label. `resolved` always
 * drops a level: good news must not flash like an alarm, but it must still show,
 * or people stop trusting the resolved notice.
 */
export function priorityFor(alert) {
  const firing = alert?.status === 'firing'
  const severity = alert?.labels?.severity ?? ''
  if (!firing) return 2
  if (severity === 'critical') return 5
  if (severity === 'high') return 4
  return 3
}

/** ntfy tags (emoji shortcodes in the app) from status and severity. */
export function tagsFor(alerts) {
  if (alerts.some((alert) => alert.status === 'firing' && alert.labels?.severity === 'critical')) {
    return ['rotating_light']
  }
  if (alerts.some((alert) => alert.status === 'firing')) return ['warning']
  return ['white_check_mark']
}

function truncate(text, limit = MAX_MESSAGE_CHARS) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… (truncated: Alertmanager message is longer than ${limit} characters)`
}

/** One alert as name, severity, summary and a label digest. */
function formatAlert(alert) {
  const name = alert?.labels?.alertname ?? 'Alert'
  const severity = alert?.labels?.severity ?? 'unknown'
  const summary = alert?.annotations?.summary ?? '(no summary)'
  // NYX labels are enums only (guard, job, mountpoint); metrics never carry an
  // identity label.
  const extra = Object.entries(alert?.labels ?? {})
    .filter(([key]) => !['alertname', 'severity'].includes(key))
    .map(([key, value]) => `${key}=${value}`)
    .join(' ')
  return [
    `${alert?.status === 'firing' ? 'FIRING' : 'RESOLVED'}  ${name} (${severity})`,
    summary,
    extra ? `  ${extra}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Alertmanager v4 payload -> {title, message, priority, tags}. Pure and
 * deterministic, so `--self-test` needs no network.
 */
export function buildNotification(payload) {
  const alerts = Array.isArray(payload?.alerts) ? payload.alerts : []
  const firing = alerts.filter((alert) => alert?.status === 'firing')
  const resolved = alerts.length - firing.length
  const names = [...new Set(alerts.map((alert) => alert?.labels?.alertname ?? 'Alert'))]

  const head = `${firing.length} firing${resolved > 0 ? ` · ${resolved} resolved` : ''}`
  const title = `${head}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''}`

  const shown = alerts.slice(0, MAX_ALERTS_PER_MESSAGE)
  const rest = alerts.length - shown.length
  const message = truncate(
    [
      ...shown.map(formatAlert),
      rest > 0 ? `… and ${rest} more alerts (see the Prometheus UI /alerts)` : ''
    ]
      .filter(Boolean)
      .join('\n\n')
  )

  return {
    title: truncate(title, 200),
    message,
    priority: Math.max(...alerts.map(priorityFor), 2),
    tags: tagsFor(alerts)
  }
}

/** Loopback hosts only (127.0.0.0/8, ::1, localhost), as for exporters. */
export function isLoopbackHost(host) {
  if (host === 'localhost' || host === '::1') return true
  return /^127(\.\d{1,3}){3}$/.test(host)
}

function parseListenAddr(raw) {
  const match = /^(.+):(\d+)$/.exec(raw ?? '')
  if (!match) throw new Error(`invalid LISTEN_ADDR: ${raw}`)
  const host = match[1]
  if (!isLoopbackHost(host)) {
    throw new Error(
      `LISTEN_ADDR must be loopback (127.0.0.1/::1), not ${host} — this relay sends alert content outside`
    )
  }
  return { host, port: Number(match[2]) }
}

export function createPublish({ url, topic, token, icon, log }) {
  const endpoint = `${url.replace(/\/+$/, '')}/`
  return async (notification) => {
    const body = {
      topic,
      title: notification.title,
      message: notification.message,
      priority: notification.priority,
      tags: notification.tags
    }
    if (icon) body.icon = icon
    const headers = { 'content-type': 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS)
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      log(`ntfy rejected (HTTP ${response.status}): ${detail.slice(0, 300)}`)
      throw new Error(`ntfy HTTP ${response.status}`)
    }
    log(`sent: "${notification.title}" (priority ${notification.priority})`)
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

export function createServer({ publish, log }) {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/healthz') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { 'content-type': 'text/plain' }).end('use POST\n')
      return
    }
    try {
      const raw = await readBody(request)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        response.writeHead(400, { 'content-type': 'text/plain' }).end('payload is not JSON\n')
        return
      }
      await publish(buildNotification(payload))
      response.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
    } catch (error) {
      // 502 makes Alertmanager retry; 413 and 400 are caller errors.
      const status = error?.statusCode ?? 502
      log(`failed to forward alert: ${error instanceof Error ? error.message : String(error)}`)
      response.writeHead(status, { 'content-type': 'text/plain' }).end('failed\n')
    }
  })
}

/** Sample payload for `--self-test` (Alertmanager v4 shape, trimmed). */
const SELF_TEST_PAYLOAD = {
  version: '4',
  status: 'firing',
  alerts: [
    {
      status: 'firing',
      labels: { alertname: 'NyxKtAuditorDown', severity: 'critical', job: 'nyx-kt-auditor' },
      annotations: { summary: 'KT log auditor cannot be scraped (process dead?)' }
    },
    {
      status: 'resolved',
      labels: { alertname: 'NyxKtSnapshotNotUploaded', severity: 'high', job: 'nyx-api' },
      annotations: { summary: 'KT log snapshot archive in R2 is not newer than 36 hours' }
    }
  ]
}

function runSelfTest() {
  const failures = []
  const check = (label, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      failures.push(`${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
    }
  }

  const notification = buildNotification(SELF_TEST_PAYLOAD)
  check(
    'title states the firing/resolved counts',
    notification.title.startsWith('1 firing · 1 resolved:'),
    true
  )
  check('priority = highest that is firing', notification.priority, 5)
  check('tag = rotating_light for critical', notification.tags, ['rotating_light'])
  check(
    'firing alert written in full',
    notification.message.includes('FIRING  NyxKtAuditorDown (critical)'),
    true
  )
  check(
    'resolved alerts are visible too',
    notification.message.includes('RESOLVED  NyxKtSnapshotNotUploaded (high)'),
    true
  )
  check(
    'enum label is included as context',
    notification.message.includes('job=nyx-kt-auditor'),
    true
  )
  check('empty message does not throw', buildNotification({}).priority, 2)
  check(
    'resolved-only stays lower priority',
    priorityFor({ status: 'resolved', labels: { severity: 'critical' } }),
    2
  )
  check('non-loopback host rejected', isLoopbackHost('0.0.0.0'), false)
  check('127.0.0.1 accepted', isLoopbackHost('127.0.0.1'), true)

  // Extra alerts are summarised, never sent in full.
  const many = {
    alerts: Array.from({ length: 9 }, (_, index) => ({
      status: 'firing',
      labels: { alertname: `Alert${index}`, severity: 'high' },
      annotations: { summary: 'summary' }
    }))
  }
  check(
    'extra alerts summarized',
    buildNotification(many).message.includes('and 4 more alerts'),
    true
  )

  if (failures.length > 0) {
    for (const failure of failures) console.error(`❌ ${failure}`)
    return 1
  }
  console.log('✅ ntfy relay: notification format as expected')
  return 0
}

function main() {
  const log = (message) => console.log(`[ntfy-relay] ${message}`)

  if (process.argv.includes('--self-test')) {
    process.exitCode = runSelfTest()
    return
  }

  const topic = process.env.NTFY_TOPIC ?? ''
  if (!topic) {
    console.error(
      '[ntfy-relay] NTFY_TOPIC is empty — without a topic nothing can be sent. Stopping (not running without notifications).'
    )
    process.exitCode = 2
    return
  }

  let address
  try {
    address = parseListenAddr(process.env.LISTEN_ADDR ?? '127.0.0.1:9095')
  } catch (error) {
    console.error(`[ntfy-relay] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
    return
  }

  const publish = createPublish({
    url: process.env.NTFY_URL ?? 'https://ntfy.sh',
    topic,
    token: process.env.NTFY_TOKEN ?? '',
    icon: process.env.NTFY_ICON ?? '',
    log
  })

  const server = createServer({ publish, log })
  server.listen(address.port, address.host, () => {
    // Never print the topic: anyone who knows it can read the notifications.
    log(
      `listening on http://${address.host}:${address.port} (topic: ${topic.length} characters, redacted)`
    )
  })
  server.on('error', (error) => {
    console.error(`[ntfy-relay] server failed: ${error.message}`)
    process.exitCode = 1
  })
}

// Start the listener only on direct execution; a test import must not bind.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main()
}
