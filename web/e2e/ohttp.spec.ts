// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test'
import { openDirectChatWith, registerUser, sendChatMessage } from './helpers/registration'

const OHTTP_METRICS_URL = 'http://127.0.0.1:19464/metrics'

function parseClientTagCounters(text: string): Record<string, number> {
  const counters: Record<string, number> = {}
  for (const line of text.split('\n')) {
    if (!line.startsWith('nyx_ohttp_client_tag_total{')) continue
    const status = /status="([^"]+)"/.exec(line)?.[1]
    const value = Number(line.slice(line.lastIndexOf(' ') + 1))
    if (status && Number.isFinite(value)) counters[status] = value
  }
  return counters
}

test.describe('OHTTP — search via relay → gateway', () => {
  test.setTimeout(420_000)

  test('search uses an OHTTP envelope, not a direct request', async ({ page, browser }) => {
    const config = await page.request.get('/api/ohttp/config')
    const stackSuite = Boolean(process.env.NYX_STACK_BASE_URL)
    test.skip(
      !stackSuite && config.status() === 404,
      'OHTTP is not enabled on the test server (run test:e2e:ohttp for a stack with OHTTP_ENABLED=1)'
    )
    expect(config.ok(), `OHTTP config key must be available: HTTP ${config.status()}`).toBe(true)

    const metricsProbe = await page.request
      .get(OHTTP_METRICS_URL, { timeout: 2000 })
      .catch(() => null)
    expect(
      metricsProbe?.ok(),
      `metrics exporter ${OHTTP_METRICS_URL} is unreachable — expose the metrics API ` +
        '(simulation stack: deploy/sim/docker-compose.e2e.yml; dedicated stack: test:e2e:ohttp)'
    ).toBe(true)

    const relayTypes: string[] = []
    const relayPaths = new Set<string>()
    const directSearches: string[] = []
    const configAccepts: string[] = []
    const isRelayPath = (pathname: string) =>
      pathname === '/api/ohttp/relay' ||
      pathname === '/api/ohttp/relay-a' ||
      pathname === '/api/ohttp/relay-b'
    page.context().on('request', (request) => {
      const url = new URL(request.url())
      if (isRelayPath(url.pathname)) {
        relayTypes.push(request.headers()['content-type'] ?? '')
        relayPaths.add(url.pathname)
      }
      if (url.pathname === '/api/ohttp/config') {
        configAccepts.push(request.headers().accept ?? '')
      }
      if (url.pathname === '/api/users/search') {
        directSearches.push(`${request.method()} ${url.pathname}${url.search}`)
      }
    })

    const relayResponses: { status: number; body: string }[] = []
    const consoleErrors: string[] = []
    page.context().on('response', (response) => {
      if (!isRelayPath(new URL(response.url()).pathname)) return
      void response
        .text()
        .then((text) =>
          relayResponses.push({ status: response.status(), body: text.slice(0, 160) })
        )
        .catch(() => relayResponses.push({ status: response.status(), body: '<body unreadable>' }))
    })
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 200))
    })

    const peerUsername = `ohttppeer${Date.now()}`
    const peerContext = await browser.newContext()
    const peerPage = await peerContext.newPage()
    await registerUser(peerPage, 'OHTTP Peer', peerUsername)
    await peerContext.close()

    const username = `ohttpmain${Date.now()}`
    await registerUser(page, 'OHTTP Main', username)

    const searchInput = page.getByRole('textbox', { name: /search/i }).first()
    await expect(searchInput).toBeVisible({ timeout: 20000 })
    await searchInput.click()
    await searchInput.fill(peerUsername)
    await searchInput.press('Enter')

    try {
      await expect(page.locator(`text=${peerUsername}`).first()).toBeVisible({ timeout: 40000 })
    } catch (error) {
      throw new Error(
        `search did not show ${peerUsername} after 40 s. ` +
          `relay=${JSON.stringify(relayResponses)} console=${JSON.stringify(consoleErrors)}\n${String(error)}`
      )
    }

    await expect.poll(() => relayTypes.length, { timeout: 20000 }).toBeGreaterThan(0)
    const relayFailures = relayResponses.filter((entry) => entry.status !== 200)
    expect(
      relayFailures,
      `relay did not answer 200: ${JSON.stringify(relayFailures.length > 0 ? relayFailures : relayResponses)}`
    ).toHaveLength(0)
    expect(relayPaths.size, `relay terpakai: ${[...relayPaths].join(', ')}`).toBeGreaterThan(0)
    expect(relayTypes[0]).toContain('message/ohttp-req')

    const metricsText = await (await page.request.get(OHTTP_METRICS_URL)).text()
    const tagCounters = parseClientTagCounters(metricsText)
    expect(
      tagCounters.tagged ?? 0,
      `nyx_ohttp_client_tag_total did not increase (status=${JSON.stringify(tagCounters)})`
    ).toBeGreaterThan(0)
    expect(directSearches, `search left the OHTTP path: ${directSearches.join(', ')}`).toHaveLength(
      0
    )

    expect(
      configAccepts.some((accept) => accept.includes('application/ohttp-keys+xwing')),
      `client did not request the hybrid suite: ${JSON.stringify(configAccepts)}`
    ).toBe(true)
    const hybridPin = await page.evaluate(() => localStorage.getItem('nyx_ohttp_hybrid_pin_v1'))
    expect(hybridPin, 'the X-Wing config key must be pinned after first use').toBeTruthy()
    const classicPin = await page.evaluate(() => localStorage.getItem('nyx_ohttp_config_pin_v2'))
    expect(classicPin, 'the hybrid client must not fall back to the P-256 pin').toBeNull()
  })

  test('gateway down: send fails visibly and never falls back to a direct POST', async ({
    page,
    browser
  }) => {
    test.setTimeout(480_000)
    const config = await page.request.get('/api/ohttp/config')
    test.skip(
      !process.env.NYX_STACK_BASE_URL && config.status() === 404,
      'OHTTP is not enabled on the test server (run test:e2e:ohttp for a stack with OHTTP_ENABLED=1)'
    )
    expect(config.ok(), `OHTTP config key must be available: HTTP ${config.status()}`).toBe(true)

    const peerUsername = `ohttpdownpeer${Date.now()}`
    const peerContext = await browser.newContext()
    const peerPage = await peerContext.newPage()
    await registerUser(peerPage, 'OHTTP Down Peer', peerUsername)
    await peerContext.close()

    const username = `ohttpdown${Date.now()}`
    await registerUser(page, 'OHTTP Down Main', username)
    await openDirectChatWith(page, peerUsername, 20_000)

    const directSends: string[] = []
    let blockedRelayRequests = 0
    page.context().on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'POST' && url.pathname.startsWith('/api/mailbox')) {
        directSends.push(`${request.method()} ${url.pathname}`)
      }
      if (url.pathname.startsWith('/api/ohttp/relay')) blockedRelayRequests += 1
    })
    await page.context().route(/\/api\/ohttp\/relay(?:-[ab])?$/, (route) => route.abort('failed'))

    const text = `gateway down ${Date.now()}`
    await sendChatMessage(page, text)

    await expect(
      page.getByRole('button', { name: /Failed to send/i }).first(),
      'the failed message must show a visible retry state when OHTTP is down'
    ).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => blockedRelayRequests, { timeout: 15_000 }).toBeGreaterThan(0)
    expect(
      directSends,
      `send leaked to direct /api/mailbox after the OHTTP relay failed: ${directSends.join(', ')}`
    ).toHaveLength(0)
  })
})
