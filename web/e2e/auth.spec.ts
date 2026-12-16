// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, expect } from './helpers/engine'
import { registerUser } from './helpers/registration'

test.describe('Authentication & Onboarding', () => {
  test.setTimeout(180000)

  test('Register with Proof of Work', async ({ page }) => {
    test.setTimeout(300000)
    const username = `testuser_pow_${Date.now()}`
    await page.route('**/api/auth/pow/challenge', async (route) => {
      await route.fulfill({ status: 200, json: { challenge: 'mock_challenge', difficulty: 1 } })
    })
    await page.route('**/api/auth/pow/verify', async (route) => {
      await route.fulfill({
        status: 201,
        json: {
          message: 'Registered successfully',
          user: { id: 'mock_id', username },
          tokens: { access: 'token', refresh: 'token' }
        }
      })
    })
    await registerUser(page, 'Test User', username)
  })

  test('Login with correct password', async ({ page }) => {
    test.skip(
      test.info().project.name === 'webkit',
      'WebKit: SQLite worker timeout after login (OPFS sync access handle)'
    )
    test.setTimeout(240000)

    const username = `loginuser_${Date.now()}`
    const hasRefreshCookie = async () =>
      (await page.context().cookies()).some((c) => c.name === 'rt')

    const loginPage = await page.context().newPage()
    loginPage.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[auth.spec][login page console] ${msg.text()}`)
    })
    loginPage.on('pageerror', (err) =>
      console.log(`[auth.spec][login page pageerror] ${err.message}`)
    )

    page.on('console', (msg) => {
      const text = msg.text()
      if (text.includes('[logout]') || msg.type() === 'error') {
        console.log(`[auth.spec][page console] ${text}`)
      }
    })
    page.on('pageerror', (err) => console.log(`[auth.spec][page pageerror] ${err.message}`))

    await test.step('register a test account', async () => {
      await registerUser(page, 'Test Login User', username)
    })

    await test.step('logout really ends the server session', async () => {
      const attempts: Array<{ attempt: number; ok: boolean; error?: string }> = []

      for (let attempt = 1; attempt <= 2; attempt++) {
        let result: { ok: boolean; error?: string }
        try {
          await page
            .getByRole('button', { name: /^logout$/i })
            .first()
            .click({ timeout: 15_000 })
          await page
            .getByRole('dialog')
            .getByRole('button', { name: /^confirm$/i })
            .click({ timeout: 15_000 })
          result = { ok: true }
        } catch (e) {
          result = { ok: false, error: String(e) }
        }
        await expect
          .poll(hasRefreshCookie, { timeout: 15_000 })
          .toBe(false)
          .catch(() => {})
        attempts.push({ attempt, ...result })

        const stillLoggedIn = await hasRefreshCookie()
        console.log(
          `[auth.spec] logout attempt ${attempt}: ${stillLoggedIn ? 'rt cookie STILL PRESENT' : 'rt cookie gone'}` +
            (result.ok ? '' : ` (store melempar: ${result.error})`)
        )
        if (!stillLoggedIn) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }

      const refreshCookie = (await page.context().cookies()).find((c) => c.name === 'rt')
      expect(
        refreshCookie,
        'logout did not end the session on the server (the HttpOnly refresh cookie `rt` is still present after 2 attempts). ' +
          'The /login page will immediately redirect to /chat and the login form is never rendered. ' +
          `Attempts: ${JSON.stringify(attempts)}`
      ).toBeUndefined()
    })

    await test.step('clear local state (localStorage/sessionStorage/IndexedDB)', async () => {
      await loginPage.goto('/login')
      const localState = await loginPage.evaluate(async () => {
        localStorage.clear()
        sessionStorage.clear()
        document.cookie.split(';').forEach((c) => {
          const name = c.split('=')[0]?.trim()
          if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/;`
        })
        const dbs = await indexedDB.databases()
        for (const db of dbs) {
          if (db.name) indexedDB.deleteDatabase(db.name)
        }
        return {
          localStorageKeys: localStorage.length,
          sessionStorageKeys: sessionStorage.length,
          databases: dbs.map((d) => d.name ?? '(unnamed)')
        }
      })
      console.log(`[auth.spec] local state cleared: ${JSON.stringify(localState)}`)
      expect(
        localState.localStorageKeys,
        'localStorage must be empty before logging in again'
      ).toBe(0)
      expect(
        localState.sessionStorageKeys,
        'sessionStorage must be empty before logging in again'
      ).toBe(0)
    })

    await test.step('/login page renders the form (fails fast if the session is still alive)', async () => {
      await loginPage.goto('/login')

      await expect(
        loginPage,
        '/login did not keep its URL — most likely the session did not really log out and was redirected to /chat'
      ).toHaveURL(/\/login(\?|$)/, { timeout: 20000 })
      await expect(loginPage.getByRole('textbox', { name: /Username/i })).toBeVisible({
        timeout: 20000
      })
    })

    await test.step('login with the correct password', async () => {
      await loginPage.getByRole('textbox', { name: /Username/i }).fill(username)
      await loginPage.getByRole('textbox', { name: /Password/i }).fill('StrongPass123!')
      await loginPage.getByRole('button', { name: /Login/i }).click()
    })

    await test.step('New Device Detected modal appears and can be closed', async () => {
      await expect(loginPage.getByRole('heading', { name: /New Device Detected/i })).toBeVisible({
        timeout: 30000
      })
      const closeNewDeviceBtn = loginPage.getByRole('button', { name: /Close modal/i })
      await closeNewDeviceBtn.click()
      await expect(loginPage.getByRole('heading', { name: /New Device Detected/i })).toBeHidden({
        timeout: 10000
      })
      await expect(loginPage.getByText('Internal server error')).toBeHidden()
    })

    await test.step('skip the System Init / Quick Tour modal', async () => {
      const skipSystemInitBtn = loginPage.getByRole('button', { name: /Skip for now/i })
      try {
        await skipSystemInitBtn.waitFor({ state: 'visible', timeout: 5000 })
        await skipSystemInitBtn.click()
      } catch {
        console.log('[auth.spec] System Init modal did not appear (optional)')
      }

      const closeTourBtn = loginPage.getByRole('button', { name: /Close modal/i })
      try {
        await closeTourBtn.waitFor({ state: 'visible', timeout: 5000 })
        await closeTourBtn.click()
      } catch {
        console.log('[auth.spec] Quick Tour modal did not appear (optional)')
      }
    })
  })

  test('Fail login with incorrect password', async ({ page }) => {
    await page.goto('/login')

    await page.getByRole('textbox', { name: /Username/i }).fill('nonexistent_user')
    await page.getByRole('textbox', { name: /Password/i }).fill('WrongPassword123!')
    await page.getByRole('button', { name: /Login/i }).click()

    await expect(page.getByText('Invalid credentials')).toBeVisible({ timeout: 15000 })
  })
})
