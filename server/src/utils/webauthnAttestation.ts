// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

// none attestation is always rejected; x5c content alone proves no device.

import { X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { decodeAttestationObject } from '@simplewebauthn/server/helpers';

export const ATTESTATION_CHALLENGE_TTL_SECONDS = 600;

export const TPM_AIK_EKU_OID = '2.23.133.8.3';

export const HARDWARE_ATTESTATION_FORMATS = ['packed', 'tpm', 'android-key', 'apple', 'fido-u2f'] as const;

export type AttestationTier = 'hardware' | 'self' | 'none' | 'unsupported';

export interface AttestationPolicy {
  allowedFormats: string[];
  // Without a trusted anchor, a self-signed certificate would reach the hardware tier.
  requireVerifiedChain: boolean;
  trustedAttestationRoots: string[];
  trustedAttestationRootCerts: Uint8Array[];
  // tpm requires the AIK EKU, or the attestation proves no device.
  requireTpmAikEku: boolean;
  allowSelfAttestation: boolean;
  allowNoneAttestation: boolean;
  blockedAaguids: string[];
  requireUserVerification: boolean;
  requireSingleDevice: boolean;
}

export const DEFAULT_ATTESTATION_POLICY: AttestationPolicy = {
  allowedFormats: [...HARDWARE_ATTESTATION_FORMATS],
  requireVerifiedChain: true,
  trustedAttestationRoots: [],
  trustedAttestationRootCerts: [],
  requireTpmAikEku: true,
  allowSelfAttestation: false,
  allowNoneAttestation: false,
  blockedAaguids: [],
  requireUserVerification: true,
  requireSingleDevice: true,
};

const listFromEnv = (raw: string | undefined, fallback: string[]): string[] => {
  if (raw === undefined) return fallback;
  return raw
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length > 0);
};

interface CachedRootFile {
  mtimeMs: number;
  size: number;
  certs: Uint8Array[];
}

const rootFileCache = new Map<string, CachedRootFile>();

export function loadAttestationRootCerts(file: string): Uint8Array[] {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    throw new Error(`ABUSE_ATTESTATION_ROOTS_FILE tidak bisa dibaca: ${file}`);
  }
  const cached = rootFileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.certs;

  const pem = readFileSync(file, 'utf8');
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) {
    throw new Error(`ABUSE_ATTESTATION_ROOTS_FILE tidak memuat sertifikat PEM: ${file}`);
  }
  const certs = blocks.map((block) => new Uint8Array(new X509Certificate(block).raw));
  rootFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, certs });
  return certs;
}

export function attestationPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): AttestationPolicy {
  const rootsFile = (env.ABUSE_ATTESTATION_ROOTS_FILE ?? '').trim();
  return {
    allowedFormats: listFromEnv(env.ABUSE_ATTESTATION_FORMATS, [...HARDWARE_ATTESTATION_FORMATS]),
    requireVerifiedChain: env.ABUSE_ATTESTATION_ALLOW_UNVERIFIED_CHAIN !== 'on',
    trustedAttestationRoots: listFromEnv(env.ABUSE_ATTESTATION_ROOTS, []),
    trustedAttestationRootCerts: rootsFile ? loadAttestationRootCerts(rootsFile) : [],
    requireTpmAikEku: env.ABUSE_ATTESTATION_ALLOW_NO_AIK_EKU !== 'on',
    allowSelfAttestation: env.ABUSE_ATTESTATION_ALLOW_SELF === 'on',
    allowNoneAttestation: env.ABUSE_ATTESTATION_ALLOW_NONE === 'on',
    blockedAaguids: listFromEnv(env.ABUSE_ATTESTATION_BLOCKED_AAGUIDS, []),
    requireUserVerification: env.ABUSE_ATTESTATION_ALLOW_NO_UV !== 'on',
    requireSingleDevice: env.ABUSE_ATTESTATION_ALLOW_SYNCED !== 'on',
  };
}

export interface AttestationEvidence {
  fmt: string;
  aaguid: string;
  credentialDeviceType: string;
  userVerified: boolean;
  hasCertificateChain: boolean;
  certificateChain: AttestationChainEvidence | null;
}

export interface AttestationVerdict {
  accepted: boolean;
  tier: AttestationTier;
  reason?: string;
}

