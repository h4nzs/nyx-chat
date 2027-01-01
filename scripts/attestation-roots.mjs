#!/usr/bin/env node
// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Attestation root helper (no dependencies).
 *
 * Real device attestation (TPM/Windows Hello, Android Key Attestation, packed
 * YubiKey, `apple`) often sends an `x5c` with only the leaf + intermediate; the root
 * lives in the vendor trust store. The server needs the **root certificate**, not just
 * a fingerprint, to build a path (`ABUSE_ATTESTATION_ROOTS_FILE`).
 *
 * Commands:
 *   node scripts/attestation-roots.mjs inspect <cert.pem|cert.der> [...]
 *   node scripts/attestation-roots.mjs bundle --out ops/attestation/roots.pem \
 *     <cert.pem|cert.der> [...]
 *   node scripts/attestation-roots.mjs refresh [--out <pem>] [--meta <json>]
 *     [--sources mds,android,apple] [--mds-root <pem>] [--keep-expired] [--dry-run]
 *   node scripts/attestation-roots.mjs check [--bundle <pem>] [--meta <json>] [--strict]
 *
 * `inspect` prints the subject and SHA-256 fingerprint (the format
 * `ABUSE_ATTESTATION_ROOTS` uses). `bundle` normalises input into one PEM file,
 * removes fingerprint duplicates, and rejects non-CA certificates (an attestation root
 * must be `basicConstraints=CA:TRUE`).
 *
 * `refresh` downloads and VERIFIES each source, then writes the bundle + metadata
 * (429/5xx downloads are retried using `Retry-After`):
 *   - FIDO MDS (https://mds.fidoalliance.org/): a JWT blob. The JWS signature is
 *     checked with the leaf `x5c` public key, every chain link is verified, the leaf
 *     must be `CN=mds.fidoalliance.org`, and the chain fingerprints are recorded in
 *     metadata as a TOFU pin — a change on the next refresh is an error unless
 *     `--accept-new-mds-chain`. `--mds-root <pem>` closes that last gap with an
 *     operator-pinned anchor.
 *   - Android: https://android.googleapis.com/attestation/root (JSON array of PEM).
 *   - Apple: https://www.apple.com/certificateauthority/Apple_WebAuthn_Root_CA.pem
 * Filters applied (and recorded in metadata): CA only, still valid (unless
 * `--keep-expired`), dedup by SHA-256, and MDS entries with a compromise/revoked
 * status are DROPPED entirely (`REVOKED`, `ATTESTATION_KEY_COMPROMISE`, `USER_KEY_*`,
 * `USER_VERIFICATION_BYPASS`).
 *
 * `check` inspects an existing bundle: the MDS `nextUpdate` date in metadata, expired
 * or soon-to-expire roots, and whether the bundle still matches the metadata.
 * `--strict` turns every warning into exit code 2 (for cron); without it the exit code
 * stays 0 while the files are readable.
 *
 * No dependencies: JWS/chain verification uses `node:crypto`. This tool does NOT pick
 * root sources — it only refreshes a list that is already verified; who is worth
 * trusting stays the operator's decision. See ops/attestation/README.md for the full
 * flow and its security limits.
 */

import { X509Certificate, createHash, verify as verifySignature } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `Usage:
  node scripts/attestation-roots.mjs inspect <cert.pem|cert.der> [...]
  node scripts/attestation-roots.mjs bundle --out <output.pem> <cert.pem|cert.der> [...]
  node scripts/attestation-roots.mjs refresh [--out <pem>] [--meta <json>]
      [--sources mds,android,apple] [--mds-root <pem>] [--accept-new-mds-chain]
      [--keep-expired] [--dry-run]
  node scripts/attestation-roots.mjs check [--bundle <pem>] [--meta <json>] [--strict]`

const DEFAULT_BUNDLE = resolve(REPO_ROOT, 'ops/attestation/roots.pem')
const MDS_URL = 'https://mds.fidoalliance.org/'
const ANDROID_URL = 'https://android.googleapis.com/attestation/root'
const APPLE_URL = 'https://www.apple.com/certificateauthority/Apple_WebAuthn_Root_CA.pem'

/** MDS statuses that make EVERY root of that entry untrustworthy. */
const COMPROMISED_STATUSES = new Set([
  'REVOKED',
  'ATTESTATION_KEY_COMPROMISE',
  'USER_KEY_REMOTE_COMPROMISE',
  'USER_KEY_PHYSICAL_COMPROMISE',
  'USER_VERIFICATION_BYPASS'
])

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

/** Read one file into a certificate list (a PEM may hold several). */
function readCerts(path) {
  const raw = readFileSync(path)
  const text = raw.toString('utf8')
  const blocks = text.match(PEM_BLOCK)
  if (blocks && blocks.length > 0) {
    return blocks.map((block) => new X509Certificate(block))
  }
  try {
    return [new X509Certificate(raw)]
  } catch {
    throw new Error(`${path}: not a readable PEM/DER certificate`)
  }
}

const fingerprint = (cert) => cert.fingerprint256.trim().toUpperCase()

function collect(paths) {
  const byFingerprint = new Map()
  for (const path of paths) {
    for (const cert of readCerts(path)) {
      byFingerprint.set(fingerprint(cert), cert)
    }
  }
  if (byFingerprint.size === 0) throw new Error('no readable certificate')
  return [...byFingerprint.entries()]
}

function inspect(paths) {
  for (const [fp, cert] of collect(paths)) {
    console.log(`sha256: ${fp}`)
    console.log(`  subject: ${cert.subject.replace(/\n/g, ', ')}`)
    console.log(`  issuer:  ${cert.issuer.replace(/\n/g, ', ')}`)
    console.log(`  CA:      ${cert.ca}   valid: ${cert.validFrom} .. ${cert.validTo}`)
    if (!cert.ca) {
      console.warn('  ⚠️  not a CA — do not use as an attestation root')
    }
  }
}

function bundle(paths, out) {
  const entries = collect(paths)
  const nonCa = entries.filter(([, cert]) => !cert.ca)
  if (nonCa.length > 0) {
    for (const [fp, cert] of nonCa) {
      console.error(`❌ not a CA (basicConstraints): ${fp} — ${cert.subject.replace(/\n/g, ', ')}`)
    }
    throw new Error('attestation root must be a CA; fix the input list before writing the bundle')
  }
  const pem = entries.map(([, cert]) => cert.toString().trim()).join('\n') + '\n'
  writeFileSync(out, pem)
  console.log(`✅ ${entries.length} roots written to ${out}`)
  for (const [fp] of entries) console.log(`   ${fp}`)
}

// Filter shared by every source

/**
 * Filter candidate roots: CA only, still valid (unless `keepExpired`), dedup by
 * fingerprint. `source` is kept so metadata can say where each anchor came from.
 *
 * An expired root is DROPPED, not stored: it cannot verify new signatures, and keeping
 * it only makes the bundle look complete while it still fails when used.
 */
function filterRoots(candidates, { now, keepExpired }) {
  const kept = new Map()
  const dropped = { unparseable: 0, non_ca: 0, expired: 0, duplicate: 0 }
  for (const candidate of candidates) {
    let cert
    try {
      cert = candidate.cert ?? new X509Certificate(candidate.der)
    } catch {
      dropped.unparseable += 1
      continue
    }
    if (!cert.ca) {
      dropped.non_ca += 1
      continue
    }
    if (!keepExpired && new Date(cert.validTo) <= now) {
      dropped.expired += 1
      continue
    }
    const fp = fingerprint(cert)
    if (kept.has(fp)) {
      dropped.duplicate += 1
      continue
    }
    kept.set(fp, { cert, fp, source: candidate.source, aaguid: candidate.aaguid ?? null })
  }
  return { kept: [...kept.values()], dropped }
}

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')

/**
 * Extract PEM blocks from a vendor file that may wrap them as JSON (Android serves a
 * JSON array of PEM strings with literal `\n`). Unescaping first is much safer than
 * regex-matching escaped text: a half-escaped block passes the regex but
 * `X509Certificate` rejects it.
 */
function extractPemBlocks(raw) {
  return raw.replace(/\\r\\n|\\n|\\r/g, '\n').match(PEM_BLOCK) ?? []
}

function daysUntil(iso, now) {
  const target = new Date(iso)
  if (Number.isNaN(target.getTime())) return null
  return Math.floor((target.getTime() - now.getTime()) / 86_400_000)
}

// FIDO MDS: download, verify the JWS, verify the chain

/**
 * Download text with retries for 429/5xx.
 *
 * MDS answers 429 ("Too many requests") when called twice in quick succession. Without
 * retries a cron refresh could fail only because it collided with another operator, and
 * the bundle stays stale until the next week — the failure this tool exists to prevent.
 * `Retry-After` is honoured (capped at 120 s) so it does not collide again.
 *
 * 403/404 are not retried: those answers are final (URL changed / access denied), and
 * three attempts would only hide the cause.
 */
async function fetchText(url, { attempts = 3 } = {}) {
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': 'nyx-attestation-roots/1.0 (+https://github.com/h4nzs/nyx-chat)' },
      signal: AbortSignal.timeout(60_000)
    })
    if (response.ok) return response.text()

    const retryable = response.status === 429 || response.status >= 500
    const detail = `${url}: HTTP ${response.status} ${response.statusText}`.trim()
    if (!retryable || attempt === attempts) {
      throw new Error(detail)
    }
    const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10)
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter, 120) * 1000
        : 5_000 * attempt
    console.warn(
      `⚠️  ${detail} — retrying in ${Math.round(waitMs / 1000)}s (${attempt}/${attempts - 1}).`
    )
    lastError = detail
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }
  throw new Error(lastError ?? `${url}: download failed`)
}

