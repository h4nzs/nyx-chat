// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { prisma } from '../src/lib/prisma.js'
import { generateRegistrationOptions } from '@simplewebauthn/server'
import {
  parseCredentialTransports,
  toBase64UrlCredentialId
} from '../src/utils/webauthnCredentials.js'

// Read-only check of the 2026-10-18 bug (TypeError: input.replace is not a function → 500) on real rows.
const credentials = await prisma.authenticator.findMany({
  select: { credentialID: true, transports: true },
  take: 3
})

if (credentials.length === 0) {
  console.log('No Authenticator in the DB — run this on an instance that has credentials.')
  process.exit(2)
}

for (const row of credentials) {
  const id = toBase64UrlCredentialId(row.credentialID)
  console.log(
    `\nstored credentialID   : ${String(row.credentialID).slice(0, 12)}… (${String(row.credentialID).length} char)`
  )
  console.log(`after normalization   : ${id ? `${id.slice(0, 12)}…` : 'REJECTED (null)'}`)
  console.log(`valid base64url shape  : ${id === row.credentialID}`)
  console.log(
    `transports             : ${JSON.stringify(parseCredentialTransports(row.transports))}`
  )

  if (!id) continue

  // The shape the register/options route uses now.
  const options = await generateRegistrationOptions({
    rpName: 'NYX',
    rpID: 'localhost',
    userID: new Uint8Array(16).fill(1),
    userName: 'diagnostic',
    attestationType: 'none',
    excludeCredentials: [{ id, transports: parseCredentialTransports(row.transports) }],
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
      authenticatorAttachment: 'platform'
    }
  })
  console.log(
    `NEW   → exclude=${options.excludeCredentials?.length} id intact=${options.excludeCredentials?.[0]?.id === id}`
  )

  // The old Buffer shape must still throw, or the root-cause assumption is wrong.
  let oldFailed = false
  try {
    await generateRegistrationOptions({
      rpName: 'NYX',
      rpID: 'localhost',
      userID: new Uint8Array(16).fill(1),
      userName: 'diagnostic',
      attestationType: 'none',
      excludeCredentials: [{ id: Buffer.from(id, 'base64url') as unknown as string }],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
        authenticatorAttachment: 'platform'
      }
    })
  } catch (e) {
    oldFailed = true
    console.log(`OLD   → throws: ${(e as Error).name}: ${(e as Error).message}`)
  }
  if (!oldFailed) {
    console.error('OLD   → did NOT throw; the root-cause assumption is wrong, check again.')
    process.exit(1)
  }
}

await prisma.$disconnect()
console.log('\nOK: new form accepted, old form failed (root cause confirmed).')