export function classifyAttestationTier(evidence: Pick<AttestationEvidence, 'fmt' | 'hasCertificateChain'>): AttestationTier {
  if (evidence.fmt === 'none') return 'none';
  if (evidence.hasCertificateChain) return 'hardware';
  return 'self';
}

export function evaluateAttestationPolicy(
  evidence: AttestationEvidence,
  policy: AttestationPolicy = DEFAULT_ATTESTATION_POLICY
): AttestationVerdict {
  const tier = classifyAttestationTier(evidence);

  if (tier === 'none' && !policy.allowNoneAttestation) {
    return { accepted: false, tier, reason: 'NOT_HARDWARE_ATTESTATION' };
  }
  if (!policy.allowedFormats.includes(evidence.fmt.toLowerCase())) {
    return { accepted: false, tier, reason: 'ATTESTATION_FORMAT_NOT_ALLOWED' };
  }
  if (tier === 'self' && !policy.allowSelfAttestation) {
    return { accepted: false, tier, reason: 'SELF_ATTESTATION_NOT_ALLOWED' };
  }
  if (tier === 'hardware' && policy.requireVerifiedChain) {
    if (!evidence.certificateChain) {
      return { accepted: false, tier, reason: 'ATTESTATION_CHAIN_UNPARSEABLE' };
    }
    if (evidence.certificateChain.failures.length > 0) {
      return { accepted: false, tier, reason: evidence.certificateChain.failures[0] };
    }
  }
  if (
    policy.requireTpmAikEku &&
    evidence.fmt.toLowerCase() === 'tpm' &&
    !(evidence.certificateChain?.leafExtendedKeyUsage ?? []).includes(TPM_AIK_EKU_OID)
  ) {
    return { accepted: false, tier, reason: 'TPM_AIK_EKU_MISSING' };
  }
  if (evidence.aaguid && policy.blockedAaguids.includes(evidence.aaguid.toLowerCase())) {
    return { accepted: false, tier, reason: 'AAGUID_BLOCKED' };
  }
  if (policy.requireUserVerification && !evidence.userVerified) {
    return { accepted: false, tier, reason: 'USER_VERIFICATION_REQUIRED' };
  }
  if (policy.requireSingleDevice && evidence.credentialDeviceType !== 'singleDevice') {
    return { accepted: false, tier, reason: 'SYNCED_AUTHENTICATOR_NOT_ALLOWED' };
  }
  return { accepted: true, tier };
}

export function attestationChainDers(attestationObject: Uint8Array<ArrayBuffer>): Uint8Array[] | null {
  try {
    const decoded = decodeAttestationObject(attestationObject) as Map<string, unknown>;
    const attStmt = decoded.get('attStmt') as Map<string, unknown> | undefined;
    if (!attStmt || typeof attStmt.get !== 'function') return null;
    const x5c = attStmt.get('x5c');
    if (!Array.isArray(x5c) || x5c.length === 0) return null;
    const ders = x5c.map((entry) =>
      entry instanceof Uint8Array ? entry : Buffer.isBuffer(entry) ? new Uint8Array(entry) : null
    );
    if (ders.some((der) => der === null)) return null;
    return ders as Uint8Array[];
  } catch {
    return null;
  }
}

export function hasCertificateChain(attestationObject: Uint8Array<ArrayBuffer>): boolean {
  const ders = attestationChainDers(attestationObject);
  return ders !== null && ders.length > 0;
}

export interface AttestationChainEvidence {
  length: number;
  linked: boolean;
  topSelfSigned: boolean;
  withinValidity: boolean;
  topFingerprint: string | null;
  pinnedRootMatch: boolean | null;
  anchoredBy: 'self-signed' | 'pinned-root' | null;
  leafExtendedKeyUsage: string[];
  failures: string[];
}

const normalizeFingerprint = (value: string): string => value.trim().toUpperCase();

