// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import 'dotenv/config'
import { connectRedis } from './lib/redis.js'
import { createServer } from 'http'
import { validateRequiredFeatureConfig } from './utils/requiredFeatures.js'

async function main() {
  validateRequiredFeatureConfig(process.env)
  // Redis first: the modules loaded below use it during init.
  await connectRedis()

  const { default: app } = await import('./app.js')
  const { initializeRedisBridge } = await import('./network/redisBridge.js')
  const { attachWssGateway } = await import('./realtime/gateway.js')
  // WSS_GATEWAY=relay means nyx-relay serves socket.io; the default keeps
  // single-process deployments working.
  const { attachWssInApi } = await import('./realtime/relay.js')
  const { startSystemSweeper } = await import('./jobs/systemSweeper.js')
  // Daily KT snapshot upload; the R2 credentials live only in this process.
  const { startKtSnapshotUploader } = await import('./jobs/ktSnapshot.js')
  // Rebuild the PIR snapshot daily so new users do not vanish from the index.
  const { startPirSnapshotRefresher } = await import('./jobs/pirSnapshot.js')
  const { startMetricsServer, stopMetricsServer } = await import('./utils/metricsEndpoint.js')

  startMetricsServer()

  // Guards default to off and look healthy, so boot makes their state explicit.
  const {
    ABUSE_GUARD_ENABLED,
    ATTESTATION_ROOTS_EXPIRED_CERTS,
    ATTESTATION_ROOTS_NEXT_UPDATE,
    setGauge
  } = await import('./utils/metrics.js')
  const { abuseGuardStates, startupWarnings } = await import('./utils/startupSignals.js')
  for (const state of abuseGuardStates(process.env)) {
    setGauge(ABUSE_GUARD_ENABLED, state.enabled, { guard: state.guard })
  }
  for (const warning of startupWarnings(process.env)) {
    console.warn(`⚠️  [startup] ${warning}`)
  }

  // Key ids only, never key material: ops checks the seal ring from the boot log.
  try {
    const { atRestStatus } = await import('./utils/atRestSecrets.js')
    const atRest = atRestStatus()
    console.log(
      `[startup] at-rest seal: activeKeyId=${atRest.activeKeyId} keyCount=${atRest.keyCount} custody=${atRest.custody.provider}`
    )
  } catch (error) {
    console.warn(
      `⚠️  [startup] at-rest seal invalid: ${error instanceof Error ? error.message : 'UNKNOWN'}`
    )
  }

  // Stale attestation roots only show up when a new device gets rejected.
  const { attestationRootsWarnings, readAttestationRootsHealth } =
    await import('./utils/attestationRootsHealth.js')
  const rootsHealth = readAttestationRootsHealth(process.env)
  if (rootsHealth) {
    setGauge(ATTESTATION_ROOTS_EXPIRED_CERTS, rootsHealth.expired.length)
    if (rootsHealth.nextUpdateEpochSeconds !== null) {
      setGauge(ATTESTATION_ROOTS_NEXT_UPDATE, rootsHealth.nextUpdateEpochSeconds)
    }
    for (const warning of attestationRootsWarnings(rootsHealth)) {
      console.warn(`⚠️  [startup] ${warning}`)
    }
  }

  const httpServer = createServer(app)

  await initializeRedisBridge()
  if (attachWssInApi()) {
    attachWssGateway(httpServer)
  } else {
    console.log('🔀 WSS_GATEWAY=relay — the socket.io gateway is served by the nyx-relay process.')
  }
  startSystemSweeper()
  startKtSnapshotUploader()
  startPirSnapshotRefresher()

  const PORT = Number(process.env.PORT || 4000)
  // Loopback by default: only cloudflared on the same host needs to reach us.
  const HOST = process.env.HOST || '127.0.0.1'
  httpServer.listen(PORT, HOST, () => {
    console.log(`🚀 Server running at http://${HOST}:${PORT}`)
  })

  // Drain WSS sockets first so clients reconnect instead of timing out.
  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n${signal} received — draining realtime gateway…`)
    try {
      const { closeWssGateway } = await import('./realtime/gateway.js')
      await closeWssGateway()
    } catch {
      // Nothing to drain: the gateway was never attached.
    }
    // Release liveness so a new worker takes over without waiting for heartbeat expiry.
    try {
      const { stopUpstreamLiveness } = await import('./network/upstreamOwnership.js')
      const { redisClient } = await import('./lib/redis.js')
      await stopUpstreamLiveness(redisClient)
    } catch {
      // Redis is gone; the heartbeat expires on its own.
    }
    stopMetricsServer()
    httpServer.close(() => process.exit(0))
    // Fallback if keep-alive connections refuse to drop.
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((err) => {
  console.error('Fatal error during startup:', err)
  process.exit(1)
})
