// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx.app.my.id].

import { OHTTP_KEM_XWING, generateOhttpKeyPair } from '@nyx/shared';

// Prints env lines only: the private key belongs in /root/nyx-app/.env (0600), never in the repo.
const xwing = process.argv.includes('--suite=xwing');
const { privateKey, publicKey } = await generateOhttpKeyPair(
  xwing ? OHTTP_KEM_XWING : undefined,
);
const prefix = xwing ? 'OHTTP_XWING' : 'OHTTP';
console.log(`${prefix}_PRIVATE_KEY=${Buffer.from(privateKey).toString('base64url')}`);
console.log(`${prefix}_PUBLIC_KEY=${Buffer.from(publicKey).toString('base64url')}`);
