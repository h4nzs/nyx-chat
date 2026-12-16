// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from '@playwright/test'
import { registerUser } from './helpers/registration'

interface TurnPayload {
  iceServers: RTCIceServer[]
  stunOnly?: boolean
}

test.describe('Calls (real coturn relay)', () => {
  test.setTimeout(180000)

  test('coturn credentials from the server actually relay media', async ({ page }) => {
    const username = `turn_${Date.now()}`
    await registerUser(page, 'Turn User', username)

    const payload =
      await test.step('fetch TURN credentials through the production API client', async () => {
        return page.evaluate(async (): Promise<TurnPayload> => {
          // @ts-ignore — absolute Vite dev-server path (runtime-only)
          const mod = (await import('/src/lib/api.ts')) as {
            api: <T>(path: string) => Promise<T>
          }
          try {
            return await mod.api<TurnPayload>('/api/keys/turn')
          } catch (error) {
            const code =
              (error as { code?: string; message?: string }).code ??
              (error as { message?: string }).message
            const details = (error as { details?: { error?: string } }).details
            if (code === 'TURN_NOT_CONFIGURED' || details?.error === 'TURN_NOT_CONFIGURED') {
              return { iceServers: [], stunOnly: true }
            }
            throw error
          }
        })
      })

    expect(payload, 'respons /api/keys/turn empty').toBeTruthy()

    const isCoturnCredential = (server: RTCIceServer) => /^\d+:/.test(String(server.username ?? ''))
    const coturnServers = payload!.iceServers.filter(
      (server) => server.username && server.credential && isCoturnCredential(server)
    )
    test.skip(
      payload!.stunOnly === true || coturnServers.length === 0,
      'TURN self-host (coturn) is not configured on this server — run coturn + TURN_URLS/TURN_STATIC_AUTH_SECRET'
    )
    console.log(`[turn] coturn entries: ${JSON.stringify(coturnServers)}`)

    const firstUsername = String(coturnServers[0]!.username)
    const [expiry, ...rest] = firstUsername.split(':')
    expect(
      Number(expiry),
      `TURN username without an expiry prefix: ${firstUsername}`
    ).toBeGreaterThan(Date.now() / 1000 - 60)
    expect(rest.join(':').length, 'identityTag empty di username TURN').toBeGreaterThan(0)
    expect(JSON.stringify(coturnServers[0]!.urls)).toContain('turn:')

    const turnServers = coturnServers

    const result =
      await test.step('two relay-only peers: gather candidates, connect, check the selected pair', async () => {
        return page.evaluate(
          async ({ iceServers }) => {
            const makePeer = () =>
              new RTCPeerConnection({
                iceServers: iceServers as RTCIceServer[],
                iceTransportPolicy: 'relay'
              })

            const collectCandidates = (pc: RTCPeerConnection) =>
              new Promise<
                {
                  type: string
                  address: string | null
                  protocol: string | null
                  transport: string | null
                }[]
              >((resolve) => {
                const found: {
                  type: string
                  address: string | null
                  protocol: string | null
                  transport: string | null
                }[] = []
                pc.addEventListener('icecandidate', (event) => {
                  if (!event.candidate) {
                    resolve(found)
                    return
                  }
                  found.push({
                    type: event.candidate.type ?? 'unknown',
                    address: event.candidate.address ?? null,
                    protocol: event.candidate.protocol ?? null,
                    transport: event.candidate.relatedAddress ?? null
                  })
                })
              })

            const caller = makePeer()
            const callee = makePeer()
            caller.createDataChannel('relay-proof')

            const callerCandidates = collectCandidates(caller)
            const calleeCandidates = collectCandidates(callee)

            const gatheringDone = (pc: RTCPeerConnection) =>
              new Promise<void>((resolve) => {
                if (pc.iceGatheringState === 'complete') {
                  resolve()
                  return
                }
                pc.addEventListener('icegatheringstatechange', () => {
                  if (pc.iceGatheringState === 'complete') resolve()
                })
              })

            const offer = await caller.createOffer()
            await caller.setLocalDescription(offer)
            await gatheringDone(caller)
            await callee.setRemoteDescription(caller.localDescription!)
            const answer = await callee.createAnswer()
            await callee.setLocalDescription(answer)
            await gatheringDone(callee)
            await caller.setRemoteDescription(callee.localDescription!)

            const [callerGathered, calleeGathered] = await Promise.all([
              callerCandidates,
              calleeCandidates
            ])

            const waitFor = async (check: () => boolean, timeoutMs: number): Promise<boolean> => {
              const deadline = Date.now() + timeoutMs
              while (Date.now() < deadline) {
                if (check()) return true
                await new Promise((resolve) => setTimeout(resolve, 250))
              }
              return check()
            }

            const connected = await waitFor(
              () =>
                caller.connectionState === 'connected' && callee.connectionState === 'connected',
              30000
            )

            let selected: { localType?: string; remoteType?: string; localAddress?: string } = {}
            try {
              const stats = await caller.getStats()
              stats.forEach((report) => {
                if (report.type === 'transport' && report.selectedCandidatePairId) {
                  const pair = stats.get(report.selectedCandidatePairId)
                  const local = pair?.localCandidateId
                    ? stats.get(pair.localCandidateId)
                    : undefined
                  const remote = pair?.remoteCandidateId
                    ? stats.get(pair.remoteCandidateId)
                    : undefined
                  selected = {
                    localType: local?.candidateType,
                    remoteType: remote?.candidateType,
                    localAddress: local?.address ?? local?.ip
                  }
                }
              })
            } catch {}

            const callerState = caller.connectionState
            const calleeState = callee.connectionState

            caller.close()
            callee.close()

            return {
              callerState,
              calleeState,
              connected,
              callerCandidates: callerGathered,
              calleeCandidates: calleeGathered,
              selected
            }
          },
          { iceServers: turnServers }
        )
      })

    const callerRelay = result.callerCandidates.filter((candidate) => candidate.type === 'relay')
    const calleeRelay = result.calleeCandidates.filter((candidate) => candidate.type === 'relay')
    expect(
      callerRelay.length,
      `kandidat pemanggil: ${JSON.stringify(result.callerCandidates)}`
    ).toBeGreaterThan(0)
    expect(
      calleeRelay.length,
      `callee candidates: ${JSON.stringify(result.calleeCandidates)}`
    ).toBeGreaterThan(0)
    console.log(`[turn] relay pemanggil: ${JSON.stringify(callerRelay)}`)

    expect(
      result.connected,
      `connection status: caller=${result.callerState} callee=${result.calleeState}`
    ).toBe(true)

    if (result.selected.localType) {
      expect(result.selected.localType, `selected pair: ${JSON.stringify(result.selected)}`).toBe(
        'relay'
      )
      console.log(`[turn] selected candidate: ${JSON.stringify(result.selected)}`)
    }
  })
})