const JWS_ALGORITHMS = {
  RS256: { algorithm: 'RSA-SHA256' },
  RS384: { algorithm: 'RSA-SHA384' },
  RS512: { algorithm: 'RSA-SHA512' },
  ES256: { algorithm: 'sha256', dsaEncoding: 'ieee-p1363' },
  ES384: { algorithm: 'sha384', dsaEncoding: 'ieee-p1363' }
}

/**
 * Verify the JWS signature and every `x5c` link.
 *
 * Checked:
 *   1. the JWS signature with the leaf public key (not with the leaf as a CA);
 *   2. each certificate is signed by the next one;
 *   3. the validity period of the whole chain;
 *   4. the leaf identity matches the source host (`CN=mds.fidoalliance.org`) — the
 *      domain TLS already protects during download.
 *
 * Anchor: with `pinnedRoot` the top certificate must be signed by that anchor. Without
 * it the top may stop at an intermediate (the real MDS chain stops at GlobalSign Root
 * R46, which is not in the `x5c`); in that case the caller relies on the TOFU pin from
 * metadata (`assertMdsChainContinuity`).
 */
function verifyJwsChain(jwt, { expectedHost, pinnedRoots, now }) {
  const parts = jwt.split('.')
  if (parts.length !== 3) throw new Error('MDS blob is not a three-part JWT')
  let header
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  } catch {
    throw new Error('cannot read the MDS JWT header')
  }
  if (!Array.isArray(header.x5c) || header.x5c.length === 0) {
    throw new Error('the MDS JWT header has no x5c — no chain to verify')
  }
  const algorithm = JWS_ALGORITHMS[header.alg]
  if (!algorithm) throw new Error(`unsupported MDS JWS algorithm: ${header.alg}`)

  const chain = header.x5c.map((b64) => new X509Certificate(Buffer.from(b64, 'base64')))
  const leaf = chain[0]
  if (leaf.ca) throw new Error('MDS JWT leaf marked CA:true — not a signing certificate')

  const signature = Buffer.from(parts[2], 'base64url')
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
  const signatureValid = verifySignature(
    algorithm.algorithm,
    signingInput,
    algorithm.dsaEncoding
      ? { key: leaf.publicKey, dsaEncoding: algorithm.dsaEncoding }
      : leaf.publicKey,
    signature
  )
  if (!signatureValid) throw new Error('the MDS JWS signature is NOT valid for the x5c leaf key')

  for (let i = 0; i < chain.length - 1; i += 1) {
    if (!chain[i].checkIssued(chain[i + 1])) {
      throw new Error(`MDS chain is broken: [${i}] was not issued by [${i + 1}]`)
    }
    if (!chain[i].verify(chain[i + 1].publicKey)) {
      throw new Error(`MDS chain signature is not valid: [${i}] by [${i + 1}]`)
    }
  }
  for (const cert of chain) {
    if (new Date(cert.validFrom) > now || new Date(cert.validTo) <= now) {
      throw new Error(
        `MDS chain certificate outside its validity window: ${cert.subject.replace(/\n/g, ', ')} (${cert.validTo})`
      )
    }
  }

  const expected = expectedHost.replace(/^www\./, '').toLowerCase()
  const subject = leaf.subject.replace(/\n/g, ', ')
  const commonName = /CN=([^,]+)/.exec(subject)?.[1]?.trim().toLowerCase() ?? ''
  if (commonName !== expected) {
    throw new Error(`MDS JWT leaf is not for ${expected} (CN=${commonName})`)
  }
  if (!/O=.*Fido Alliance/i.test(subject)) {
    throw new Error(`MDS JWT leaf was not issued to FIDO Alliance: ${subject}`)
  }

  // Optional anchor: when the operator pins a root, the chain MUST end there.
  if (pinnedRoots.length > 0) {
    const top = chain[chain.length - 1]
    const anchored = pinnedRoots.some(
      (root) =>
        fingerprint(root) === fingerprint(top) ||
        (top.checkIssued(root) && top.verify(root.publicKey))
    )
    if (!anchored) {
      throw new Error(
        `MDS chain does not end at the pinned root (top: ${top.subject.replace(/\n/g, ', ')}). Update --mds-root if GlobalSign really rotated the root.`
      )
    }
  }

  return { header, chain, chainFingerprints: chain.map((cert) => fingerprint(cert)) }
}

