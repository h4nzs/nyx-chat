// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import { prisma } from '../src/lib/prisma.js';
import { generateRegistrationOptions } from '@simplewebauthn/server';
import { parseCredentialTransports, toBase64UrlCredentialId } from '../src/utils/webauthnCredentials.js';

// Read-only check of the 2026-10-18 bug (TypeError: input.replace is not a function → 500) on real rows.
const credentials = await prisma.authenticator.findMany({
  select: { credentialID: true, transports: true },
  take: 3,
});

if (credentials.length === 0) {
  console.log('Tidak ada Authenticator di DB — jalankan ini di instance yang punya kredensial.');
  process.exit(2);
}

for (const row of credentials) {
  const id = toBase64UrlCredentialId(row.credentialID);
  console.log(`\ncredentialID tersimpan : ${String(row.credentialID).slice(0, 12)}… (${String(row.credentialID).length} char)`);
  console.log(`setelah normalisasi    : ${id ? `${id.slice(0, 12)}…` : 'DITOLAK (null)'}`);
  console.log(`bentuk base64url sah   : ${id === row.credentialID}`);
  console.log(`transports             : ${JSON.stringify(parseCredentialTransports(row.transports))}`);

  if (!id) continue;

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
      authenticatorAttachment: 'platform',
    },
  });
  console.log(`BARU  → exclude=${options.excludeCredentials?.length} id utuh=${options.excludeCredentials?.[0]?.id === id}`);

  // The old Buffer shape must still throw, or the root-cause assumption is wrong.
  let oldFailed = false;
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
        authenticatorAttachment: 'platform',
      },
    });
  } catch (e) {
    oldFailed = true;
    console.log(`LAMA  → melempar: ${(e as Error).name}: ${(e as Error).message}`);
  }
  if (!oldFailed) {
    console.error('LAMA  → TIDAK melempar; asumsi akar masalah salah, periksa ulang.');
    process.exit(1);
  }
}

await prisma.$disconnect();
console.log('\nOK: bentuk baru diterima, bentuk lama gagal (akar masalah terkonfirmasi).');
