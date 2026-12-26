// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import rateLimit from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { redisClient } from '../lib/redis.js'
import { Request, Response, NextFunction } from 'express'
import { clientRateLimitTag } from '../utils/clientIp.js'
import { searchRateKey } from '../utils/searchRateKey.js'
import { ADMIN_CLEANUP, incCounter } from '../utils/metrics.js'

const secureKeyGenerator = (req: Request): string => clientRateLimitTag(req)
const skipRules = (req: Request) => {
  return process.env.SKIP_RATE_LIMIT === '1' || req.method === 'OPTIONS'
}

const ACK_PATH = /^\/messages\/[^/]+\/ack\/?$/
const skipGeneralRules = (req: Request) =>
  skipRules(req) ||
  req.path.startsWith('/presence') ||
  req.path.startsWith('/mailbox') ||
  ACK_PATH.test(req.path)

interface RedisLimiterOptions {
  prefix: string
  windowMs: number
  max: number
  skip: (req: Request) => boolean
  // Per-account key for enumeration endpoints; defaults to the client tag.
  keyGenerator?: (req: Request) => string
  message?: { error: string }
  handler?: (req: Request, res: Response, next: NextFunction) => void
}

function redisLimiter(options: RedisLimiterOptions): ReturnType<typeof rateLimit> {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: options.skip,
    keyGenerator: options.keyGenerator ?? secureKeyGenerator,
    validate: { trustProxy: false },
    passOnStoreError: true,
    ...(options.message ? { message: options.message } : {}),
    ...(options.handler ? { handler: options.handler } : {}),
    store: new RedisStore({
      prefix: options.prefix,
      sendCommand: (...args: string[]) => redisClient.sendCommand(args)
    })
  })
}

const generalMax = Number(process.env.GENERAL_RATE_LIMIT_MAX || 300)

// A non-positive env value must not disable the limiter.
export const generalLimiter = redisLimiter({
  prefix: 'rl:general:',
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(generalMax) && generalMax > 0 ? generalMax : 300,
  skip: skipGeneralRules,
  message: {
    error: 'Too many requests, please try again later.'
  }
})

const presenceMax = Number(process.env.PRESENCE_RATE_LIMIT_MAX || 2400)

export const presenceLimiter = redisLimiter({
  prefix: 'rl:presence:',
  windowMs: 15 * 60 * 1000,
  max: Number.isFinite(presenceMax) && presenceMax > 0 ? presenceMax : 2400,
  skip: skipRules,
  message: { error: 'PRESENCE_RATE_LIMIT: Too many presence requests. Please wait.' }
})

export const authLimiter = redisLimiter({
  prefix: 'rl:auth:',
  windowMs: 60 * 60 * 1000,
  max: 20,
  skip: skipRules,
  message: {
    error: 'Too many login attempts. Please try again after an hour.'
  }
})

export const uploadLimiter = redisLimiter({
  prefix: 'rl:upload:',
  windowMs: 60 * 60 * 1000,
  max: 20,
  skip: skipRules,
  message: {
    error: 'Upload limit reached. Please wait a while.'
  }
})

export const burnerLimiter = redisLimiter({
  prefix: 'rl:burner:',
  windowMs: 60 * 60 * 1000,
  max: 30,
  skip: skipRules,
  message: {
    error: 'Too many burner sessions from this network. Try again later.'
  }
})

export const searchLimiter = redisLimiter({
  prefix: 'rl:search:',
  windowMs: 60 * 1000,
  max: 30,
  skip: skipRules,
  keyGenerator: searchRateKey,
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches. Please wait a minute.' }
})

export const pirQueryLimiter = redisLimiter({
  prefix: 'rl:pir-query:',
  windowMs: 60 * 1000,
  max: 120,
  skip: skipRules,
  keyGenerator: searchRateKey,
  message: { error: 'SEARCH_RATE_LIMITED: Too many private searches. Please wait a minute.' }
})

export const searchIpLimiter = redisLimiter({
  prefix: 'rl:search-ip:',
  windowMs: 60 * 1000,
  max: 90,
  skip: skipRules,
  message: { error: 'SEARCH_RATE_LIMITED: Too many searches from this network.' }
})

const mailboxIpMax = Number(process.env.MAILBOX_IP_RATE_LIMIT_MAX || 300)

// /api/mailbox is skipped by generalLimiter; cap it per client before any DB lookup.
export const mailboxIpLimiter = redisLimiter({
  prefix: 'rl:mailbox-ip:',
  windowMs: 60 * 1000,
  max: Number.isFinite(mailboxIpMax) && mailboxIpMax > 0 ? mailboxIpMax : 300,
  skip: skipRules,
  message: { error: 'RATE_LIMITED' }
})

export const ktProofLimiter = redisLimiter({
  prefix: 'rl:ktproof:',
  windowMs: 60 * 1000,
  max: 240,
  skip: skipRules,
  message: { error: 'KT_PROOF_RATE_LIMITED: Too many proof requests. Please wait a minute.' }
})

export const adminCleanupLimiter = redisLimiter({
  prefix: 'rl:admin-cleanup:',
  windowMs: 60 * 60 * 1000,
  max: 5,
  skip: skipRules,
  handler: (_req: Request, res: Response, _next: NextFunction) => {
    incCounter(ADMIN_CLEANUP, { result: 'rate_limited' })
    res.status(429).json({ error: 'Too many cleanup attempts. Try again later.' })
  }
})