export function verifyAttestationChain(
  chainDers: Uint8Array[],
  options: {
    now?: Date;
    trustedRootFingerprints?: string[];
    trustedRootCerts?: Uint8Array[];
  } = {}
): AttestationChainEvidence {
  const now = options.now ?? new Date();
  const trusted = (options.trustedRootFingerprints ?? []).map(normalizeFingerprint);
  const failures: string[] = [];

  let certificates: X509Certificate[];
  try {
    certificates = chainDers.map((der) => new X509Certificate(Buffer.from(der)));
  } catch {
    return {
      length: chainDers.length,
      linked: false,
      topSelfSigned: false,
      withinValidity: false,
      topFingerprint: null,
      pinnedRootMatch: null,
      anchoredBy: null,
      leafExtendedKeyUsage: [],
      failures: ['CHAIN_UNPARSEABLE'],
    };
  }

  const pinnedCerts: X509Certificate[] = [];
  for (const der of options.trustedRootCerts ?? []) {
    try {
      pinnedCerts.push(new X509Certificate(Buffer.from(der)));
    } catch {
      failures.push('PINNED_ROOT_UNPARSEABLE');
    }
  }
  const hasPins = trusted.length > 0 || pinnedCerts.length > 0;

  const withinValidity = certificates.every((cert) => {
    const from = cert.validFromDate.getTime();
    const to = cert.validToDate.getTime();
    if (now.getTime() < from) {
      failures.push('CERTIFICATE_NOT_YET_VALID');
      return false;
    }
    if (now.getTime() > to) {
      failures.push('CERTIFICATE_EXPIRED');
      return false;
    }
    return true;
  });

  const leaf = certificates[0]!;
  if (leaf.ca) failures.push('LEAF_IS_CA');

  let linked = true;
  for (let index = 0; index < certificates.length - 1; index += 1) {
    const subject = certificates[index]!;
    const issuer = certificates[index + 1]!;
    if (!subject.checkIssued(issuer) || !subject.verify(issuer.publicKey)) {
      linked = false;
      failures.push('CHAIN_NOT_LINKED');
      break;
    }
  }

  const top = certificates[certificates.length - 1]!;
  let topSelfSigned: boolean;
  try {
    topSelfSigned = top.verify(top.publicKey);
  } catch {
    topSelfSigned = false;
  }
  const topFingerprint = top.fingerprint256;
  const topFingerprintNormalized = normalizeFingerprint(topFingerprint);

  const exactPin =
    hasPins &&
    (trusted.includes(topFingerprintNormalized) ||
      pinnedCerts.some((pinned) => Buffer.from(pinned.raw).equals(Buffer.from(top.raw))));
  const issuedByPinnedRoot = pinnedCerts.some(
    (pinned) => pinned.ca && top.checkIssued(pinned) && top.verify(pinned.publicKey)
  );
  const anchoredBy: 'self-signed' | 'pinned-root' | null =
    exactPin || issuedByPinnedRoot
      ? 'pinned-root'
      : topSelfSigned && !hasPins && certificates.length >= 2
        ? 'self-signed'
        : null;

  if (certificates.length < 2 && anchoredBy === null) failures.push('CHAIN_TOO_SHORT');
  if (anchoredBy === null) {
    failures.push(hasPins ? 'ROOT_NOT_TRUSTED' : 'TOP_NOT_SELF_SIGNED');
  }

  return {
    length: certificates.length,
    linked,
    topSelfSigned,
    withinValidity,
    topFingerprint,
    pinnedRootMatch: hasPins ? anchoredBy === 'pinned-root' : null,
    anchoredBy,
    leafExtendedKeyUsage: leaf.toLegacyObject().ext_key_usage ?? [],
    failures,
  };
}

// Metric reason codes stay ≤21 chars, or the label guard silently drops them.
export const ATTESTATION_REASON_CODES: Readonly<Record<string, string>> = {
  NOT_HARDWARE_ATTESTATION: 'not_hardware',
  ATTESTATION_FORMAT_NOT_ALLOWED: 'format_not_allowed',
  SELF_ATTESTATION_NOT_ALLOWED: 'self_not_allowed',
  ATTESTATION_CHAIN_UNPARSEABLE: 'chain_unparseable',
  CHAIN_UNPARSEABLE: 'chain_unparseable',
  CHAIN_TOO_SHORT: 'chain_too_short',
  CHAIN_NOT_LINKED: 'chain_not_linked',
  CERTIFICATE_EXPIRED: 'certificate_expired',
  CERTIFICATE_NOT_YET_VALID: 'cert_not_yet_valid',
  LEAF_IS_CA: 'leaf_is_ca',
  TOP_NOT_SELF_SIGNED: 'top_not_self_signed',
  ROOT_NOT_TRUSTED: 'root_not_trusted',
  PINNED_ROOT_UNPARSEABLE: 'pinned_unreadable',
  TPM_AIK_EKU_MISSING: 'tpm_aik_eku_missing',
  AAGUID_BLOCKED: 'aaguid_blocked',
  USER_VERIFICATION_REQUIRED: 'user_verification',
  SYNCED_AUTHENTICATOR_NOT_ALLOWED: 'synced_authenticator',
  ATTESTATION_REJECTED: 'rejected_generic',
};

