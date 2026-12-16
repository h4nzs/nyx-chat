// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createClient, type RedisClientType } from 'redis'

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379'

export const redisClient: RedisClientType = createClient({
  url: redisUrl,
  socket: {
    keepAlive: true,
    reconnectStrategy: (retries) => {
      if (retries > 50) {
        console.error('❌ Redis Connection Retries Exhausted')
        return new Error('Redis connection retries exhausted')
      }
      return Math.min(retries * 50, 2000)
    },
    connectTimeout: 5000
  }
})

redisClient.on('error', (err) => console.error('❌ Redis Client Error:', err))
redisClient.on('connect', () => {
  const maskedUrl = redisUrl.replace(/(:[^:@]+@)/, ':****@')
  console.log(`✅ Redis Client Connected to ${maskedUrl}`)
})

export async function connectRedis() {
  if (!redisClient.isOpen) {
    await redisClient.connect().catch((err) => {
      console.error('❌ Fatal: Failed to connect to Redis', err)
      throw err
    })
  }
}
