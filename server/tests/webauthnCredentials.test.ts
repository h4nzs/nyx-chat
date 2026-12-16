// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { generateRegistrationOptions } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  parseCredentialTransports,
  toBase64UrlCredentialId
} from '../src/utils/webauthnCredentials.js';
import { resolveWebAuthnConfig } from '../src/utils/webauthnConfig.js';

const CREDENTIAL_ID = randomBytes(32);
const CREDENTIAL_ID_B64URL = isoBase64URL.fromBuffer(CREDENTIAL_ID);

function registrationArgs(excludeCredentials: unknown[]) {
  return {
    rpName: 'NYX',
    rpID: 'localhost',
    userID: new Uint8Array(randomBytes(16)),
    userName: 'user-tag',
    attestationType: 'none' as const,
    excludeCredentials: excludeCredentials as never,
    authenticatorSelection: {
      residentKey: 'preferred' as const,
      userVerification: 'required' as const,
      authenticatorAttachment: 'platform' as const
    }
  };
}

test('the OLD shape (Buffer) really causes the 500 — locked in as root-cause evidence', async () => {
  await assert.rejects(
    () => generateRegistrationOptions(registrationArgs([{ id: Buffer.from(CREDENTIAL_ID) }])),
    (err: unknown) => {
      assert.ok(err instanceof TypeError, `expected TypeError, got ${String(err)}`);
      assert.match(String((err as Error).message), /replace/i);
      return true;
    }
  );
});

test('the NEW shape (Base64URLString + transports) is accepted by the library and its id intact', async () => {
  const options = await generateRegistrationOptions(
    registrationArgs([
      {
        id: toBase64UrlCredentialId(CREDENTIAL_ID_B64URL),
        transports: parseCredentialTransports('internal,hybrid')
      }
    ])
  );

  assert.equal(options.rp.id, 'localhost');
  assert.equal(options.excludeCredentials?.length, 1);
  const entry = options.excludeCredentials![0]!;
  assert.equal(entry.id, CREDENTIAL_ID_B64URL);
  assert.deepEqual(
    Buffer.from(isoBase64URL.toBuffer(entry.id)),
    CREDENTIAL_ID
  );
  assert.deepEqual(entry.transports, ['internal', 'hybrid']);
  assert.ok(options.challenge.length > 0);
});

test('standard base64 credentialID (old row) is normalized to base64url', () => {
  const standard = Buffer.from(CREDENTIAL_ID).toString('base64');
  const normalized = toBase64UrlCredentialId(standard);
  assert.equal(normalized, CREDENTIAL_ID_B64URL);
  assert.equal(toBase64UrlCredentialId(`  ${standard}  `), CREDENTIAL_ID_B64URL);
});

test('an unused value does not bring down the whole exclude list', () => {
  assert.equal(toBase64UrlCredentialId(null), null);
  assert.equal(toBase64UrlCredentialId(undefined), null);
  assert.equal(toBase64UrlCredentialId(''), null);
  assert.equal(toBase64UrlCredentialId('   '), null);
  assert.equal(toBase64UrlCredentialId(123 as unknown), null);
  assert.equal(toBase64UrlCredentialId('==='), null);
  assert.equal(parseCredentialTransports(null), undefined);
  assert.equal(parseCredentialTransports(''), undefined);
  assert.equal(parseCredentialTransports(' , '), undefined);
  assert.deepEqual(parseCredentialTransports(' usb , nfc '), ['usb', 'nfc']);
});

test('WebAuthn: RP ID follows the deployment domain, not the official domain', () => {
  const config = resolveWebAuthnConfig({
    CORS_ORIGIN: 'https://chat.example.com',
  });
  assert.equal(config.rpID, 'chat.example.com');
  assert.deepEqual(config.origins, ['https://chat.example.com']);
});

test('WebAuthn: production CORS fallback picks the public domain, not localhost', () => {
  const config = resolveWebAuthnConfig({
    NODE_ENV: 'production',
    CORS_ORIGIN: 'https://app.example.com,https://example.com,http://localhost:5173',
  });
  assert.equal(config.rpID, 'example.com');
  assert.deepEqual(config.origins, ['https://app.example.com', 'https://example.com']);
});

test('WebAuthn: the development CORS fallback uses loopback so local passkeys work', () => {
  const config = resolveWebAuthnConfig({
    CORS_ORIGIN: 'https://app.example.com,https://example.com,http://localhost:5173',
  });
  assert.equal(config.rpID, 'localhost');
  assert.deepEqual(config.origins, ['http://localhost:5173']);
});

test('WebAuthn: explicit origin and RP ID are validated at boot', () => {
  const config = resolveWebAuthnConfig({
    WEBAUTHN_ORIGIN: 'https://app.example.com, https://api.example.com',
    WEBAUTHN_RP_ID: 'example.com',
  });
  assert.equal(config.rpID, 'example.com');
  assert.deepEqual(config.origins, ['https://app.example.com', 'https://api.example.com']);

  assert.throws(
    () => resolveWebAuthnConfig({ CORS_ORIGIN: 'https://chat.example.com', WEBAUTHN_RP_ID: 'other.example' }),
    /covers none/,
  );
  assert.throws(
    () => resolveWebAuthnConfig({ WEBAUTHN_ORIGIN: 'http://chat.example.com' }),
    /must be https/,
  );
});

test('two stored credentials → both enter exclude (without throwing)', async () => {
  const second = isoBase64URL.fromBuffer(randomBytes(32));
  const options = await generateRegistrationOptions(
    registrationArgs([
      { id: toBase64UrlCredentialId(CREDENTIAL_ID_B64URL) },
      { id: toBase64UrlCredentialId(second) }
    ])
  );
  assert.deepEqual(
    options.excludeCredentials?.map((c) => c.id),
    [CREDENTIAL_ID_B64URL, second]
  );
});