/**
 * TOFU pin of the MDS chain: the previous refresh recorded the chain fingerprints. A
 * chain that changes without explanation is exactly what must become visible (a forged
 * MDS certificate on the path, a proxy, or a vendor rotation), so the default is ERROR,
 * not silent acceptance.
 */
function assertMdsChainContinuity({ chainFingerprints, previousMeta, acceptNewChain }) {
  const previous =
    previousMeta?.mds?.chain?.map((entry) => entry.sha256?.toUpperCase()).filter(Boolean) ?? []
  if (previous.length === 0) {
    console.warn(
      '⚠️  MDS chain pin is not in the metadata yet: saving the current chain as a TOFU pin.'
    )
    console.warn(
      `   leaf: ${chainFingerprints[0]} — verify manually once, then save this metadata.`
    )
    return
  }
  if (previous.join(',') === chainFingerprints.join(',')) return
  if (acceptNewChain) {
    console.warn('⚠️  MDS chain CHANGED and was accepted via --accept-new-mds-chain:')
    console.warn(`   old: ${previous.join(' | ')}`)
    console.warn(`   new: ${chainFingerprints.join(' | ')}`)
    return
  }
  throw new Error(
    `MDS chain changed from the pin in the metadata (old: ${previous[0]}…, new: ${chainFingerprints[0]}…). Check by hand (mds.fidoalliance.org/root certificate) then repeat with --accept-new-mds-chain.`
  )
}

