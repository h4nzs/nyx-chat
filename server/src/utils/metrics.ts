// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

export type MetricType = 'counter' | 'gauge' | 'histogram';

export interface MetricDef {
  readonly name: string;
  readonly type: MetricType;
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly buckets?: readonly number[];
}

interface Series {
  labels: Record<string, string>;
  value: number;
  bucketCounts?: number[];
  sum?: number;
  count?: number;
}

interface MetricState {
  def: MetricDef;
  series: Map<string, Series>;
}

const MAX_LABEL_VALUE_LENGTH = 24;

// Label values that can map a metric back to a user are rejected and counted.
const FORBIDDEN_LABEL_VALUE_PATTERNS: readonly RegExp[] = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32,}$/i,
  /^[A-Za-z0-9_-]{22,}$/,
  /^\d{1,3}(\.\d{1,3}){3}$/,
  /(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}/i,
  /@/,
];

const METRIC_NAME_PATTERN = /^nyx_[a-z0-9_]+$/;

const metrics = new Map<string, MetricState>();

type RejectionReason = 'unknown_metric' | 'unknown_label' | 'label_value' | 'wrong_type';

function defineMetric(def: MetricDef): MetricDef {
  if (!METRIC_NAME_PATTERN.test(def.name)) {
    throw new Error(`Nama metrik tidak sah (harus nyx_<snake_case>): ${def.name}`);
  }
  if (metrics.has(def.name)) {
    throw new Error(`Metrik sudah dideklarasikan: ${def.name}`);
  }
  for (const label of def.labelNames) {
    if (!/^[a-z][a-z0-9_]*$/.test(label)) {
      throw new Error(`Nama label tidak sah pada ${def.name}: ${label}`);
    }
  }
  if (def.type === 'histogram' && (!def.buckets || def.buckets.length === 0)) {
    throw new Error(`Histogram ${def.name} harus punya buckets`);
  }
  metrics.set(def.name, { def, series: new Map() });
  return def;
}

export function defineCounter(
  name: string,
  help: string,
  labelNames: readonly string[] = []
): MetricDef {
  return defineMetric({ name, type: 'counter', help, labelNames });
}

export function defineGauge(
  name: string,
  help: string,
  labelNames: readonly string[] = []
): MetricDef {
  return defineMetric({ name, type: 'gauge', help, labelNames });
}

export function defineHistogram(
  name: string,
  help: string,
  buckets: readonly number[],
  labelNames: readonly string[] = []
): MetricDef {
  return defineMetric({ name, type: 'histogram', help, labelNames, buckets });
}

function isSafeLabelValue(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_LABEL_VALUE_LENGTH) return false;
  return !FORBIDDEN_LABEL_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function seriesKey(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  return keys.map((key) => `${key}=${labels[key]}`).join('|');
}

function getOrCreateSeries(state: MetricState, normalized: Record<string, string>): Series {
  const key = seriesKey(normalized);
  let series = state.series.get(key);
  if (!series) {
    series = { labels: normalized, value: 0 };
    if (state.def.type === 'histogram') {
      series.bucketCounts = Array.from({ length: state.def.buckets!.length }, () => 0);
      series.sum = 0;
      series.count = 0;
    }
    state.series.set(key, series);
  }
  return series;
}

function validateLabels(
  def: MetricDef,
  labels: Record<string, string | number> | undefined
): Record<string, string> | null {
  const normalized: Record<string, string> = {};
  if (!labels) return normalized;

  for (const [name, raw] of Object.entries(labels)) {
    if (!def.labelNames.includes(name)) {
      return null;
    }
    if (!isSafeLabelValue(raw)) {
      return null;
    }
    normalized[name] = String(raw);
  }
  for (const required of def.labelNames) {
    if (!(required in normalized)) return null;
  }
  return normalized;
}

function recordRejection(reason: RejectionReason): void {
  const state = metrics.get('nyx_metrics_rejected_total');
  if (!state) return;
  const series = getOrCreateSeries(state, { reason });
  series.value += 1;
}

