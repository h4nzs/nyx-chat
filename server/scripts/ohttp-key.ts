// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { OHTTP_KEM_XWING, generateOhttpKeyPair } from '@nyx/shared'

// Prints env lines only: the private key belongs in /root/nyx-app/.env (0600), never in the repo.
const xwing = process.argv.includes('--suite=xwing')
const prefixArg = process.argv.find((arg) => arg.startsWith('--prefix='))?.slice('--prefix='.length)
const { privateKey, publicKey } = await generateOhttpKeyPair(xwing ? OHTTP_KEM_XWING : undefined)
const prefix = prefixArg || (xwing ? 'OHTTP_XWING' : 'OHTTP')
console.log(`${prefix}_PRIVATE_KEY=${Buffer.from(privateKey).toString('base64url')}`)
console.log(`${prefix}_PUBLIC_KEY=${Buffer.from(publicKey).toString('base64url')}`)
