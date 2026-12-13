// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

import {
  DERIVED_TIME_MODELS,
  TEMPORAL_BUCKETS,
  TEMPORAL_EXCEPTIONS,
} from '../lib/temporalBuckets.js';

export interface CopySection {
  table: string;
  columns: string[];
  rows: string[][];
}

export interface DumpAuditContext {
  userIds?: string[];
  messageIds?: string[];
  deviceNames?: string[];
  pushEndpoints?: string[];
}

export interface AuditFinding {
  rule: string;
  ok: boolean;
  detail: string;
}

const IDENTITY_TARGETS: ReadonlyArray<{
  table: string;
  column: string;
  secrets: keyof DumpAuditContext;
  label: string;
}> = [
  { table: 'ReceiptBatch', column: 'readerTag', secrets: 'userIds', label: 'receipt batch (per-conversation tag)' },
  { table: 'UserHiddenConversation', column: 'userId', secrets: 'userIds', label: 'membership (sealed routing identity)' },
  { table: 'Message', column: 'senderId', secrets: 'userIds', label: 'sender (NULL in 1:1 / group pseudonym v2)' },
  { table: 'Story', column: 'authorTag', secrets: 'userIds', label: 'story author (sealed)' },
  { table: 'BlockedUser', column: 'blockerTag', secrets: 'userIds', label: 'block edge (sealed)' },
  { table: 'BlockedUser', column: 'blockedTag', secrets: 'userIds', label: 'block edge (sealed)' },
  { table: 'Device', column: 'nameSealed', secrets: 'deviceNames', label: 'label device (ter-seal)' },
  { table: 'Device', column: 'installationTag', secrets: 'deviceNames', label: 'anchor instalasi (tag HMAC)' },
  { table: 'PushSubscription', column: 'endpointSealed', secrets: 'pushEndpoints', label: 'endpoint push (ter-seal)' },
  // Column names must be DB (@map) names: Prisma field names make the reply-edge check vacuous.
  { table: 'Message', column: 'replied_to_id', secrets: 'messageIds', label: 'reply edge (ter-seal)' },
];

const HEX64_RE = /^[a-f0-9]{64}$/;

function unquote(identifier: string): string {
  const trimmed = identifier.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

export function parseCopySections(dump: string): CopySection[] {
  const sections: CopySection[] = [];
  // Anchor the \\. terminator to ^, or the body swallows the next table and that table escapes audit.
  const copyRe = /^COPY\s+(?:[^\s()]+\.)?"?([\w]+)"?\s*\(([^)]*)\)\s+FROM stdin;\r?\n([\s\S]*?)^\\\.[ \t]*\r?$/gm;
  let match: RegExpExecArray | null;
  while ((match = copyRe.exec(dump)) !== null) {
    const table = match[1]!;
    const columns = match[2]!.split(',').map(unquote);
    const body = match[3]!.replace(/\r?\n$/, '');
    const rows = body.length === 0
      ? []
      : body.split('\n').map((line) => line.split('\t').map(unescapePgValue));
    sections.push({ table, columns, rows });
  }
  return sections;
}

export function unescapePgValue(value: string): string {
  if (value === '\\N') return '\0NULL\0';
  return value
    .replace(/\\\\/g, '\\')
    .replace(/\\t/g, '\t')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r');
}

export function columnValues(sections: CopySection[], table: string, column: string): string[] {
  const values: string[] = [];
  for (const section of sections) {
    if (section.table !== table) continue;
    const index = section.columns.indexOf(column);
    if (index === -1) continue;
    for (const row of section.rows) {
      const value = row[index];
      if (typeof value === 'string' && value !== '\0NULL\0') values.push(value);
    }
  }
  return values;
}

// Guard against a vacuous pass: a missing column means the audit is looking at the wrong shape.
export function hasColumn(sections: CopySection[], table: string, column: string): boolean {
  return sections.some((section) => section.table === table && section.columns.includes(column));
}

export function leakedSecrets(
  sections: CopySection[],
  table: string,
  column: string,
  secrets: string[]
): string[] {
  if (secrets.length === 0) return [];
  const secretSet = new Set(secrets);
  return columnValues(sections, table, column).filter((value) => secretSet.has(value));
}

// A tag must appear under exactly one conversation; two would link members across them.
const CONVERSATION_SCOPED_TAGS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'UserHiddenConversation', column: 'readerTag' },
  { table: 'ReceiptBatch', column: 'readerTag' },
  { table: 'GroupMailboxItem', column: 'tag' },
  { table: 'Message', column: 'senderId' },
];