/** Root set per MDS entry, using the compromise-status filter. */
function mdsCandidates(payload) {
  const candidates = []
  const dropped = { compromised_entry: 0, no_roots: 0, status: {} }
  for (const entry of payload.entries ?? []) {
    const statuses = (entry.statusReports ?? []).map((report) => report.status)
    for (const status of statuses) dropped.status[status] = (dropped.status[status] ?? 0) + 1
    if (statuses.some((status) => COMPROMISED_STATUSES.has(status))) {
      dropped.compromised_entry += 1
      continue
    }
    const roots = entry.metadataStatement?.attestationRootCertificates ?? []
    if (roots.length === 0) {
      dropped.no_roots += 1
      continue
    }
    for (const b64 of roots) {
      candidates.push({ der: Buffer.from(b64, 'base64'), source: 'fido-mds', aaguid: entry.aaguid })
    }
  }
  return { candidates, dropped }
}

// refresh

/**
 * Options known per command. Unknown options are REJECTED, not ignored:
 * `check --file <bundle>` (a typo for `--bundle`) used to silently check the default
 * bundle and still exit 0 in cron — exactly the silent failure this tool prevents.
 */
const REFRESH_FLAGS = [
  'out',
  'meta',
  'sources',
  'mds-root',
  'mds-url',
  'mds-blob',
  'android-url',
  'android-file',
  'apple-url',
  'apple-file',
  'accept-new-mds-chain',
  'keep-expired',
  'dry-run'
]
const CHECK_FLAGS = ['bundle', 'meta', 'strict']
const BOOLEAN_FLAGS = new Set(['strict', 'accept-new-mds-chain', 'keep-expired', 'dry-run'])

