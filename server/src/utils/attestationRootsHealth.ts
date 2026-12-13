// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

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
      `bundle root tidak bisa dibaca (${bundlePath}): ${(error as Error).message}`
    );
    return health;
  }

  health.bundleSha256 = createHash('sha256').update(pem).digest('hex');
  const blocks = pem.match(PEM_BLOCK) ?? [];
  if (blocks.length === 0) {
    health.errors.push(
      `bundle root tidak memuat sertifikat PEM (${bundlePath}); pendaftaran dengan attestation rantai akan gagal 500 sampai berkas diperbaiki.`
    );
    return health;
  }

  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch (error) {
      health.errors.push(`sertifikat di bundle tidak bisa dibaca: ${(error as Error).message}`);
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
    health.errors.push(`metadata bundle bukan JSON yang sah (${metadataPath}); tanggal nextUpdate tidak bisa diperiksa.`);
    return health;
  }

  if (typeof metadata.nextUpdate === 'string' && metadata.nextUpdate.length > 0) {
    const parsed = new Date(metadata.nextUpdate);
    if (Number.isNaN(parsed.getTime())) {
      health.errors.push(`nextUpdate di metadata tidak bisa dibaca sebagai tanggal: ${metadata.nextUpdate}`);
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
      `Bundle root attestation memuat ${health.expired.length} sertifikat KEDALUWARSA (mis. ${sample?.subject ?? '?'} — valid sampai ${sample?.validTo ?? '?'}). Sertifikat itu tidak bisa memverifikasi rantai baru: jalankan \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` lalu restart nyx-api.`
    );
  }
  if (health.expiringSoon.length > 0) {
    const sample = health.expiringSoon[0];
    warnings.push(
      `Bundle root attestation memuat ${health.expiringSoon.length} sertifikat yang kedaluwarsa dalam ${EXPIRING_SOON_DAYS} hari (paling cepat ${sample?.validTo ?? '?'}). Segarkan bundle sebelum tanggal itu — root kedaluwarsa menyebabkan penolakan attestation tanpa error server.`
    );
  }

  if (!health.metadataPresent) {
    warnings.push(
      `Metadata bundle root tidak ada (${health.metadataPath}): tanggal nextUpdate MDS TIDAK bisa diperiksa, jadi bundle bisa basi berbulan-bulan tanpa terlihat. Jalankan \`node scripts/attestation-roots.mjs refresh\`.`
    );
  } else if (health.nextUpdateEpochSeconds !== null) {
    const days = Math.round((health.nextUpdateEpochSeconds * 1000 - now.getTime()) / DAY_MS);
    if (days < 0) {
      warnings.push(
        `Bundle root attestation melewati nextUpdate MDS (${health.nextUpdate}, ${Math.abs(days)} hari lalu). Daftar root mungkin tidak lagi lengkap: jalankan \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` — perangkat baru bisa ditolak reason=root_not_trusted.`
      );
    } else if (days <= EXPIRING_SOON_DAYS) {
      warnings.push(
        `nextUpdate MDS tinggal ${days} hari lagi (${health.nextUpdate}). Jadwalkan \`node scripts/attestation-roots.mjs refresh --out ${health.bundlePath}\` sebelum tanggal itu.`
      );
    }
  } else if (health.metadataPresent && health.nextUpdate === null) {
    warnings.push(
      `Metadata bundle (${health.metadataPath}) tidak memuat nextUpdate MDS: bundle disegarkan tanpa sumber MDS atau metadata lama. Jalankan \`refresh\` agar tanggal kedaluwarsa daftar root bisa dipantau.`
    );
  }

  if (health.bundleMatchesMetadata === false) {
    warnings.push(
      `Isi bundle root berbeda dari sha256 di metadata (${health.bundlePath}): nextUpdate dan pin rantai MDS di metadata TIDAK menggambarkan berkas ini. Jalankan \`refresh\` ulang, jangan mengganti bundle secara manual.`
    );
  }

  return warnings;
}