// A missing column is unverifiable, not a pass.
export function auditCrossConversationTags(dump: string): AuditFinding[] {
  const sections = parseCopySections(dump);
  const findings: AuditFinding[] = [];

  for (const { table, column } of CONVERSATION_SCOPED_TAGS) {
    if (!hasColumn(sections, table, column)) {
      findings.push({
        rule: `${table}.${column}-scoped`,
        ok: false,
        detail: `${table}.${column}: column missing from the dump - cannot verify conversation scoping`,
      });
      continue;
    }
    if (!hasColumn(sections, table, 'conversationId')) {
      findings.push({
        rule: `${table}.${column}-scoped`,
        ok: false,
        detail: `${table}.conversationId: column missing from the dump - cannot verify conversation scoping`,
      });
      continue;
    }

    const conversationsByTag = new Map<string, Set<string>>();
    for (const section of sections) {
      if (section.table !== table) continue;
      const tagIndex = section.columns.indexOf(column);
      const conversationIndex = section.columns.indexOf('conversationId');
      for (const row of section.rows) {
        const tag = row[tagIndex];
        const conversationId = row[conversationIndex];
        if (typeof tag !== 'string' || tag === '\0NULL\0') continue;
        if (typeof conversationId !== 'string' || conversationId === '\0NULL\0') continue;
        const conversations = conversationsByTag.get(tag) ?? new Set<string>();
        conversations.add(conversationId);
        conversationsByTag.set(tag, conversations);
      }
    }

    // Report counts, not values: this output lands in CI logs.
    const linked = [...conversationsByTag.values()].filter((conversations) => conversations.size > 1).length;
    findings.push({
      rule: `${table}.${column}-scoped`,
      ok: linked === 0,
      detail:
        linked === 0
          ? `${table}.${column}: ${conversationsByTag.size} tag values, each scoped to one conversation`
          : `${table}.${column}: ${linked} tag value(s) appear in more than one conversation`,
    });
  }

  return findings;
}

export function auditDumpForIdentityLeaks(dump: string, ctx: DumpAuditContext): AuditFinding[] {
  const sections = parseCopySections(dump);
  const findings: AuditFinding[] = [];

  if (sections.length === 0) {
    findings.push({
      rule: 'dump-parseable',
      ok: false,
      detail: 'tidak ada section COPY yang terbaca — dump kosong atau format tabel (`pg_dump --table`) tidak cocok',
    });
    return findings;
  }

  for (const target of IDENTITY_TARGETS) {
    if (!hasColumn(sections, target.table, target.column)) {
      findings.push({
        rule: `${target.table}.${target.column}`,
        ok: false,
        detail: `${target.label}: kolom ${target.table}.${target.column} tidak ada di dump — TIDAK BISA diverifikasi (nama kolom/format dump berubah?)`,
      });
      continue;
    }
    const secrets = ctx[target.secrets] ?? [];
    const leaks = leakedSecrets(sections, target.table, target.column, secrets);
    findings.push({
      rule: `${target.table}.${target.column}`,
      ok: leaks.length === 0,
      detail:
        leaks.length === 0
          ? `${target.label}: tidak ada nilai rahasia (${secrets.length} nilai dicek)`
          : `${target.label}: ${leaks.length} identitas BOCOR apa adanya di dump`,
    });
  }

  // Authority secrets must be 64-hex SHA-256; no plaintext rows exist.
  for (const [table, column] of [
    ['GroupState', 'authSecret'],
    ['Message', 'deleteSecret'],
  ] as const) {
    if (!hasColumn(sections, table, column)) {
      findings.push({
        rule: `${table}.${column}-hashed`,
        ok: false,
        detail: `${table}.${column}: kolom tidak ada di dump — TIDAK BISA diverifikasi`,
      });
      continue;
    }
    const values = columnValues(sections, table, column);
    const notHashed = values.filter((v) => !HEX64_RE.test(v));
    findings.push({
      rule: `${table}.${column}-hashed`,
      ok: notHashed.length === 0,
      detail:
        notHashed.length === 0
          ? `${table}.${column}: ${values.length} nilai, semua hash (atau kosong)`
          : `${table}.${column}: ${notHashed.length}/${values.length} nilai bukan hash SHA-256`,
    });
  }

  return findings;
}

const DUMP_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([+-])(\d{2})(?::?(\d{2}))?|Z)?$/;

export function parseDumpTimestamp(value: string): number | null {
  const trimmed = value.trim();
  const match = DUMP_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const fraction = (match[7] ?? '0').padEnd(3, '0').slice(0, 3);
  let epoch = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(fraction)
  );
  if (match[8]) {
    const offsetMs = (Number(match[9]) * 60 + Number(match[10] ?? '0')) * 60_000;
    epoch -= (match[8] === '-' ? -1 : 1) * offsetMs;
  }
  return epoch;
}