function parseArgs(argv, allowed) {
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      if (allowed && !allowed.includes(key)) {
        throw new Error(
          `unknown option: --${key} (valid options: ${allowed.map((k) => `--${k}`).join(', ')})`
        )
      }
      if (BOOLEAN_FLAGS.has(key)) {
        opts[key] = true
        continue
      }
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`option --${key} requires a value`)
      }
      opts[key] = next
      i += 1
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return opts
}

function readOptional(path) {
  return path && existsSync(path) ? readFileSync(path, 'utf8') : null
}

async function refresh(argv) {
  const opts = parseArgs(argv, REFRESH_FLAGS)
  const now = new Date()
  const out = resolve(opts.out && typeof opts.out === 'string' ? opts.out : DEFAULT_BUNDLE)
  const metaPath = resolve(
    opts.meta && typeof opts.meta === 'string' ? opts.meta : `${out}.meta.json`
  )
  const sources = String(opts.sources ?? 'mds,android,apple')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const name of sources) {
    if (!['mds', 'android', 'apple'].includes(name)) throw new Error(`unknown source: ${name}`)
  }
  const keepExpired = opts['keep-expired'] === true
  const previousMeta = (() => {
    const raw = readOptional(metaPath)
    if (!raw) return null
    try {
      return JSON.parse(raw)
    } catch {
      console.warn(
        `⚠️  old metadata is not readable as JSON: ${metaPath} — the MDS chain pin is treated as absent.`
      )
      return null
    }
  })()

  const candidates = []
  const sourceReports = []
  let mdsMeta = null

  if (sources.includes('mds')) {
    const url = typeof opts['mds-url'] === 'string' ? opts['mds-url'] : MDS_URL
    const blobFile = typeof opts['mds-blob'] === 'string' ? opts['mds-blob'] : null
    const jwt = blobFile ? readFileSync(blobFile, 'utf8').trim() : (await fetchText(url)).trim()
    const pinnedRoots = typeof opts['mds-root'] === 'string' ? readCerts(opts['mds-root']) : []
    const expectedHost = new URL(url).hostname
    const { header, chain, chainFingerprints } = verifyJwsChain(jwt, {
      expectedHost,
      pinnedRoots,
      now
    })
    assertMdsChainContinuity({
      chainFingerprints,
      previousMeta,
      acceptNewChain: opts['accept-new-mds-chain'] === true
    })

    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'))
    const { candidates: mdsRoots, dropped: entryDrops } = mdsCandidates(payload)
    const filtered = filterRoots(mdsRoots, { now, keepExpired })
    candidates.push(...filtered.kept)
    sourceReports.push({
      name: 'fido-mds',
      url: blobFile ? `file:${blobFile}` : url,
      entries: (payload.entries ?? []).length,
      candidates: mdsRoots.length,
      kept: filtered.kept.length,
      dropped: { ...entryDrops, ...filtered.dropped },
      nextUpdate: payload.nextUpdate ?? null,
      serialNo: payload.no ?? null
    })
    console.log(`✅ MDS ${blobFile ? blobFile : url}`)
    console.log(
      `   JWS ${header.alg} valid · ${chain.length}-certificate chain · nextUpdate ${payload.nextUpdate ?? '?'} · entries ${(payload.entries ?? []).length}`
    )
    console.log(
      `   candidates ${mdsRoots.length} → kept ${filtered.kept.length} (not CA ${filtered.dropped.non_ca}, expired ${filtered.dropped.expired}, duplicate ${filtered.dropped.duplicate}, compromised entries ${entryDrops.compromised_entry})`
    )

    mdsMeta = {
      url: blobFile ? `file:${blobFile}` : url,
      no: payload.no ?? null,
      nextUpdate: payload.nextUpdate ?? null,
      blobSha256: sha256Hex(jwt),
      rootPinned: pinnedRoots.length > 0,
      chain: chain.map((cert) => ({
        sha256: fingerprint(cert),
        subject: cert.subject.replace(/\n/g, ', '),
        validTo: new Date(cert.validTo).toISOString()
      }))
    }
  }

  if (sources.includes('android')) {
    const url = typeof opts['android-url'] === 'string' ? opts['android-url'] : ANDROID_URL
    const file = typeof opts['android-file'] === 'string' ? opts['android-file'] : null
    const raw = file ? readFileSync(file, 'utf8') : await fetchText(url)
    const blocks = extractPemBlocks(raw)
    const filtered = filterRoots(
      blocks.map((pem) => ({ der: Buffer.from(pem), source: 'android' })),
      { now, keepExpired }
    )
    candidates.push(...filtered.kept)
    sourceReports.push({
      name: 'android',
      url: file ? `file:${file}` : url,
      candidates: blocks.length,
      kept: filtered.kept.length,
      dropped: filtered.dropped
    })
    console.log(
      `✅ Android ${file ? file : url}: candidates ${blocks.length} → kept ${filtered.kept.length}`
    )
  }

  if (sources.includes('apple')) {
    const url = typeof opts['apple-url'] === 'string' ? opts['apple-url'] : APPLE_URL
    const file = typeof opts['apple-file'] === 'string' ? opts['apple-file'] : null
    const raw = file ? readFileSync(file, 'utf8') : await fetchText(url)
    const blocks = extractPemBlocks(raw)
    const filtered = filterRoots(
      blocks.map((pem) => ({ der: Buffer.from(pem), source: 'apple-webauthn' })),
      { now, keepExpired }
    )
    candidates.push(...filtered.kept)
    sourceReports.push({
      name: 'apple-webauthn',
      url: file ? `file:${file}` : url,
      candidates: blocks.length,
      kept: filtered.kept.length,
      dropped: filtered.dropped
    })
    console.log(
      `✅ Apple ${file ? file : url}: candidates ${blocks.length} → kept ${filtered.kept.length}`
    )
  }

  // Deduplicate across sources; the same root often appears both in MDS and in a
  // vendored file.
  const finalMap = new Map()
  let crossSourceDuplicates = 0
  for (const entry of candidates) {
    if (finalMap.has(entry.fp)) {
      crossSourceDuplicates += 1
      continue
    }
    finalMap.set(entry.fp, entry)
  }
  const finalRoots = [...finalMap.values()].sort((a, b) => a.fp.localeCompare(b.fp))
  if (finalRoots.length === 0) throw new Error('no root passed the filter — bundle not written')

  const pem = finalRoots.map((entry) => entry.cert.toString().trim()).join('\n') + '\n'
  const expiredKept = finalRoots.filter((entry) => new Date(entry.cert.validTo) <= now)
  const nextUpdate = sourceReports.find((report) => report.name === 'fido-mds')?.nextUpdate ?? null

  const meta = {
    schema: 'nyx-attestation-roots/1',
    generatedAt: now.toISOString(),
    bundle: { path: out, sha256: sha256Hex(pem), certs: finalRoots.length },
    nextUpdate,
    mds: mdsMeta ?? null,
    sources: sourceReports,
    duplicatesAcrossSources: crossSourceDuplicates,
    certs: finalRoots.map((entry) => ({
      sha256: entry.fp,
      subject: entry.cert.subject.replace(/\n/g, ', '),
      validTo: new Date(entry.cert.validTo).toISOString(),
      source: entry.source,
      aaguid: entry.aaguid
    })),
    warnings: []
  }

  if (nextUpdate && daysUntil(nextUpdate, now) !== null && daysUntil(nextUpdate, now) < 0) {
    meta.warnings.push(
      `MDS nextUpdate has passed (${nextUpdate}); the root list may be incomplete.`
    )
  }
  if (expiredKept.length > 0) {
    meta.warnings.push(
      `${expiredKept.length} expired roots kept because of --keep-expired; those certificates cannot verify new signatures.`
    )
  }
  if (crossSourceDuplicates > 0) {
    meta.warnings.push(`${crossSourceDuplicates} duplicate roots across sources dropped.`)
  }

  if (opts['dry-run'] === true) {
    console.log(
      `🧪 --dry-run: ${finalRoots.length} roots would be written to ${out} (no file changed)`
    )
  } else {
    writeFileSync(out, pem)
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')
    console.log(`✅ ${finalRoots.length} roots written to ${out}`)
    console.log(`   metadata: ${metaPath}`)
  }
  if (nextUpdate) {
    const days = daysUntil(nextUpdate, now)
    console.log(
      days === null
        ? `   nextUpdate MDS: ${nextUpdate}`
        : `   nextUpdate MDS: ${nextUpdate} (${days >= 0 ? `${days} days left` : `${Math.abs(days)} days OVERDUE`})`
    )
  }
  for (const warning of meta.warnings) console.warn(`⚠️  ${warning}`)
  return 0
}

