// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const DAY_MS = 86_400_000;
const EXPIRING_SOON_DAYS = 30;

export interface AttestationRootsEnv {
  ABUSE_ATTESTATION_ROOTS_FILE?: string | undefined;
  ABUSE_ATTESTATION_ROOTS_META?: string | undefined;
}

export interface AttestationRootEntry {
  fingerprint: string;
  subject: string;
  validTo: string;
}

export interface AttestationRootsHealth {
  bundlePath: string;
  metadataPath: string;
  metadataPresent: boolean;
  certs: number;
  expired: AttestationRootEntry[];
  expiringSoon: AttestationRootEntry[];
  nextUpdate: string | null;
  nextUpdateEpochSeconds: number | null;
  bundleSha256: string | null;
  bundleMatchesMetadata: boolean | null;
  errors: string[];
}

interface BundleMetadata {
  schema?: unknown;
  nextUpdate?: unknown;
  bundle?: { sha256?: unknown; certs?: unknown } | undefined;
}

function resolveMetadataPath(bundlePath: string, env: AttestationRootsEnv): string {
  const explicit = (env.ABUSE_ATTESTATION_ROOTS_META ?? '').trim();
  return explicit.length > 0 ? explicit : `${bundlePath}.meta.json`;
}

function toEntry(cert: X509Certificate): AttestationRootEntry {
  return {
    fingerprint: cert.fingerprint256.trim().toUpperCase(),
    subject: cert.subject.replace(/\n/g, ', '),
    validTo: cert.validTo,
  };
}

export function readAttestationRootsHealth(
  env: AttestationRootsEnv,
  now: Date = new Date()
): AttestationRootsHealth | null {
  const bundlePath = (env.ABUSE_ATTESTATION_ROOTS_FILE ?? '').trim();
  if (bundlePath.length === 0) return null;

  const metadataPath = resolveMetadataPath(bundlePath, env);
  const health: AttestationRootsHealth = {
    bundlePath,
    metadataPath,
    metadataPresent: false,
    certs: 0,
    expired: [],
    expiringSoon: [],
    nextUpdate: null,
    nextUpdateEpochSeconds: null,
    bundleSha256: null,
    bundleMatchesMetadata: null,
    errors: [],
  };

  let pem = '';
  try {
    pem = readFileSync(bundlePath, 'utf8');
  } catch (error) {
    health.errors.push(
      `root bundle cannot be read (${bundlePath}): ${(error as Error).message}`
    );
    return health;
  }

  health.bundleSha256 = createHash('sha256').update(pem).digest('hex');
  const blocks = pem.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0) {
    health.errors.push(
      `root bundle has no PEM certificate (${bundlePath}); registration with chain attestation will fail 500 until the file is fixed.`
    );
    return health;
  }

  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch (error) {
      health.errors.push(`certificate in the bundle cannot be read: ${(error as Error).message}`);
      continue;
    }
    health.certs += 1;
    const validTo = new Date(cert.validTo);
    if (Number.isNaN(validTo.getTime())) continue;
    const remainingMs = validTo.getTime() - now.getTime();
    if (remainingMs <= 0) {
      health.expired.push(toEntry(cert));
    } else if (remainingMs <= EXPIRING_SOON_DAYS * DAY_MS) {
      health.expiringSoon.push(toEntry(cert));
    }
  }

  let rawMetadata: string;
  try {
    rawMetadata = readFileSync(metadataPath, 'utf8');
  } catch {
    return health;
  }
  health.metadataPresent = true;

  let metadata: BundleMetadata;
  try {
    metadata = JSON.parse(rawMetadata) as BundleMetadata;
  } catch {
    health.errors.push(`bundle metadata is not valid JSON (${metadataPath}); the nextUpdate date cannot be checked.`);
    return health;
  }

  if (typeof metadata.nextUpdate === 'string' && metadata.nextUpdate.length > 0) {
    const parsed = new Date(metadata.nextUpdate);
    if (Number.isNaN(parsed.getTime())) {
      health.errors.push(`nextUpdate in the metadata is not readable as a date: ${metadata.nextUpdate}`);
    } else {
      health.nextUpdate = metadata.nextUpdate;
      health.nextUpdateEpochSeconds = Math.floor(parsed.getTime() / 1000);
    }
  }

  const recordedSha = typeof metadata.bundle?.sha256 === 'string' ? metadata.bundle.sha256 : null;
  if (recordedSha) health.bundleMatchesMetadata = recordedSha === health.bundleSha256;

  return health;
}

export function attestationRootsWarnings(
  health: AttestationRootsHealth,
  now: Date = new Date()
): string[] {
  const warnings: string[] = [...health.errors];

  if (health.expired.length > 0) {
    const sample = health.expired[0];
    warnings.push(
      `Attestation root bundle contains ${health.expired.length} EXPIRED certificates (e.g. ${sample?.subject ?? '?'} — valid until ${sample?.validTo ?? '?'}). Those certificates cannot verify a new chain: run \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` then restart nyx-api.`
    );
  }
  if (health.expiringSoon.length > 0) {
    const sample = health.expiringSoon[0];
    warnings.push(
      `Attestation root bundle contains ${health.expiringSoon.length} certificates that expire within ${EXPIRING_SOON_DAYS} days (earliest ${sample?.validTo ?? '?'}). Refresh the bundle before that date — an expired root causes attestation rejections with no server error.`
    );
  }

  if (!health.metadataPresent) {
    warnings.push(
      `Root bundle metadata is missing (${health.metadataPath}): the MDS nextUpdate date can NOT be checked, so the bundle can stay stale for months unseen. Run \`node scripts/attestation-roots.mjs refresh\`.`
    );
  } else if (health.nextUpdateEpochSeconds !== null) {
    const days = Math.round((health.nextUpdateEpochSeconds * 1000 - now.getTime()) / DAY_MS);
    if (days < 0) {
      warnings.push(
        `Attestation root bundle passed the MDS nextUpdate (${health.nextUpdate}, ${Math.abs(days)} days ago). The root list may no longer be complete: run \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` — new devices may be rejected with reason=root_not_trusted.`
      );
    } else if (days <= EXPIRING_SOON_DAYS) {
      warnings.push(
        `The MDS nextUpdate is ${days} days away (${health.nextUpdate}). Schedule \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` before that date.`
      );
    }
  } else if (health.metadataPresent && health.nextUpdate === null) {
    warnings.push(
      `Bundle metadata (${health.metadataPath}) has no MDS nextUpdate: the bundle was refreshed without the MDS source or the metadata is old. Run \`refresh\` so the root list expiry date can be monitored.`
    );
  }

  if (health.bundleMatchesMetadata === false) {
    warnings.push(
      `The root bundle content differs from the sha256 in the metadata (${health.bundlePath}): the nextUpdate and MDS chain pin in the metadata do NOT describe this file. Run \`refresh\` again, do not replace the bundle by hand.`
    );
  }

  return warnings;
}