export function auditTemporalBuckets(sections: CopySection[], now: Date = new Date()): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const tables = new Set(sections.map((section) => section.table));

  for (const [model, fields] of Object.entries(TEMPORAL_BUCKETS)) {
    if (!tables.has(model)) continue;
    const exceptions = TEMPORAL_EXCEPTIONS[model] ?? {};
    for (const { field, bucketMs } of fields) {
      const rule = `${model}.${field}`;
      if (exceptions[field]) {
        findings.push({ rule: `${rule}-bucket`, ok: true, detail: `pengecualian tercatat: ${exceptions[field]}` });
        continue;
      }
      if (!hasColumn(sections, model, field)) {
        findings.push({
          rule: `${rule}-bucket`,
          ok: false,
          detail: `kolom ${model}.${field} tidak ada di dump — TIDAK BISA diverifikasi`,
        });
        continue;
      }
      const values = columnValues(sections, model, field);
      const unparsed = values.filter((value) => parseDumpTimestamp(value) === null);
      const misaligned = values.filter((value) => {
        const epoch = parseDumpTimestamp(value);
        return epoch !== null && epoch % bucketMs !== 0;
      });
      if (unparsed.length > 0) {
        findings.push({
          rule: `${rule}-bucket`,
          ok: false,
          detail: `${unparsed.length}/${values.length} nilai timestamp tidak terbaca: ${unparsed.slice(0, 2).join(', ')}`,
        });
        continue;
      }
      findings.push({
        rule: `${rule}-bucket`,
        ok: misaligned.length === 0,
        detail:
          misaligned.length === 0
            ? `${values.length} nilai, semua di batas bucket ${bucketMs / 60_000} menit`
            : `${misaligned.length}/${values.length} nilai TIDAK di batas bucket ${bucketMs / 60_000} menit (presisi waktu bocor)`,
      });
    }
  }

  for (const model of DERIVED_TIME_MODELS) {
    findings.push({
      rule: `${model}-derived-time`,
      ok: !(model in TEMPORAL_BUCKETS),
      detail:
        model in TEMPORAL_BUCKETS
          ? `model turunan ${model} masuk TEMPORAL_BUCKETS — bucket ganda memisahkan createdAt dari expiresAt`
          : `waktu ${model} diturunkan di route (tidak di-bucket ganda); diperiksa di ${now.toISOString().slice(0, 10)}`,
    });
  }

  return findings;
}

// Only these columns may hold a raw userId; a new one is an undocumented leak.
export const RESIDUAL_USER_ID_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'User', column: 'id' },
  { table: 'Device', column: 'userId' },
];

// Scan every dump column for the seeded userId; anything outside the residual columns fails.
export function auditResidualPlaintextEdges(sections: CopySection[], userIds: string[]): AuditFinding[] {
  if (userIds.length === 0) {
    return [{
      rule: 'residual-edges',
      ok: true,
      detail: 'tidak ada userId acuan yang di-seed — pemeriksaan edge residual dilewati',
    }];
  }
  const allowed = new Set(RESIDUAL_USER_ID_COLUMNS.map(({ table, column }) => `${table}.${column}`));
  const unexpected: string[] = [];
  for (const section of sections) {
    for (const column of section.columns) {
      if (allowed.has(`${section.table}.${column}`)) continue;
      const leaks = leakedSecrets(sections, section.table, column, userIds);
      if (leaks.length > 0) unexpected.push(`${section.table}.${column}`);
    }
  }
  return [{
    rule: 'residual-edges',
    ok: unexpected.length === 0,
    detail:
      unexpected.length === 0
        ? `userId asli hanya muncul di edge residual yang tercatat (${[...allowed].join(', ')}); ${sections.length} tabel diperiksa`
        : `userId asli muncul di kolom yang TIDAK tercatat sebagai residual: ${unexpected.slice(0, 5).join(', ')}`,
  }];
}

export function auditDumpComprehensive(dump: string, ctx: DumpAuditContext): AuditFinding[] {
  const sections = parseCopySections(dump);
  return [
    ...auditDumpForIdentityLeaks(dump, ctx),
    ...auditTemporalBuckets(sections),
    ...auditResidualPlaintextEdges(sections, ctx.userIds ?? []),
    ...auditCrossConversationTags(dump),
  ];
}

export function auditRedisArtifacts(keys: string[], members: string[], userIds: string[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const leakyKeys = keys.filter((key) => userIds.some((id) => key.includes(id)));
  findings.push({
    rule: 'redis.key-names',
    ok: leakyKeys.length === 0,
    detail:
      leakyKeys.length === 0
        ? `${keys.length} key Redis diperiksa, tidak ada yang memuat userId`
        : `${leakyKeys.length} key Redis memuat userId asli: ${leakyKeys.slice(0, 3).join(', ')}`,
  });

  const leakyMembers = members.filter((member) => userIds.includes(member));
  findings.push({
    rule: 'redis.set-members',
    ok: leakyMembers.length === 0,
    detail:
      leakyMembers.length === 0
        ? `${members.length} member SET diperiksa, tidak ada userId asli`
        : `${leakyMembers.length} member SET adalah userId asli`,
  });

  return findings;
}

export function auditPassed(findings: AuditFinding[]): boolean {
  return findings.every((f) => f.ok);
}

export function formatAuditReport(findings: AuditFinding[]): string {
  const lines = findings.map((f) => `${f.ok ? '✅' : '❌'} ${f.rule}: ${f.detail}`);
  lines.push(auditPassed(findings) ? '\n✅ DUMP AUDIT LULUS' : '\n❌ DUMP AUDIT GAGAL — identitas terbaca dari dump');
  return lines.join('\n');
}