export function attestationReasonCode(reason: string | undefined): string {
  if (typeof reason !== 'string' || reason.length === 0) return 'unmapped';
  return ATTESTATION_REASON_CODES[reason] ?? 'unmapped';
}

export interface VerifiedAttestation {
  verified: boolean;
  tier: AttestationTier;
  reason?: string;
  aaguid: string | null;
  credentialId: string | null;
  credentialPublicKey: Uint8Array<ArrayBuffer> | null;
  counter: number;
  credentialDeviceType: string | null;
  credentialBackedUp: boolean;
}

const REJECTED: VerifiedAttestation = {
  verified: false,
  tier: 'unsupported',
  reason: 'ATTESTATION_REJECTED',
  aaguid: null,
  credentialId: null,
  credentialPublicKey: null,
  counter: 0,
  credentialDeviceType: null,
  credentialBackedUp: false,
};

export async function verifyNewAccountAttestation(input: {
  response: unknown;
  expectedChallenge: string;
  expectedOrigin: string | string[];
  expectedRPID: string | string[];
  policy?: AttestationPolicy;
}): Promise<VerifiedAttestation> {
  const policy = input.policy ?? DEFAULT_ATTESTATION_POLICY;

  const verification = await verifyRegistrationResponse({
    response: input.response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: input.expectedOrigin,
    expectedRPID: input.expectedRPID,
    requireUserPresence: true,
    requireUserVerification: policy.requireUserVerification,
  });

  if (!verification.verified || !verification.registrationInfo) {
    return REJECTED;
  }

  const info = verification.registrationInfo;
  const chainDers = attestationChainDers(info.attestationObject);
  const evidence: AttestationEvidence = {
    fmt: info.fmt,
    aaguid: info.aaguid,
    credentialDeviceType: info.credentialDeviceType,
    userVerified: info.userVerified,
    hasCertificateChain: chainDers !== null && chainDers.length > 0,
    certificateChain:
      chainDers && chainDers.length > 0
        ? verifyAttestationChain(chainDers, {
            trustedRootFingerprints: policy.trustedAttestationRoots,
            trustedRootCerts: policy.trustedAttestationRootCerts,
          })
        : null,
  };
  const verdict = evaluateAttestationPolicy(evidence, policy);

  return {
    verified: verdict.accepted,
    tier: verdict.tier,
    reason: verdict.reason,
    aaguid: info.aaguid,
    credentialId: info.credential.id,
    credentialPublicKey: info.credential.publicKey,
    counter: info.credential.counter,
    credentialDeviceType: info.credentialDeviceType,
    credentialBackedUp: info.credentialBackedUp,
  };
}


export interface AttestationRedis {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  setEx(key: string, seconds: number, value: string): Promise<unknown>;
}

export const attestationChallengeKey = (challenge: string): string => `attestation:chal:${challenge}`;

const CONSUME_CHALLENGE_LUA = `
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('DEL', KEYS[1])
end
return v or false
`;

export async function storeAttestationChallenge(
  redis: AttestationRedis,
  challenge: string,
  ttlSeconds: number = ATTESTATION_CHALLENGE_TTL_SECONDS
): Promise<void> {
  await redis.setEx(attestationChallengeKey(challenge), ttlSeconds, '1');
}

export async function consumeAttestationChallenge(
  redis: AttestationRedis,
  challenge: string
): Promise<boolean> {
  if (typeof challenge !== 'string' || challenge.length === 0) return false;
  const stored = await redis.eval(CONSUME_CHALLENGE_LUA, {
    keys: [attestationChallengeKey(challenge)],
    arguments: [],
  });
  return stored !== null && stored !== undefined && stored !== false;
}