// check

function check(argv) {
  const opts = parseArgs(argv, CHECK_FLAGS)
  const bundlePath = resolve(
    opts.bundle && typeof opts.bundle === 'string' ? opts.bundle : DEFAULT_BUNDLE
  )
  const metaPath = resolve(
    opts.meta && typeof opts.meta === 'string' ? opts.meta : `${bundlePath}.meta.json`
  )
  const now = new Date()
  const warnings = []
  const errors = []

  if (!existsSync(bundlePath)) {
    console.error(`❌ bundle is missing: ${bundlePath}`)
    return 1
  }
  const pem = readFileSync(bundlePath, 'utf8')
  const blocks = pem.match(PEM_BLOCK) ?? []
  if (blocks.length === 0) {
    console.error(`❌ bundle contains no PEM certificates: ${bundlePath}`)
    return 1
  }
  const certs = blocks.map((block) => new X509Certificate(block))
  const expired = certs.filter((cert) => new Date(cert.validTo) <= now)
  const expiringSoon = certs.filter((cert) => {
    const days = (new Date(cert.validTo).getTime() - now.getTime()) / 86_400_000
    return days > 0 && days <= 30
  })
  const nonCa = certs.filter((cert) => !cert.ca)

  console.log(`📦 ${bundlePath}`)
  console.log(`   ${certs.length} root · mtime ${statSync(bundlePath).mtime.toISOString()}`)
  if (nonCa.length > 0)
    warnings.push(`${nonCa.length} entries are not CAs (basicConstraints) — cannot build a path.`)

  let meta = null
  const rawMeta = readOptional(metaPath)
  if (!rawMeta) {
    warnings.push(
      `metadata is missing (${metaPath}): the MDS nextUpdate date cannot be checked. Run \`node scripts/attestation-roots.mjs refresh\`.`
    )
  } else {
    try {
      meta = JSON.parse(rawMeta)
    } catch {
      warnings.push(`metadata is not readable as JSON: ${metaPath}`)
    }
  }

  if (meta) {
    const recorded = meta.bundle?.sha256
    if (recorded && recorded !== sha256Hex(pem)) {
      warnings.push(
        'the bundle differs from what the metadata recorded (replaced by hand/edited): the nextUpdate and MDS chain pin in the metadata do NOT describe this bundle.'
      )
    }
    if (meta.nextUpdate) {
      const days = daysUntil(meta.nextUpdate, now)
      if (days === null) {
        warnings.push(`MDS nextUpdate in the metadata is not readable: ${meta.nextUpdate}`)
      } else if (days < 0) {
        warnings.push(
          `the bundle passed the MDS nextUpdate (${meta.nextUpdate}, ${Math.abs(days)} days ago): refresh with \`refresh\`; new devices may be rejected with reason=root_not_trusted.`
        )
      } else {
        console.log(`   nextUpdate MDS: ${meta.nextUpdate} (${days} days left)`)
      }
    } else {
      warnings.push(
        'the metadata has no MDS nextUpdate — the refresh source is not MDS or the refresh ran without the MDS source.'
      )
    }
  }

  if (expired.length > 0) {
    warnings.push(
      `${expired.length} roots are already expired (e.g. ${expired[0].subject.replace(/\n/g, ', ')} — ${expired[0].validTo}).`
    )
  }
  if (expiringSoon.length > 0) {
    warnings.push(
      `${expiringSoon.length} roots expire within 30 days (earliest ${expiringSoon[0].validTo}).`
    )
  }

  if (warnings.length === 0) {
    console.log('✅ bundle is healthy: metadata present, nextUpdate not passed, no expired root.')
    return 0
  }
  for (const warning of warnings) console.warn(`⚠️  ${warning}`)
  return opts.strict === true ? 2 : 0
}

// CLI

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'inspect' && rest.length > 0) {
    inspect(rest)
    return 0
  }
  if (command === 'bundle') {
    const outIndex = rest.indexOf('--out')
    const out = outIndex >= 0 ? rest[outIndex + 1] : undefined
    const inputs = rest.filter((_, index) => index !== outIndex && index !== outIndex + 1)
    if (!out || inputs.length === 0) {
      console.error(USAGE)
      return 2
    }
    bundle(inputs, out)
    return 0
  }
  if (command === 'refresh') return refresh(rest)
  if (command === 'check') return check(rest)
  console.error(USAGE)
  return 2
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((error) => {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