export function incCounter(def: MetricDef, labels?: Record<string, string | number>, amount = 1): void {
  const state = metrics.get(def.name);
  if (!state) {
    recordRejection('unknown_metric');
    return;
  }
  const normalized = validateLabels(state.def, labels);
  if (!normalized) {
    recordRejection('label_value');
    return;
  }
  if (state.def.type !== 'counter') {
    recordRejection('wrong_type');
    return;
  }
  getOrCreateSeries(state, normalized).value += amount;
}

export function setGauge(def: MetricDef, value: number, labels?: Record<string, string | number>): void {
  const state = metrics.get(def.name);
  if (!state) {
    recordRejection('unknown_metric');
    return;
  }
  if (state.def.type !== 'gauge') {
    recordRejection('wrong_type');
    return;
  }
  const normalized = validateLabels(state.def, labels);
  if (!normalized) {
    recordRejection('label_value');
    return;
  }
  getOrCreateSeries(state, normalized).value = value;
}

export function observeHistogram(def: MetricDef, value: number, labels?: Record<string, string | number>): void {
  const state = metrics.get(def.name);
  if (!state) {
    recordRejection('unknown_metric');
    return;
  }
  if (state.def.type !== 'histogram' || !state.def.buckets) {
    recordRejection('wrong_type');
    return;
  }
  if (!Number.isFinite(value)) {
    recordRejection('label_value');
    return;
  }
  const normalized = validateLabels(state.def, labels);
  if (!normalized) {
    recordRejection('label_value');
    return;
  }
  const series = getOrCreateSeries(state, normalized);
  const buckets = state.def.buckets;
  for (let i = 0; i < buckets.length; i++) {
    if (value <= buckets[i]!) series.bucketCounts![i]! += 1;
  }
  series.sum! += value;
  series.count! += 1;
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatSample(name: string, labels: Record<string, string>, value: number): string {
  const keys = Object.keys(labels).sort();
  const labelText =
    keys.length === 0
      ? ''
      : `{${keys.map((key) => `${key}="${escapeLabelValue(labels[key]!)}"`).join(',')}}`;
  const numeric = Number.isFinite(value) ? value : 0;
  return `${name}${labelText} ${numeric}`;
}

export function renderMetricsText(): string {
  const lines: string[] = [];
  for (const state of metrics.values()) {
    const { def } = state;
    lines.push(`# HELP ${def.name} ${def.help.replace(/\n/g, ' ')}`);
    lines.push(`# TYPE ${def.name} ${def.type}`);
    if (def.type === 'histogram') {
      const buckets = def.buckets!;
      // Unlabelled histograms render a zero series so rate() guards still work.
      if (state.series.size === 0 && def.labelNames.length === 0) {
        for (const bound of buckets) {
          lines.push(formatSample(`${def.name}_bucket`, { le: String(bound) }, 0));
        }
        lines.push(formatSample(`${def.name}_bucket`, { le: '+Inf' }, 0));
        lines.push(formatSample(`${def.name}_sum`, {}, 0));
        lines.push(formatSample(`${def.name}_count`, {}, 0));
        continue;
      }
      for (const series of state.series.values()) {
        for (let i = 0; i < buckets.length; i++) {
          lines.push(
            formatSample(`${def.name}_bucket`, { ...series.labels, le: String(buckets[i]) }, series.bucketCounts![i]!)
          );
        }
        lines.push(formatSample(`${def.name}_bucket`, { ...series.labels, le: '+Inf' }, series.count!));
        lines.push(formatSample(`${def.name}_sum`, series.labels, series.sum!));
        lines.push(formatSample(`${def.name}_count`, series.labels, series.count!));
      }
      continue;
    }
    for (const series of state.series.values()) {
      lines.push(formatSample(def.name, series.labels, series.value));
    }
  }
  return `${lines.join('\n')}\n`;
}

export function resetMetricsForTests(): void {
  for (const state of metrics.values()) {
    state.series.clear();
  }
}


export const METRICS_REJECTED = defineCounter(
  'nyx_metrics_rejected_total',
  'Percobaan mencatat metrik dengan label tidak sah (indikasi kebocoran identitas ke metrik)',
  ['reason']
);

export const RELAY_OPS = defineCounter(
  'nyx_relay_ops_total',
  'Operasi relay upstream yang diproses, per opcode',
  ['op', 'result']
);

export const SECURITY_BLOCKS = defineCounter(
  'nyx_security_blocks_total',
  'Operasi yang diblokir pemeriksaan keamanan sesi/perangkat',
  ['op', 'reason']
);

// Buckets must match INGRESS_BUCKETS in the sidecar, or p95 is not comparable.
export const WSS_INGRESS_SECONDS = defineHistogram(
  'nyx_wss_ingress_seconds',
  'Latensi ingress jalur WSS: dari event socket.io diterima sampai handler selesai (validasi + rate limit + publish)',
  [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]
);

export const SWEEPER_DURATION = defineHistogram(
  'nyx_sweeper_duration_seconds',
  'Durasi putaran sweeper sistem',
  [1, 5, 15, 30, 60, 120, 300],
  ['result']
);

export const SWEEPER_LAST_RUN = defineGauge(
  'nyx_sweeper_last_run_timestamp_seconds',
  'Unix timestamp putaran sweeper terakhir yang selesai',
  ['result']
);

export const VIEW_ONCE_FINALIZE = defineCounter(
  'nyx_viewonce_finalize_total',
  'View-once open handling, per outcome',
  ['result']
);

export const PAYLOAD_DELETED = defineCounter(
  'nyx_payload_deleted_total',
  'Message ciphertext removed, per reason',
  ['reason']
);

export const PAYLOAD_OLDEST_CIPHERTEXT_SECONDS = defineGauge(
  'nyx_payload_oldest_ciphertext_seconds',
  'Age of the oldest message ciphertext still stored'
);

export const BACKUP_OPS = defineCounter(
  'nyx_backup_ops_total',
  'Operasi endpoint backup, per op dan hasil',
  ['op', 'result']
);

export const LINK_HISTORY_OPS = defineCounter(
  'nyx_link_history_ops_total',
  'Operasi arsip riwayat perangkat hasil link, per op dan hasil',
  ['op', 'result']
);

export const GROUP_RELEASE_DELAY_MS = defineHistogram(
  'nyx_group_release_delay_ms',
  'Delay jitter rilis pesan grup yang benar-benar dipakai (ms)',
  [0, 5, 10, 25, 50, 100, 250, 500, 1000, 2000]
);

export const KT_WRITES = defineCounter(
  'nyx_kt_writes_total',
  'Penulisan entri log Key Transparency v2, per hasil',
  ['result']
);

export const KT_LAST_SUCCESS = defineGauge(
  'nyx_kt_last_success_timestamp_seconds',
  'Unix timestamp penulisan log Key Transparency terakhir yang berhasil'
);

export const KT_QUERIES = defineCounter(
  'nyx_kt_queries_total',
  'Permintaan bukti Key Transparency (baca), per hasil',
  ['result']
);

export const KT_SNAPSHOT_UPLOAD = defineCounter(
  'nyx_kt_snapshot_upload_total',
  'Unggahan arsip snapshot log Key Transparency ke R2, per hasil',
  ['result']
);

export const KT_SNAPSHOT_DELETED = defineCounter(
  'nyx_kt_snapshot_deleted_total',
  'Arsip snapshot log Key Transparency yang dihapus dari R2, per hasil',
  ['result']
);

export const KT_SNAPSHOT_REMOTE_LATEST = defineGauge(
  'nyx_kt_snapshot_remote_latest_timestamp_seconds',
  'Unix timestamp arsip snapshot log Key Transparency terbaru yang ada di R2'
);

export const REGISTRATION_GUARD_OBSERVED = defineCounter(
  'nyx_registration_guard_observed_total',
  'Hasil evaluasi guard registrasi (shadow = keputusan hipotetis), per tindakan dan alasan',
  ['action', 'reason']
);

export const SWEEPER_DELETED = defineCounter(
  'nyx_sweeper_deleted_rows_total',
  'Baris yang dihapus sweeper sistem, per jenis',
  ['kind']
);

export const ADMIN_CLEANUP = defineCounter(
  'nyx_admin_cleanup_total',
  'Pemanggilan pemeliharaan manual /api/admin/cleanup, per hasil',
  ['result']
);

export const ABUSE_GUARD_ENABLED = defineGauge(
  'nyx_abuse_guard_enabled',
  'Guard anti-abuse registrasi menyala (1) atau off (0), per guard',
  ['guard']
);

export const ATTESTATION_REGISTRATION = defineCounter(
  'nyx_attestation_registration_total',
  'Hasil verifikasi attestation perangkat pada pendaftaran akun baru, per hasil dan alasan',
  ['result', 'reason']
);

export const ATTESTATION_ROOTS_EXPIRED_CERTS = defineGauge(
  'nyx_attestation_roots_expired_certs',
  'Jumlah sertifikat root attestation di bundle yang sudah lewat validTo'
);

export const ATTESTATION_ROOTS_NEXT_UPDATE = defineGauge(
  'nyx_attestation_roots_next_update_timestamp_seconds',
  'Tanggal nextUpdate FIDO MDS dari metadata bundle root attestation (detik epoch)'
);

export const WSS_CAPABILITY = defineCounter(
  'nyx_wss_capability_total',
  'Kapabilitas transport hasil negosiasi jalur WSS, per kapabilitas',
  ['capability']
);

export const CLIENT_VERSION_REJECTED = defineCounter(
  'nyx_client_version_rejected_total',
  'Permintaan API yang ditolak karena versi klien di bawah minimum, per alasan',
  ['result']
);

export const OHTTP_OPS = defineCounter(
  'nyx_ohttp_ops_total',
  'Operasi OHTTP (config/relay/gateway/token), per jalur dan hasil',
  ['route', 'result']
);

export const OHTTP_CLIENT_TAG = defineCounter(
  'nyx_ohttp_client_tag_total',
  'Request gateway OHTTP menurut status tag klien relay',
  ['status']
);

export const PIR_QUERY = defineCounter(
  'nyx_pir_query_total',
  'Proxy query share PIR ke sidecar, per hasil',
  ['result']
);

export const PIR_QUERY_SECONDS = defineHistogram(
  'nyx_pir_query_seconds',
  'Durasi proxy query share PIR (detik)',
  [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]
);

export const PIR_REBUILD = defineCounter(
  'nyx_pir_rebuild_total',
  'Rebuild dan pengiriman shard PIR, per hasil',
  ['result']
);

export const PIR_REBUILD_SECONDS = defineHistogram(
  'nyx_pir_rebuild_seconds',
  'Durasi rebuild dan pengiriman shard PIR (detik)',
  [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]
);

export const PIR_LAST_REBUILD = defineGauge(
  'nyx_pir_last_rebuild_timestamp_seconds',
  'Unix timestamp rebuild shard PIR terakhir yang berhasil'
);

export const PIR_ENTRIES = defineGauge(
  'nyx_pir_entries',
  'Jumlah user ber-oprfIndex pada rebuild shard PIR terakhir'
);

export const PIR_SHARDS = defineGauge(
  'nyx_pir_shards',
  'Jumlah shard PIR yang dikirim pada rebuild terakhir'
);

export const PIR_MANIFEST_MISMATCH = defineCounter(
  'nyx_pir_manifest_mismatch_total',
  'Manifest PIR yang ditolak proxy (tanda tangan/bentuk/shard tidak cocok)'
);

export const GROUP_SYNC = defineCounter(
  'nyx_group_sync_total',
  'Operasi token/sync grup (anonim), per hasil',
  ['result']
);

export const PRIVACY_PASS = defineCounter(
  'nyx_privacy_pass_total',
  'Operasi issuance/redemption Privacy Pass, per jalur dan hasil',
  ['route', 'result']
);
