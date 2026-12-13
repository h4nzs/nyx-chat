// Copyright (c) 2026 [han]. All rights reserved.
// This file is part of NYX, licensed under the AGPL-3.0.
// For commercial licensing, contact [admin@nyx-app.my.id].

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionOutcome {
    Accepted,
    Rejected,
    Failed,
}

impl ConnectionOutcome {
    fn label(self) -> &'static str {
        match self {
            ConnectionOutcome::Accepted => "accepted",
            ConnectionOutcome::Rejected => "rejected",
            ConnectionOutcome::Failed => "failed",
        }
    }

    fn index(self) -> usize {
        match self {
            ConnectionOutcome::Accepted => 0,
            ConnectionOutcome::Rejected => 1,
            ConnectionOutcome::Failed => 2,
        }
    }

    const ALL: [ConnectionOutcome; 3] = [
        ConnectionOutcome::Accepted,
        ConnectionOutcome::Rejected,
        ConnectionOutcome::Failed,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMethod {
    Ticket,
    Bwh,
}

impl AuthMethod {
    fn label(self) -> &'static str {
        match self {
            AuthMethod::Ticket => "ticket",
            AuthMethod::Bwh => "bwh",
        }
    }

    fn index(self) -> usize {
        match self {
            AuthMethod::Ticket => 0,
            AuthMethod::Bwh => 1,
        }
    }

    const ALL: [AuthMethod; 2] = [AuthMethod::Ticket, AuthMethod::Bwh];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthFailure {
    TicketInvalid,
    TokenTooLarge,
    BwhInvalid,
    NoIdentifier,
    Revoked,
}

impl AuthFailure {
    fn label(self) -> &'static str {
        match self {
            AuthFailure::TicketInvalid => "ticket_invalid",
            AuthFailure::TokenTooLarge => "token_too_large",
            AuthFailure::BwhInvalid => "bwh_invalid",
            AuthFailure::NoIdentifier => "no_identifier",
            AuthFailure::Revoked => "revoked",
        }
    }

    fn index(self) -> usize {
        match self {
            AuthFailure::TicketInvalid => 0,
            AuthFailure::TokenTooLarge => 1,
            AuthFailure::BwhInvalid => 2,
            AuthFailure::NoIdentifier => 3,
            AuthFailure::Revoked => 4,
        }
    }

    const ALL: [AuthFailure; 5] = [
        AuthFailure::TicketInvalid,
        AuthFailure::TokenTooLarge,
        AuthFailure::BwhInvalid,
        AuthFailure::NoIdentifier,
        AuthFailure::Revoked,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Path {
    Bidi,
    Uni,
    Datagram,
}

impl Path {
    fn label(self) -> &'static str {
        match self {
            Path::Bidi => "bidi",
            Path::Uni => "uni",
            Path::Datagram => "datagram",
        }
    }

    fn index(self) -> usize {
        match self {
            Path::Bidi => 0,
            Path::Uni => 1,
            Path::Datagram => 2,
        }
    }

    const ALL: [Path; 3] = [Path::Bidi, Path::Uni, Path::Datagram];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectReason {
    Chaff,
    TooLarge,
    Malformed,
    HelloWrongPath,
}

impl RejectReason {
    fn label(self) -> &'static str {
        match self {
            RejectReason::Chaff => "chaff",
            RejectReason::TooLarge => "too_large",
            RejectReason::Malformed => "malformed",
            RejectReason::HelloWrongPath => "hello_wrong_path",
        }
    }

    fn index(self) -> usize {
        match self {
            RejectReason::Chaff => 0,
            RejectReason::TooLarge => 1,
            RejectReason::Malformed => 2,
            RejectReason::HelloWrongPath => 3,
        }
    }

    const ALL: [RejectReason; 4] = [
        RejectReason::Chaff,
        RejectReason::TooLarge,
        RejectReason::Malformed,
        RejectReason::HelloWrongPath,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownstreamOutcome {
    Delivered,
    NoSession,
    Dropped,
}

impl DownstreamOutcome {
    fn label(self) -> &'static str {
        match self {
            DownstreamOutcome::Delivered => "delivered",
            DownstreamOutcome::NoSession => "no_session",
            DownstreamOutcome::Dropped => "dropped",
        }
    }

    fn index(self) -> usize {
        match self {
            DownstreamOutcome::Delivered => 0,
            DownstreamOutcome::NoSession => 1,
            DownstreamOutcome::Dropped => 2,
        }
    }

    const ALL: [DownstreamOutcome; 3] = [
        DownstreamOutcome::Delivered,
        DownstreamOutcome::NoSession,
        DownstreamOutcome::Dropped,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    In,
    Out,
}

impl Direction {
    fn label(self) -> &'static str {
        match self {
            Direction::In => "in",
            Direction::Out => "out",
        }
    }

    fn index(self) -> usize {
        match self {
            Direction::In => 0,
            Direction::Out => 1,
        }
    }

    const ALL: [Direction; 2] = [Direction::In, Direction::Out];
}

pub struct MetricDef {
    pub name: &'static str,
    pub kind: &'static str,
    pub help: &'static str,
    pub samples: fn(&TransportMetrics) -> Vec<(String, u64)>,
}

pub struct HistogramSnapshot {
    pub labels: String,
    pub buckets: Vec<u64>,
    pub count: u64,
    pub sum_micros: u64,
}

pub struct HistogramDef {
    pub name: &'static str,
    pub help: &'static str,
    pub buckets: &'static [f64],
    pub samples: fn(&TransportMetrics) -> Vec<HistogramSnapshot>,
}

// Histogram, not a counter: a p95 shift shows the path slowing while it still "works".
pub const INGRESS_BUCKETS: &[f64] = &[
    0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5,
];

pub struct Histogram {
    buckets: &'static [f64],
    counts: Vec<AtomicU64>,
    sum_micros: AtomicU64,
    count: AtomicU64,
}

impl Histogram {
    fn new(buckets: &'static [f64]) -> Self {
        Self {
            buckets,
            counts: (0..buckets.len()).map(|_| AtomicU64::new(0)).collect(),
            sum_micros: AtomicU64::new(0),
            count: AtomicU64::new(0),
        }
    }

    // A NaN or negative sample would poison p95 for good, so it is dropped, not clamped.
    pub fn observe_seconds(&self, seconds: f64) {
        if !seconds.is_finite() || seconds < 0.0 {
            return;
        }
        for (index, bound) in self.buckets.iter().enumerate() {
            if seconds <= *bound {
                self.counts[index].fetch_add(1, Ordering::Relaxed);
            }
        }
        self.sum_micros
            .fetch_add((seconds * 1_000_000.0).round() as u64, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
    }

    fn snapshot(&self) -> HistogramSnapshot {
        HistogramSnapshot {
            labels: String::new(),
            buckets: self
                .counts
                .iter()
                .map(|count| count.load(Ordering::Relaxed))
                .collect(),
            count: self.count.load(Ordering::Relaxed),
            sum_micros: self.sum_micros.load(Ordering::Relaxed),
        }
    }
}

// Label names are literals and values come from enum matches, so no runtime value (userId, IP) can reach a time series.
fn labelled_samples<E: Copy>(
    label_name: &'static str,
    counters: &[AtomicU64],
    index_of: fn(E) -> usize,
    label_of: fn(E) -> &'static str,
    variants: &[E],
) -> Vec<(String, u64)> {
    variants
        .iter()
        .map(|variant| {
            let labels = format!("{{{label_name}=\"{}\"}}", label_of(*variant));
            (labels, counters[index_of(*variant)].load(Ordering::Relaxed))
        })
        .collect()
}

// One source of truth: scripts/drill-alerts.sh checks alert names against this table.
pub const METRIC_DEFS: &[MetricDef] = &[
    MetricDef {
        name: "nyx_transport_connections_total",
        kind: "counter",
        help: "Koneksi WebTransport masuk, per hasil handshake",
        samples: |m| {
            labelled_samples(
                "result",
                &m.connections,
                ConnectionOutcome::index,
                ConnectionOutcome::label,
                &ConnectionOutcome::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_auth_total",
        kind: "counter",
        help: "Sesi yang berhasil terautentikasi, per metode",
        samples: |m| {
            labelled_samples(
                "method",
                &m.auth,
                AuthMethod::index,
                AuthMethod::label,
                &AuthMethod::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_auth_failures_total",
        kind: "counter",
        help: "Percobaan autentikasi yang gagal, per alasan",
        samples: |m| {
            labelled_samples(
                "reason",
                &m.auth_failures,
                AuthFailure::index,
                AuthFailure::label,
                &AuthFailure::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_session_kicks_total",
        kind: "counter",
        help: "Sesi lama yang diputus karena aturan satu-perangkat-aktif",
        samples: |m| vec![(String::new(), m.session_kicks.load(Ordering::Relaxed))],
    },
    MetricDef {
        name: "nyx_transport_rejected_frames_total",
        kind: "counter",
        help: "Frame masuk yang dibuang sebelum diteruskan, per alasan",
        samples: |m| {
            labelled_samples(
                "reason",
                &m.rejected_frames,
                RejectReason::index,
                RejectReason::label,
                &RejectReason::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_relay_published_total",
        kind: "counter",
        help: "Frame yang BERHASIL diteruskan ke nyx:upstream Redis, per jalur masuk",
        samples: |m| {
            labelled_samples(
                "path",
                &m.relay_published,
                Path::index,
                Path::label,
                &Path::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_downstream_total",
        kind: "counter",
        help: "Pesan nyx:downstream dari Redis, per hasil",
        samples: |m| {
            labelled_samples(
                "result",
                &m.downstream,
                DownstreamOutcome::index,
                DownstreamOutcome::label,
                &DownstreamOutcome::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_bytes_total",
        kind: "counter",
        help: "Byte payload yang lewat sidecar, per arah",
        samples: |m| {
            labelled_samples(
                "direction",
                &m.bytes,
                Direction::index,
                Direction::label,
                &Direction::ALL,
            )
        },
    },
    MetricDef {
        name: "nyx_transport_active_sessions",
        kind: "gauge",
        help: "Sesi WebTransport aktif saat scrape",
        samples: |m| vec![(String::new(), m.active_sessions.load(Ordering::Relaxed))],
    },
    MetricDef {
        name: "nyx_transport_uptime_seconds",
        kind: "gauge",
        help: "Umur proses sidecar (detik); restart terlihat dari nilai yang turun",
        samples: |m| vec![(String::new(), m.started.elapsed().as_secs())],
    },
];

pub const HISTOGRAM_DEFS: &[HistogramDef] = &[HistogramDef {
    name: "nyx_transport_ingress_seconds",
    help: "Latensi ingress WebTransport: dari frame klien utuh diterima sidecar sampai diteruskan ke Redis (nyx:upstream)",
    buckets: INGRESS_BUCKETS,
    samples: |m| vec![m.ingress.snapshot()],
}];

pub struct TransportMetrics {
    started: Instant,
    connections: [AtomicU64; 3],
    auth: [AtomicU64; 2],
    auth_failures: [AtomicU64; 5],
    rejected_frames: [AtomicU64; 4],
    relay_published: [AtomicU64; 3],
    downstream: [AtomicU64; 3],
    bytes: [AtomicU64; 2],
    session_kicks: AtomicU64,
    active_sessions: AtomicU64,
    ingress: Histogram,
}

impl Default for TransportMetrics {
    fn default() -> Self {
        Self::new()
    }
}

impl TransportMetrics {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
            connections: Default::default(),
            auth: Default::default(),
            auth_failures: Default::default(),
            rejected_frames: Default::default(),
            relay_published: Default::default(),
            downstream: Default::default(),
            bytes: Default::default(),
            session_kicks: AtomicU64::new(0),
            active_sessions: AtomicU64::new(0),
            ingress: Histogram::new(INGRESS_BUCKETS),
        }
    }

    pub fn connection(&self, outcome: ConnectionOutcome) {
        self.connections[outcome.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn authenticated(&self, method: AuthMethod) {
        self.auth[method.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn auth_failed(&self, reason: AuthFailure) {
        self.auth_failures[reason.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn rejected(&self, reason: RejectReason) {
        self.rejected_frames[reason.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn relay_published(&self, path: Path) {
        self.relay_published[path.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn ingress_seconds(&self, seconds: f64) {
        self.ingress.observe_seconds(seconds);
    }

    pub fn downstream(&self, outcome: DownstreamOutcome) {
        self.downstream[outcome.index()].fetch_add(1, Ordering::Relaxed);
    }

    pub fn add_bytes(&self, direction: Direction, count: u64) {
        if count > 0 {
            self.bytes[direction.index()].fetch_add(count, Ordering::Relaxed);
        }
    }

    pub fn session_kicked(&self) {
        self.session_kicks.fetch_add(1, Ordering::Relaxed);
    }

    // Set from the session map length at scrape: a gauge corrected from two paths drifts.
    pub fn set_active_sessions(&self, count: usize) {
        self.active_sessions.store(count as u64, Ordering::Relaxed);
    }

    pub fn uptime_seconds(&self) -> u64 {
        self.started.elapsed().as_secs()
    }

    pub fn render(&self) -> String {
        let mut out = String::with_capacity(2048);
        for def in METRIC_DEFS {
            out.push_str("# HELP ");
            out.push_str(def.name);
            out.push(' ');
            out.push_str(def.help);
            out.push_str("\n# TYPE ");
            out.push_str(def.name);
            out.push(' ');
            out.push_str(def.kind);
            out.push('\n');
            for (labels, value) in (def.samples)(self) {
                out.push_str(def.name);
                out.push_str(&labels);
                out.push(' ');
                out.push_str(&value.to_string());
                out.push('\n');
            }
        }
        for def in HISTOGRAM_DEFS {
            out.push_str("# HELP ");
            out.push_str(def.name);
            out.push(' ');
            out.push_str(def.help);
            out.push_str("\n# TYPE ");
            out.push_str(def.name);
            out.push_str(" histogram\n");
            for snapshot in (def.samples)(self) {
                for (index, bound) in def.buckets.iter().enumerate() {
                    out.push_str(def.name);
                    out.push_str("_bucket");
                    out.push_str(&bucket_labels(&snapshot.labels, &bound.to_string()));
                    out.push(' ');
                    out.push_str(&snapshot.buckets[index].to_string());
                    out.push('\n');
                }
                out.push_str(def.name);
                out.push_str("_bucket");
                out.push_str(&bucket_labels(&snapshot.labels, "+Inf"));
                out.push(' ');
                out.push_str(&snapshot.count.to_string());
                out.push('\n');
                out.push_str(def.name);
                out.push_str("_sum");
                out.push_str(&snapshot.labels);
                out.push(' ');
                out.push_str(&format!("{}", snapshot.sum_micros as f64 / 1_000_000.0));
                out.push('\n');
                out.push_str(def.name);
                out.push_str("_count");
                out.push_str(&snapshot.labels);
                out.push(' ');
                out.push_str(&snapshot.count.to_string());
                out.push('\n');
            }
        }
        out
    }
}

// A bucket without `le` is rejected by Prometheus, which drops the whole metric family.
fn bucket_labels(labels: &str, bound: &str) -> String {
    if labels.is_empty() {
        format!("{{le=\"{bound}\"}}")
    } else {
        let prefix = labels.strip_suffix('}').unwrap_or(labels);
        format!("{prefix},le=\"{bound}\"}}")
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    if host == "localhost" || host == "::1" {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback(),
        _ => false,
    }
}

// A non-loopback address is rejected, not warned: these metrics map infrastructure.
pub fn parse_metrics_addr(raw: &str) -> Result<Option<std::net::SocketAddr>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "0" {
        return Ok(None);
    }
    let addr: std::net::SocketAddr = trimmed
        .parse()
        .map_err(|error| format!("TRANSPORT_METRICS_ADDR {trimmed:?} tidak sah: {error}"))?;
    if !addr.ip().is_loopback() {
        return Err(format!(
            "TRANSPORT_METRICS_ADDR harus loopback (127.0.0.1:9465), bukan {addr} — exporter tidak boleh terbuka ke jaringan"
        ));
    }
    Ok(Some(addr))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setiap_varian_enum_terekspos_dengan_nama_label_yang_benar() {
        let text = TransportMetrics::new().render();
        let expectations: [(&str, &str, &[&str]); 7] = [
            (
                "nyx_transport_connections_total",
                "result",
                &["accepted", "rejected", "failed"],
            ),
            ("nyx_transport_auth_total", "method", &["ticket", "bwh"]),
            (
                "nyx_transport_auth_failures_total",
                "reason",
                &[
                    "ticket_invalid",
                    "token_too_large",
                    "bwh_invalid",
                    "no_identifier",
                ],
            ),
            (
                "nyx_transport_rejected_frames_total",
                "reason",
                &["chaff", "too_large", "malformed", "hello_wrong_path"],
            ),
            (
                "nyx_transport_relay_published_total",
                "path",
                &["bidi", "uni", "datagram"],
            ),
            (
                "nyx_transport_downstream_total",
                "result",
                &["delivered", "no_session", "dropped"],
            ),
            ("nyx_transport_bytes_total", "direction", &["in", "out"]),
        ];

        for (name, label_name, values) in expectations {
            for value in values {
                let expected = format!("{name}{{{label_name}=\"{value}\"}} 0");
                assert!(text.contains(&expected), "hilang: {expected}\n{text}");
            }
        }
    }

    #[test]
    fn setiap_metrik_terdeklarasi_dan_terekspos() {
        let metrics = TransportMetrics::new();
        let text = metrics.render();

        for def in METRIC_DEFS {
            assert!(
                text.contains(&format!("# TYPE {} {}\n", def.name, def.kind)),
                "metrik {} tidak terekspos",
                def.name
            );
            assert!(
                text.contains(&format!("# HELP {} ", def.name)),
                "metrik {} tidak punya HELP",
                def.name
            );
            assert!(def.name.starts_with("nyx_transport_"), "{}", def.name);
            assert!(
                def.name
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "nama metrik harus snake_case ASCII: {}",
                def.name
            );
            assert!(!def.help.is_empty(), "{} tanpa help", def.name);
        }

        for def in HISTOGRAM_DEFS {
            assert!(
                text.contains(&format!("# TYPE {} histogram\n", def.name)),
                "histogram {} tidak terekspos",
                def.name
            );
            assert!(
                text.contains(&format!("# HELP {} ", def.name)),
                "histogram {} tidak punya HELP",
                def.name
            );
            assert!(def.name.starts_with("nyx_transport_"), "{}", def.name);
            assert!(!def.help.is_empty(), "{} tanpa help", def.name);
            assert!(!def.buckets.is_empty(), "{} tanpa bucket", def.name);
            assert!(
                def.buckets.windows(2).all(|pair| pair[0] < pair[1]),
                "bucket {} tidak naik monoton",
                def.name
            );
        }

        let type_lines = text
            .lines()
            .filter(|line| line.starts_with("# TYPE "))
            .count();
        assert_eq!(type_lines, METRIC_DEFS.len() + HISTOGRAM_DEFS.len());
    }

    #[test]
    fn histogram_tanpa_observasi_tetap_terekspos_bernilai_nol() {
        let text = TransportMetrics::new().render();
        for def in HISTOGRAM_DEFS {
            for bound in def.buckets {
                assert!(
                    text.contains(&format!("{}_bucket{{le=\"{}\"}} 0", def.name, bound)),
                    "bucket {} le={} hilang",
                    def.name,
                    bound
                );
            }
            assert!(text.contains(&format!("{}_bucket{{le=\"+Inf\"}} 0", def.name)));
            assert!(text.contains(&format!("{}_sum 0\n", def.name)));
            assert!(text.contains(&format!("{}_count 0\n", def.name)));
        }
    }

    #[test]
    fn observasi_mengisi_bucket_kumulatif_dan_sum_detik() {
        let metrics = TransportMetrics::new();
        let buckets = HISTOGRAM_DEFS[0].buckets;

        metrics.ingress_seconds(0.0005);
        metrics.ingress_seconds(0.04);
        metrics.ingress_seconds(f64::NAN);
        metrics.ingress_seconds(-1.0);

        let text = metrics.render();
        let name = HISTOGRAM_DEFS[0].name;
        for bound in buckets {
            let expected = if *bound < 0.0005 {
                0
            } else if *bound < 0.04 {
                1
            } else {
                2
            };
            assert!(
                text.contains(&format!("{name}_bucket{{le=\"{bound}\"}} {expected}")),
                "bucket {bound} seharusnya {expected}\n{text}"
            );
        }
        assert!(text.contains(&format!("{name}_bucket{{le=\"+Inf\"}} 2")));
        assert!(text.contains(&format!("{name}_count 2")));
        assert!(text.contains(&format!("{name}_sum 0.0405")), "{text}");
    }

    #[test]
    fn hitungan_terlihat_di_render() {
        let metrics = TransportMetrics::new();
        metrics.connection(ConnectionOutcome::Accepted);
        metrics.connection(ConnectionOutcome::Failed);
        metrics.connection(ConnectionOutcome::Failed);
        metrics.authenticated(AuthMethod::Ticket);
        metrics.auth_failed(AuthFailure::TicketInvalid);
        metrics.rejected(RejectReason::Chaff);
        metrics.relay_published(Path::Uni);
        metrics.downstream(DownstreamOutcome::Delivered);
        metrics.add_bytes(Direction::In, 512);
        metrics.session_kicked();
        metrics.set_active_sessions(3);

        let text = metrics.render();
        for expected in [
            "nyx_transport_connections_total{result=\"accepted\"} 1",
            "nyx_transport_connections_total{result=\"failed\"} 2",
            "nyx_transport_connections_total{result=\"rejected\"} 0",
            "nyx_transport_auth_total{method=\"ticket\"} 1",
            "nyx_transport_auth_failures_total{reason=\"ticket_invalid\"} 1",
            "nyx_transport_rejected_frames_total{reason=\"chaff\"} 1",
            "nyx_transport_relay_published_total{path=\"uni\"} 1",
            "nyx_transport_downstream_total{result=\"delivered\"} 1",
            "nyx_transport_bytes_total{direction=\"in\"} 512",
            "nyx_transport_session_kicks_total 1",
            "nyx_transport_active_sessions 3",
        ] {
            assert!(text.contains(expected), "hilang: {expected}\n{text}");
        }
        assert!(text.contains("nyx_transport_uptime_seconds "));
        assert!(metrics.uptime_seconds() < 60);
    }

    #[test]
    fn alamat_non_loopback_ditolak() {
        assert_eq!(parse_metrics_addr("").unwrap(), None);
        assert_eq!(parse_metrics_addr("0").unwrap(), None);
        assert_eq!(parse_metrics_addr("  0  ").unwrap(), None);
        assert!(parse_metrics_addr("127.0.0.1:9465").unwrap().is_some());
        assert!(parse_metrics_addr("[::1]:9465").unwrap().is_some());
        assert!(parse_metrics_addr("0.0.0.0:9465").is_err());
        assert!(parse_metrics_addr("192.168.1.10:9465").is_err());
        assert!(parse_metrics_addr("bukan-alamat").is_err());
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.8.8.8"));
        assert!(is_loopback_host("localhost"));
        assert!(!is_loopback_host("10.0.0.1"));
    }
}
