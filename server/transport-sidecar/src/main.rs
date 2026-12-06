use anyhow::{Context, Result};
use bytes::{BufMut, BytesMut};
use dotenvy::dotenv;
use futures_util::StreamExt;
use jsonwebtoken::{decode, DecodingKey, Validation};
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{error, info, warn};
use wtransport::{Connection, Endpoint, Identity, ServerConfig};

// ============================================================================
// [docs/29 §5.6 / docs/30 WS-G(5)] Negosiasi kapabilitas transport
// ============================================================================
//
// Klien mengirim HELLO (opcode 0x0B) pada stream bidi kontrol setelah
// terautentikasi; sidecar membalas dengan IRISAN kapabilitas yang dipahami
// KEDUANYA, dan TIDAK meneruskan frame ini ke Redis/Node (murni kontrol
// transport). Klien/sidecar lama tidak mengirim/menjawab → dianggap legacy
// (daftar kosong) tanpa perubahan perilaku.
//
// Keputusan murni (HELLO + bingkai `[opcode][len:u32 BE][payload]`) hidup di
// crate lib `protocol.rs` supaya bisa diuji/di-fuzz tanpa soket WebTransport
// nyata (`cargo test`, `cargo run --release --bin fuzz-framing`). Kontrak
// numeriknya tetap sinkron dengan `packages/shared/src/transport.ts`.
use transport_sidecar::protocol::{
    classify_inbound, downstream_user_ids, hello_reply_frame, hello_reply_payload, kick_frame,
    parse_inbound_frame, parse_transport_hello, InboundFrame, InboundHeader, ACK_OPCODE,
    FRAME_HEADER_BYTES, HANDSHAKE_OPCODE, KICK_OPCODE, MAX_BIDI_PAYLOAD_BYTES,
};
use transport_sidecar::sessions::SessionTable;

// [docs/30 WS-G(6)] Metrik transport. Definisi + rendering hidup di crate lib
// (`src/metrics.rs`, murni & teruji tanpa soket); di sini hanya jalur I/O.
use transport_sidecar::metrics::{
    parse_metrics_addr, AuthFailure, AuthMethod, ConnectionOutcome, Direction, DownstreamOutcome,
    Path as MetricsPath, RejectReason, TransportMetrics,
};

/// Batas keras WebTransport untuk `serverCertificateHashes`: Chrome menolak
/// sertifikat dengan rentang validitas > 14 hari (dan menolak yang sudah kedaluwarsa).
const WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS: i64 = 14;
/// Masa berlaku sertifikat lokal yang kita terbitkan (10 hari, sesuai spesifikasi).
const LOCAL_CERT_VALIDITY_DAYS: i64 = 10;
/// Rotasi lebih awal: sertifikat yang tersisa < 1 hari dianggap perlu diganti.
const LOCAL_CERT_ROTATE_MARGIN_HOURS: i64 = 24;

const CERT_PATH: &str = "transport_cert.der";
const KEY_PATH: &str = "transport_key.der";

/// Sertifikat tersimpan masih layak dipakai untuk WebTransport lokal?
/// Mengembalikan `Err(alasan)` bila harus dirotasi — alasan dicatat di log.
fn local_cert_is_usable(cert_der: &[u8]) -> std::result::Result<(), String> {
    let (_, cert) = x509_parser::parse_x509_certificate(cert_der)
        .map_err(|e| format!("DER tidak bisa di-parse: {e}"))?;
    let validity = cert.validity();
    let not_before = validity.not_before.timestamp();
    let not_after = validity.not_after.timestamp();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let span_days = (not_after - not_before) / 86_400;

    if span_days > WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS {
        return Err(format!(
            "rentang validitas {} hari > batas WebTransport {} hari",
            span_days, WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS
        ));
    }
    if now < not_before {
        return Err("notBefore di masa depan (clock skew?)".to_string());
    }
    if now > not_after {
        return Err(format!(
            "sudah kedaluwarsa {} jam lalu",
            (now - not_after) / 3600
        ));
    }
    let remaining_hours = (not_after - now) / 3600;
    if remaining_hours < LOCAL_CERT_ROTATE_MARGIN_HOURS {
        return Err(format!("tersisa {} jam (< margin rotasi)", remaining_hours));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct Claims {
    id: Option<String>,
    sub: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    /// Waktu terbit JWT (detik), dipakai watermark recovery akun.
    iat: Option<i64>,
}

/// HMAC-SHA256(pepper, `redis:v1:<userId>`) — sama dengan `identityTag()` di
/// `server/src/utils/redisIdentity.ts`. Key watermark harus identik di Node dan
/// sidecar; pepper berbeda = watermark tidak terlihat (fail-open).
fn identity_tag(pepper: &str, user_id: &str) -> String {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, pepper.as_bytes());
    let tag = ring::hmac::sign(&key, format!("redis:v1:{user_id}").as_bytes());
    data_encoding::HEXLOWER.encode(tag.as_ref())
}

fn tokens_revoked_after_key(pepper: &str, user_id: &str) -> String {
    format!("tokens_revoked_after:{}", identity_tag(pepper, user_id))
}

/// `true` hanya bila watermark ada dan token terbit sebelum watermark.
/// Nilai watermark rusak dianggap tidak ada (perilaku sama dengan Node).
fn token_revoked_by_watermark(iat: i64, watermark: Option<&str>) -> bool {
    let Some(raw) = watermark else {
        return false;
    };
    match raw.trim().parse::<i64>() {
        Ok(revoked_at) => iat < revoked_at,
        Err(_) => false,
    }
}

/// Pepper at-rest harus sama dengan proses Node. Dev memakai fallback yang sama
/// (`dev-pepper:<JWT_SECRET>`) supaya sidecar lokal dan API tetap cocok.
fn at_rest_pepper(jwt_secret: &str) -> Result<String> {
    let explicit = std::env::var("NYX_AT_REST_PEPPER")
        .unwrap_or_default()
        .trim()
        .to_string();
    if !explicit.is_empty() {
        return Ok(explicit);
    }
    if std::env::var("NODE_ENV").unwrap_or_default() == "production" {
        return Err(anyhow::anyhow!(
            "NYX_AT_REST_PEPPER wajib diset di production agar watermark recovery cocok dengan API"
        ));
    }
    warn!(
        "NYX_AT_REST_PEPPER tidak diset — sidecar memakai fallback dev turunan JWT_SECRET (sama seperti API)"
    );
    Ok(format!("dev-pepper:{jwt_secret}"))
}

async fn is_token_revoked(
    redis: &mut redis::aio::MultiplexedConnection,
    pepper: &str,
    user_id: &str,
    iat: i64,
) -> bool {
    let key = tokens_revoked_after_key(pepper, user_id);
    let watermark: Result<Option<String>, _> = redis.get(&key).await;
    match watermark {
        Ok(value) => token_revoked_by_watermark(iat, value.as_deref()),
        Err(e) => {
            // Paritas dengan authGate Node: Redis down tidak mematikan sesi.
            warn!("Watermark recovery tidak bisa dibaca (fail-open): {e}");
            false
        }
    }
}

#[derive(Default)]
struct TicketAuth {
    user_id: Option<String>,
    device_id: Option<String>,
    iat: Option<i64>,
}

#[derive(Serialize, Deserialize, Debug)]
struct UpstreamMessage {
    user_id: String,
    device_id: String,
    op_code: u8,
    payload: String,
}

#[derive(Serialize, Deserialize, Debug)]
struct DownstreamMessage {
    user_id: String,
    /// [AUDIT group fan-out] Daftar penerima untuk satu publish Redis. Absen =
    /// frame lama/1:1; `user_id` tetap dipakai agar kompatibel saat rolling.
    #[serde(default)]
    user_ids: Option<Vec<String>>,
    device_id: Option<String>,
    op_code: u8,
    is_datagram: bool,
    payload: String,
}

/// Kirim KICK: frame dulu, baru tutup koneksi. Bentuk frame hidup di
/// `protocol::kick_frame` supaya sama untuk semua jalur downstream.
fn spawn_kick(conn: Arc<Connection>, payload: Vec<u8>) {
    tokio::spawn(async move {
        let frame = kick_frame(&payload);
        if let Ok(opening) = conn.open_uni().await {
            if let Ok(mut stream) = opening.await {
                let _ = stream.write_all(&frame).await;
                let _ = stream.finish().await;
            }
        }
        conn.close(1000u32.into(), b"Kicked by server");
    });
}

/// Bungkus payload dengan header opcode+panjang lalu kirim lewat uni/datagram.
fn spawn_downstream(conn: Arc<Connection>, op_code: u8, payload: Vec<u8>, is_datagram: bool) {
    tokio::spawn(async move {
        let mut frame = BytesMut::with_capacity(5 + payload.len());
        frame.put_u8(op_code);
        frame.put_u32(payload.len() as u32);
        frame.put_slice(&payload);

        if is_datagram {
            let _ = conn.send_datagram(frame.freeze());
        } else if let Ok(opening) = conn.open_uni().await {
            tokio::spawn(async move {
                if let Ok(mut stream) = opening.await {
                    let _ = stream.write_all(&frame).await;
                    let _ = stream.finish().await;
                }
            });
        }
    });
}

/// Key: `"user_id:device_id:session_uuid"`. Penggantian sesi per user
/// dilakukan atomik di `SessionTable::replace_user` (`sessions.rs`).
type SessionMap = Arc<SessionTable<Arc<Connection>>>;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();
    let _ = dotenv();

    // [AUDIT 2026-10-24] Kegagalan-tertutup: JANGAN memakai default. Dulu nilai
    // cadangan literal "secret" dipakai bila env hilang, sehingga sidecar tetap
    // start (sedangkan server Node menolak boot) dan menerima HS256 yang
    // ditandatangani dengan kunci publik di repo → impersonasi anyone.
    let jwt_secret = std::env::var("JWT_SECRET")
        .context("JWT_SECRET wajib diset (sidecar tidak punya nilai cadangan)")?;
    let redis_url =
        std::env::var("REDIS_URL").unwrap_or_else(|_| "redis://localhost:6379".to_string());
    let at_rest_pepper = at_rest_pepper(&jwt_secret)?;

    let prod_cert_path = std::env::var("PROD_CERT_PATH").unwrap_or_default();
    let prod_key_path = std::env::var("PROD_KEY_PATH").unwrap_or_default();

    let identity = if !prod_cert_path.is_empty() && !prod_key_path.is_empty() {
        info!(
            "[PRODUCTION] Loading CA-signed PEM certificates from {}...",
            prod_cert_path
        );
        Identity::load_pemfiles(&prod_cert_path, &prod_key_path)
            .await
            .context("Failed to load production PEM certificates")?
    } else {
        info!("[LOCAL] Loading/Generating persistent self-signed DER certificates...");
        let cert_path = CERT_PATH;
        let key_path = KEY_PATH;

        // Cetak path ABSOLUT: sertifikat dibaca relatif terhadap cwd, sehingga
        // menjalankan sidecar dari direktori lain menghasilkan sertifikat LAIN
        // (hash berbeda dari yang di-pin di web/.env) — sumber kebingungan nyata.
        let cert_abs = std::env::current_dir()
            .map(|d| d.join(cert_path).display().to_string())
            .unwrap_or_else(|_| cert_path.to_string());
        info!("Sertifikat lokal: {} (dibaca relatif ke cwd)", cert_abs);

        // Sertifikat lama DIPAKAI ULANG hanya bila masih valid sekarang, rentangnya
        // ≤ batas WebTransport, dan sisa masa berlakunya belum melewati margin.
        // Tanpa cek ini, sertifikat 10-hari yang tersimpan akan terus dipakai
        // sesudah kedaluwarsa → SETIAP koneksi WebTransport ditolak Chrome
        // (QUIC_TLS_CERTIFICATE_UNKNOWN) dan klien diam-diam jatuh ke fallback
        // WebSocket. Rotasi otomatis = pin `VITE_TRANSPORT_CERT_HASH` selalu
        // merujuk sertifikat yang benar-benar disajikan server.
        let existing = match (std::fs::read(cert_path), std::fs::read(key_path)) {
            (Ok(cert_der), Ok(key_der)) => match local_cert_is_usable(&cert_der) {
                Ok(()) => {
                    info!("Loading existing certificate from files...");
                    Some((cert_der, key_der))
                }
                Err(reason) => {
                    warn!("Sertifikat tersimpan tidak layak dipakai ({}). Sertifikat baru akan dibuat.", reason);
                    None
                }
            },
            _ => None,
        };

        let (cert_der, key_der) = if let Some(pair) = existing {
            pair
        } else {
            info!(
                "Generating new self-signed certificate (valid for {} days for WebTransport)...",
                LOCAL_CERT_VALIDITY_DAYS
            );
            let subject_alt_names = vec!["localhost".to_string(), "127.0.0.1".to_string()];

            let mut params = rcgen::CertificateParams::new(subject_alt_names)
                .context("Failed to create cert params")?;
            let now = time::OffsetDateTime::now_utc();
            params.not_before = now - time::Duration::days(1);
            params.not_after = now + time::Duration::days(LOCAL_CERT_VALIDITY_DAYS);

            let key_pair = rcgen::KeyPair::generate().context("Failed to generate keypair")?;
            let cert = params
                .self_signed(&key_pair)
                .context("Failed to create cert")?;
            let cert_der = cert.der().to_vec();
            let key_der = key_pair.serialize_der();

            std::fs::write(cert_path, &cert_der)?;
            std::fs::write(key_path, &key_der)?;
            (cert_der, key_der)
        };

        use wtransport::tls::{Certificate, CertificateChain, PrivateKey};
        let chain = CertificateChain::single(
            Certificate::from_der(cert_der).context("Failed to parse cert DER")?,
        );
        let key = PrivateKey::from_der_pkcs8(key_der);
        Identity::new(chain, key)
    };

    let cert_hash = identity.certificate_chain().as_slice()[0].hash();
    info!("╔══════════════════════════════════════════════════════════════════════════════╗");
    info!("║ WEBTRANSPORT LOCALHOST CONFIGURATION                                         ║");
    info!("╠══════════════════════════════════════════════════════════════════════════════╣");
    info!("║ SHA-256 Hash: {} ║", cert_hash.to_string());
    info!("║                                                                              ║");
    info!("║ Add this to your web/.env file:                                              ║");
    info!("║ VITE_TRANSPORT_CERT_HASH={} ║", cert_hash.to_string());
    info!("╚══════════════════════════════════════════════════════════════════════════════╝");
    info!(
        "Pastikan web/.env → VITE_TRANSPORT_CERT_HASH sama dengan hash di atas, lalu restart `vite dev`."
    );

    let port: u16 = std::env::var("TRANSPORT_PORT")
        .unwrap_or_else(|_| "33333".to_string())
        .parse()
        .expect("TRANSPORT_PORT harus berupa angka port yang valid");

    let bind_addr: std::net::SocketAddr = format!("0.0.0.0:{}", port)
        .parse()
        .expect("Gagal mem-parsing bind address");

    info!("🚀 WebTransport Sidecar bersiap di {}", bind_addr);

    let config = ServerConfig::builder()
        .with_bind_address(bind_addr)
        .with_identity(identity)
        .build();

    let server = Endpoint::server(config).context("Failed to create server")?;

    let sessions: SessionMap = Arc::new(SessionTable::new());

    // [docs/30 WS-G(6) · docs/10 §10.12] Exporter `/metrics` sidecar.
    //
    // Sebelum ini sidecar satu-satunya proses NYX tanpa visibilitas metrik, dan
    // kegagalannya SENYAP: klien yang tidak bisa handshake jatuh ke WSS
    // (`web/src/lib/transportMode.ts`) tanpa error di mana pun. Loopback saja
    // (`parse_metrics_addr` menolak alamat non-loopback).
    let metrics = Arc::new(TransportMetrics::new());
    let metrics_addr_raw =
        std::env::var("TRANSPORT_METRICS_ADDR").unwrap_or_else(|_| "127.0.0.1:9465".to_string());
    match parse_metrics_addr(&metrics_addr_raw) {
        Ok(Some(addr)) => {
            let metrics_task = metrics.clone();
            let sessions_task = sessions.clone();
            tokio::spawn(async move { serve_metrics(addr, metrics_task, sessions_task).await });
            info!("📊 Metrik sidecar: http://{}/metrics (loopback)", addr);
        }
        Ok(None) => info!(
            "📊 Metrik sidecar dimatikan (TRANSPORT_METRICS_ADDR={:?})",
            metrics_addr_raw
        ),
        Err(reason) => {
            // Alamat salah BUKAN alasan mematikan transport: klien tetap dilayani.
            // Tetapi visibilitas hilang, jadi ini error — dan alert
            // `NyxTransportSidecarDown` (up == 0) yang menutupnya.
            error!("📊 Metrik sidecar TIDAK aktif: {}", reason);
        }
    }

    // Redis
    let redis_client = redis::Client::open(redis_url.clone())?;
    let pub_conn = redis_client.get_multiplexed_tokio_connection().await?;
    let redis_url_clone = redis_url.clone();
    let sessions_clone = sessions.clone();
    let metrics_downstream = metrics.clone();
    tokio::spawn(async move {
        loop {
            let mut pubsub = match redis::Client::open(redis_url_clone.clone()) {
                Ok(client) => match client.get_async_pubsub().await {
                    Ok(ps) => ps,
                    Err(e) => {
                        error!("Failed to get async pubsub: {:?}. Retrying in 3s...", e);
                        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                        continue;
                    }
                },
                Err(e) => {
                    error!("Failed to open redis client: {:?}. Retrying in 3s...", e);
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    continue;
                }
            };

            if let Err(e) = pubsub.subscribe("nyx:downstream").await {
                error!(
                    "Failed to subscribe to nyx:downstream: {:?}. Retrying in 3s...",
                    e
                );
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                continue;
            }

            info!("Successfully subscribed to nyx:downstream");
            let mut stream = pubsub.on_message();

            while let Some(msg) = stream.next().await {
                let payload: String = match msg.get_payload() {
                    Ok(p) => p,
                    Err(_) => {
                        metrics_downstream.downstream(DownstreamOutcome::Dropped);
                        continue;
                    }
                };

                let down_msg: DownstreamMessage = match serde_json::from_str(&payload) {
                    Ok(m) => m,
                    Err(_) => {
                        metrics_downstream.downstream(DownstreamOutcome::Dropped);
                        continue;
                    }
                };

                let payload_bytes =
                    match data_encoding::BASE64URL_NOPAD.decode(down_msg.payload.as_bytes()) {
                        Ok(b) => b,
                        Err(_) => match data_encoding::BASE64.decode(down_msg.payload.as_bytes()) {
                            Ok(b) => b,
                            Err(_) => {
                                metrics_downstream.downstream(DownstreamOutcome::Dropped);
                                continue;
                            }
                        },
                    };

                // `delivered` = jumlah sesi yang cocok untuk pesan ini; 0 berarti
                // perangkat sudah lepas (bukan kegagalan) dan itu dibedakan di metrik.
                let mut delivered = 0usize;

                // [AUDIT group fan-out] Satu frame dapat membawa `user_ids`;
                // helper murni menangani dedupe dan fallback frame lama.
                let user_ids = downstream_user_ids(&down_msg.user_id, down_msg.user_ids.as_deref());
                // Satu iterasi registry untuk seluruh daftar penerima; bukan
                // satu pemindaian penuh per anggota grup.
                for (_, conn) in
                    sessions_clone.matching_users(&user_ids, down_msg.device_id.as_deref())
                {
                    delivered += 1;
                    if down_msg.op_code == KICK_OPCODE {
                        spawn_kick(conn.clone(), payload_bytes.clone());
                        continue;
                    }
                    metrics_downstream.add_bytes(Direction::Out, (5 + payload_bytes.len()) as u64);
                    spawn_downstream(
                        conn.clone(),
                        down_msg.op_code,
                        payload_bytes.clone(),
                        down_msg.is_datagram,
                    );
                }
                metrics_downstream.downstream(if delivered > 0 {
                    DownstreamOutcome::Delivered
                } else {
                    DownstreamOutcome::NoSession
                });
            }

            warn!("Redis downstream stream ended. Attempting to reconnect in 3s...");
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
    });

    info!("WebTransport Sidecar Listening on 33333");

    let server = Arc::new(server);

    loop {
        let incoming = server.accept().await;
        let sessions = sessions.clone();
        let pub_conn = pub_conn.clone();
        let jwt_secret = jwt_secret.clone();
        let at_rest_pepper = at_rest_pepper.clone();
        let metrics = metrics.clone();

        tokio::spawn(async move {
            match incoming.await {
                Ok(req) => {
                    // 1. Extract Ticket from URL (Hybrid Auth for Brave/Safari)
                    let full_path = req.path();
                    let mut ticket = TicketAuth::default();

                    if let Ok(base_url) = url::Url::parse("https://localhost") {
                        if let Ok(url) = base_url.join(full_path) {
                            for (key, value) in url.query_pairs() {
                                if key == "ticket" {
                                    let mut val = Validation::new(jsonwebtoken::Algorithm::HS256);
                                    val.validate_exp = true;
                                    val.required_spec_claims.insert("exp".to_string());

                                    match decode::<Claims>(
                                        &*value,
                                        &DecodingKey::from_secret(jwt_secret.as_bytes()),
                                        &val,
                                    ) {
                                        Ok(token_data) => {
                                            ticket.user_id =
                                                token_data.claims.id.or(token_data.claims.sub);
                                            ticket.device_id = token_data.claims.device_id;
                                            ticket.iat = token_data.claims.iat;
                                        }
                                        // Tiket di URL yang tidak sah tidak menggagalkan sesi
                                        // (klien jatuh ke auth stream bidi), tetapi harus
                                        // TERLIHAT: penerbitan tiket yang rusak setelah deploy
                                        // membuat semua klien memakai jalur lambat tanpa error.
                                        Err(_) => metrics.auth_failed(AuthFailure::TicketInvalid),
                                    }
                                    break;
                                }
                            }
                        }
                    }

                    match req.accept().await {
                        Ok(conn) => {
                            metrics.connection(ConnectionOutcome::Accepted);
                            if let Err(e) = handle_connection(
                                conn,
                                sessions,
                                pub_conn,
                                jwt_secret,
                                at_rest_pepper,
                                ticket,
                                metrics.clone(),
                            )
                            .await
                            {
                                warn!("Conn error: {:?}", e);
                            }
                        }
                        Err(e) => {
                            // Handshake gagal setelah koneksi masuk (klien membatalkan,
                            // sertifikat tidak cocok dengan pin, versi QUIC tidak sama).
                            metrics.connection(ConnectionOutcome::Rejected);
                            warn!("Accept conn error: {:?}", e);
                        }
                    }
                }
                Err(e) => {
                    metrics.connection(ConnectionOutcome::Failed);
                    warn!("Incoming error: {:?}", e);
                }
            }
        });
    }
}

async fn handle_connection(
    conn: Connection,
    sessions: SessionMap,
    mut pub_conn: redis::aio::MultiplexedConnection,
    jwt_secret: String,
    at_rest_pepper: String,
    ticket: TicketAuth,
    metrics: Arc<TransportMetrics>,
) -> Result<()> {
    let TicketAuth {
        user_id: ticket_user_id,
        device_id: ticket_device_id,
        iat: ticket_iat,
    } = ticket;
    let (user_id, device_id, auth_method, auth_iat) = if let (Some(uid), Some(did)) =
        (ticket_user_id, ticket_device_id)
    {
        info!("User {} authenticated via URL Ticket", uid);
        (uid, did, AuthMethod::Ticket, ticket_iat)
    } else {
        // Fallback: First bidirectional stream is for Authentication
        let (mut _auth_send, mut auth_recv) = conn.accept_bi().await.context("auth_accept_bi")?;

        let mut auth_header = [0u8; 5];
        let mut read_bytes = 0;
        while read_bytes < 5 {
            let n = auth_recv
                .read(&mut auth_header[read_bytes..])
                .await
                .context("auth_header")?
                .unwrap_or(0);
            if n == 0 {
                break;
            }
            read_bytes += n;
        }

        let auth_length = u32::from_be_bytes([
            auth_header[1],
            auth_header[2],
            auth_header[3],
            auth_header[4],
        ]) as usize;
        if auth_length > 4096 {
            metrics.auth_failed(AuthFailure::TokenTooLarge);
            return Err(anyhow::anyhow!("Token too large"));
        }

        let mut token_bytes = vec![0u8; auth_length];
        read_bytes = 0;
        while read_bytes < auth_length {
            let n = auth_recv
                .read(&mut token_bytes[read_bytes..])
                .await
                .context("auth_token")?
                .unwrap_or(0);
            if n == 0 {
                break;
            }
            read_bytes += n;
        }

        let token = String::from_utf8(token_bytes).unwrap_or_default();
        let mut val = Validation::new(jsonwebtoken::Algorithm::HS256);
        val.validate_exp = true;
        val.required_spec_claims.insert("exp".to_string());

        let token_data = match decode::<Claims>(
            &token,
            &DecodingKey::from_secret(jwt_secret.as_bytes()),
            &val,
        ) {
            Ok(data) => data,
            Err(e) => {
                metrics.auth_failed(AuthFailure::BwhInvalid);
                warn!("JWT Decode failed: {}", e);
                return Err(anyhow::anyhow!("Unauthorized"));
            }
        };

        let auth_iat = token_data.claims.iat;
        let uid = match token_data.claims.id.or(token_data.claims.sub) {
            Some(id) => id,
            None => {
                metrics.auth_failed(AuthFailure::NoIdentifier);
                warn!("JWT missing id/sub claim");
                return Err(anyhow::anyhow!("Unauthorized: Missing ID"));
            }
        };
        let did = token_data
            .claims
            .device_id
            .unwrap_or_else(|| "unknown".to_string());
        info!("User {} authenticated via BWH-V1 Stream", uid);
        (uid, did, AuthMethod::Bwh, auth_iat)
    };

    // [AUDIT recovery] Tolak access token yang terbit sebelum recovery. Node
    // menegakkan watermark ini di REST/WSS; tanpa cek di sini token lama masih
    // bisa membuka WebTransport dan mengusir sesi perangkat baru.
    if let Some(iat) = auth_iat {
        if is_token_revoked(&mut pub_conn, &at_rest_pepper, &user_id, iat).await {
            metrics.auth_failed(AuthFailure::Revoked);
            warn!(
                "Token user {} terbit sebelum recovery akun — ditolak",
                user_id
            );
            return Err(anyhow::anyhow!("Unauthorized: session revoked"));
        }
    }

    // Tepat satu hitungan per sesi: jalur tiket dan jalur cadangan saling eksklusif.
    metrics.authenticated(auth_method);
    info!(
        "User {} (device {}) finalized authentication",
        user_id, device_id
    );

    // [audit pass 4, ditutup 2026-11-03] Enforce "One User, One Active Device"
    // secara ATOMIK. Dulu kick-lalu-insert adalah dua langkah terpisah: dua
    // AUTH bersamaan untuk user yang sama bisa sama-sama tidak melihat sesi
    // lawan (belum di-insert) dan keduanya lolos. `replace_user` memegang lock
    // per user selama find+remove+insert, jadi pemenang terakhir adalah
    // satu-satunya sesi hidup (uji konkuren di `sessions.rs`).
    let session_uuid = uuid::Uuid::new_v4().to_string();
    let session_key = format!("{}:{}:{}", user_id, device_id, session_uuid);

    let conn = Arc::new(conn);
    for (old_key, old_conn) in sessions.replace_user(&user_id, session_key.clone(), conn.clone()) {
        metrics.session_kicked();
        info!("Kicking existing session for user {}: {}", user_id, old_key);
        // Close with reason (1000 is generic closure, could use a custom app code)
        old_conn.close(1000u32.into(), b"Logged in on another device");
    }

    // 2. Continuous Bidirectional Stream Loop (for Handshakes, etc.)
    let c_bi = conn.clone();
    let user_id_bi = user_id.clone();
    let device_id_bi = device_id.clone();
    let p_bi = pub_conn.clone();
    let metrics_bi = metrics.clone();
    tokio::spawn(async move {
        while let Ok((mut send, mut recv)) = c_bi.accept_bi().await {
            let mut p = p_bi.clone();
            let uid = user_id_bi.clone();
            let did = device_id_bi.clone();
            let metrics_stream = metrics_bi.clone();
            tokio::spawn(async move {
                let mut header = [0u8; 5];
                let mut head_read = 0;
                while head_read < 5 {
                    match recv.read(&mut header[head_read..]).await {
                        Ok(Some(n)) if n > 0 => head_read += n,
                        _ => return, // Stream closed or error
                    }
                }

                let op_code = header[0];
                let length =
                    u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;

                // [docs/30 WS-G(5)] Keputusan dipakai bersama jalur
                // uni/datagram: CHAFF dibuang, > 32 KB ditolak, HELLO
                // dikenali — semuanya lewat `protocol::classify_inbound`.
                let header_kind = classify_inbound(op_code, length, MAX_BIDI_PAYLOAD_BYTES);
                match header_kind {
                    // CHAFF = padding penyamaran trafik (8 KB per ping).
                    // Selalu dibuang; hitungannya sendiri berguna: turun ke 0
                    // di tengah koneksi aktif berarti cover traffic klien mati.
                    InboundHeader::Chaff => {
                        metrics_stream.rejected(RejectReason::Chaff);
                        return;
                    }
                    InboundHeader::TooLarge => {
                        metrics_stream.rejected(RejectReason::TooLarge);
                        warn!("Payload too large: {} bytes", length);
                        return;
                    }
                    InboundHeader::Hello | InboundHeader::Message => {}
                }

                let mut payload = vec![0u8; length];
                let mut read = 0;
                while read < length {
                    match recv.read(&mut payload[read..]).await {
                        Ok(Some(n)) if n > 0 => read += n,
                        _ => break,
                    }
                }

                if read == length {
                    // Mulai stopwatch ingress: frame utuh sudah diterima.
                    // Yang diukur adalah pekerjaan sidecar (parse murni →
                    // publish Redis), bukan waktu tunggu klien — jadi
                    // timer dimulai SETELAH pembacaan selesai.
                    let ingress_started = std::time::Instant::now();

                    // [docs/29 §5.6] Negosiasi kapabilitas: transport-local,
                    // TIDAK diteruskan ke Redis/Node. Balas dengan versi
                    // server + irisan kapabilitas.
                    if header_kind == InboundHeader::Hello {
                        match parse_transport_hello(&payload) {
                            Some(hello) => {
                                let reply = hello_reply_payload(&hello.caps);
                                let _ = send.write_all(&hello_reply_frame(&reply)).await;
                                info!(
                                    "HELLO dari user {} (v{}, {} cap) → dijawab {} cap",
                                    uid,
                                    hello.v,
                                    hello.caps.len(),
                                    parse_transport_hello(&reply)
                                        .map(|r| r.caps.len())
                                        .unwrap_or(0)
                                );
                            }
                            None => {
                                warn!("HELLO tidak sah dari user {} — diabaikan (legacy)", uid);
                            }
                        }
                        return;
                    }

                    let b64_payload = data_encoding::BASE64URL_NOPAD.encode(&payload);
                    let msg = UpstreamMessage {
                        user_id: uid,
                        device_id: did,
                        op_code,
                        payload: b64_payload,
                    };

                    if let Ok(json) = serde_json::to_string(&msg) {
                        let channel = format!("nyx:upstream:{}", op_code);
                        let published: Result<(), _> = p.publish(channel, json).await;
                        // Dihitung hanya bila Redis BENAR-BENAR menerima: garis
                        // datar di dashboard karena itu berarti Redis/bridge
                        // bermasalah, bukan "tidak ada trafik".
                        if published.is_ok() {
                            metrics_stream.relay_published(MetricsPath::Bidi);
                            metrics_stream.add_bytes(Direction::In, payload.len() as u64);
                            metrics_stream.ingress_seconds(ingress_started.elapsed().as_secs_f64());
                        }

                        // For HANDSHAKE, send back immediate ACK to client
                        if op_code == HANDSHAKE_OPCODE {
                            let ack_frame = [ACK_OPCODE, 0, 0, 0, 0]; // ACK OpCode + 0 length
                            let _ = send.write_all(&ack_frame).await;
                        }
                    }
                }
            });
        }
    });

    // 3. Unidirectional Stream Loop (for legacy/bulk data)
    let c2 = conn.clone();
    let user_id2 = user_id.clone();
    let device_id2 = device_id.clone();
    let p2 = pub_conn.clone();
    let metrics_uni = metrics.clone();
    tokio::spawn(async move {
        while let Ok(mut stream) = c2.accept_uni().await {
            let mut p = p2.clone();
            let uid = user_id2.clone();
            let did = device_id2.clone();
            let metrics_stream2 = metrics_uni.clone();
            tokio::spawn(async move {
                // [AUDIT PASS 4 — N4-03] Batas 32 KB berlaku juga di jalur uni.
                // Dulu seluruh stream dibaca ke `Vec` tanpa cap (klien
                // terautentikasi bisa menahan memori sidecar dengan banyak
                // stream) dan payload >32 KB tetap diteruskan ke
                // `nyx:upstream:*` — padahal kontraknya batas keras 32 KB.
                // Sekarang baca berhenti di header + payload maksimum + 1 byte,
                // lalu parser dipanggil dengan batas payload yang sama, sehingga
                // frame ber-`len` > 32 KB menjadi TooLarge.
                //
                // [AUDIT PASS 5 — N5-04] Koreksi klaim komentar sebelumnya: parser
                // hanya membaca FRAME PERTAMA. Frame yang `len`-nya ≤ batas tetapi
                // diikuti byte tambahan tetap dianggap utuh dan byte sisanya
                // diabaikan (bukan ditolak) — perilaku lama yang disengaja karena
                // jalur uni memang satu frame per stream.
                let uni_read_limit = FRAME_HEADER_BYTES + MAX_BIDI_PAYLOAD_BYTES + 1;
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                while let Ok(Some(n)) = stream.read(&mut chunk).await {
                    let remaining = uni_read_limit.saturating_sub(buffer.len());
                    if remaining == 0 {
                        break;
                    }
                    let take = n.min(remaining);
                    buffer.extend_from_slice(&chunk[..take]);
                    // Buffer penuh (atau stream masih mengirim setelah batas):
                    // berhenti membaca, biarkan parser memutuskan TooLarge.
                    if take < n || buffer.len() >= uni_read_limit {
                        break;
                    }
                }
                // Stopwatch ingress dimulai setelah stream selesai dibaca
                // (lihat jalur bidi: waktu tunggu klien bukan bagian dari
                // latensi yang diukur).
                let ingress_started = std::time::Instant::now();

                // [docs/30 WS-G(5)] Parser murni untuk buffer utuh: CHAFF,
                // HELLO, dan frame terpotong TIDAK pernah diteruskan ke
                // `nyx:upstream:*` (opcode transport-local bocor = regresi).
                // [AUDIT PASS 4 — N4-03] Batas payload yang sama dengan jalur
                // bidi (dulu `usize::MAX` = tanpa batas untuk jalur ini).
                match parse_inbound_frame(&buffer, MAX_BIDI_PAYLOAD_BYTES) {
                    InboundFrame::Forward { op_code, payload } => {
                        let b64_payload = data_encoding::BASE64URL_NOPAD.encode(payload);

                        let msg = UpstreamMessage {
                            user_id: uid,
                            device_id: did,
                            op_code,
                            payload: b64_payload,
                        };

                        if let Ok(json) = serde_json::to_string(&msg) {
                            let channel = format!("nyx:upstream:{}", op_code);
                            let published: Result<(), _> = p.publish(channel, json).await;
                            if published.is_ok() {
                                metrics_stream2.relay_published(MetricsPath::Uni);
                                metrics_stream2.add_bytes(Direction::In, payload.len() as u64);
                                metrics_stream2
                                    .ingress_seconds(ingress_started.elapsed().as_secs_f64());
                            }
                        }
                    }
                    // [docs/29 §5.6] HELLO hanya sah di stream BIDI (butuh
                    // balasan irisan kapabilitas).
                    InboundFrame::Hello(_) => {
                        metrics_stream2.rejected(RejectReason::HelloWrongPath);
                        warn!(
                            "HELLO di stream uni dari user {} — diabaikan (harus bidi)",
                            uid
                        );
                    }
                    other => metrics_stream2.rejected(match other {
                        InboundFrame::Chaff => RejectReason::Chaff,
                        InboundFrame::TooLarge => RejectReason::TooLarge,
                        // `Incomplete`/`Truncated`: frame terpotong — bukan
                        // sesuatu yang "ditunggu", jadi terhitung sebagai rusak.
                        _ => RejectReason::Malformed,
                    }),
                }
            });
        }
    });

    let c3 = conn.clone();
    let user_id3 = user_id.clone();
    let device_id3 = device_id.clone();
    let mut p3 = pub_conn.clone();
    let metrics_dgram = metrics.clone();
    tokio::spawn(async move {
        while let Ok(datagram) = c3.receive_datagram().await {
            // Datagram tiba utuh: receipt-nya sendiri sudah awal stopwatch.
            let ingress_started = std::time::Instant::now();
            // [docs/30 WS-G(5)] Parser murni yang sama dengan jalur uni.
            match parse_inbound_frame(&datagram, usize::MAX) {
                InboundFrame::Forward { op_code, payload } => {
                    let b64_payload = data_encoding::BASE64URL_NOPAD.encode(payload);

                    let msg = UpstreamMessage {
                        user_id: user_id3.clone(),
                        device_id: device_id3.clone(),
                        op_code,
                        payload: b64_payload,
                    };

                    if let Ok(json) = serde_json::to_string(&msg) {
                        let channel = format!("nyx:upstream:{}", op_code);
                        let published: Result<(), _> = p3.publish(channel, json).await;
                        if published.is_ok() {
                            metrics_dgram.relay_published(MetricsPath::Datagram);
                            metrics_dgram.add_bytes(Direction::In, payload.len() as u64);
                            metrics_dgram.ingress_seconds(ingress_started.elapsed().as_secs_f64());
                        }
                    }
                }
                // [docs/29 §5.6] HELLO tidak pernah valid di datagram
                // (tidak ada balasan di jalur ini) — jangan diteruskan.
                InboundFrame::Hello(_) => {
                    metrics_dgram.rejected(RejectReason::HelloWrongPath);
                    warn!(
                        "HELLO di datagram dari user {} — diabaikan (harus bidi)",
                        user_id3
                    );
                }
                other => metrics_dgram.rejected(match other {
                    InboundFrame::Chaff => RejectReason::Chaff,
                    InboundFrame::TooLarge => RejectReason::TooLarge,
                    _ => RejectReason::Malformed,
                }),
            }
        }
    });

    conn.closed().await;
    sessions.remove(&session_key);

    // Notify Node.js backend about disconnect (OpCode 99)
    let disconnect_msg = UpstreamMessage {
        user_id: user_id.clone(),
        device_id: device_id.clone(),
        op_code: 99,
        payload: "".to_string(),
    };
    if let Ok(json) = serde_json::to_string(&disconnect_msg) {
        let _: Result<(), _> = pub_conn.publish("nyx:upstream:99", json).await;
    }

    info!("User {} (device {}) disconnected", user_id, device_id);
    Ok(())
}

// ============================================================================
// [docs/30 WS-G(6)] Exporter metrik sidecar
// ============================================================================
//
// HTTP/1.1 minimal tanpa dependensi baru: satu permintaan per koneksi,
// `GET /metrics` saja. Sengaja tidak memakai crate web: permukaan yang kecil
// berarti tidak ada parser/tempat sampah baru di proses yang menyentuh trafik
// mentah klien.
//
// Loopback HANYA (dijamin `parse_metrics_addr`); nginx tidak mem-proxy jalur ini.
async fn serve_metrics(
    addr: std::net::SocketAddr,
    metrics: Arc<TransportMetrics>,
    sessions: SessionMap,
) {
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(e) => {
            error!("📊 metrik tidak bisa listen di {}: {}", addr, e);
            return;
        }
    };

    loop {
        let (mut stream, _peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(e) => {
                warn!("📊 accept metrik gagal: {}", e);
                continue;
            }
        };

        let metrics = metrics.clone();
        let sessions = sessions.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};

            let mut buffer = [0u8; 1024];
            let read = match stream.read(&mut buffer).await {
                Ok(read) => read,
                Err(_) => return,
            };
            let request = String::from_utf8_lossy(&buffer[..read]);
            let request_line = request.lines().next().unwrap_or_default();

            let response = if request_line.starts_with("GET /metrics") {
                // Gauge sesi dibaca dari map sesi pada saat scrape: itu satu-satunya
                // angka yang tidak bisa melenceng (lihat `set_active_sessions`).
                metrics.set_active_sessions(sessions.len());
                let body = metrics.render();
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/plain; version=0.0.4; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
            } else if request_line.starts_with("GET ") {
                "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    .to_string()
            } else {
                "HTTP/1.1 405 Method Not Allowed\r\nallow: GET\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_string()
            };

            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        });
    }
}

#[cfg(test)]
mod cert_tests {
    use super::{
        identity_tag, local_cert_is_usable, token_revoked_by_watermark, tokens_revoked_after_key,
        LOCAL_CERT_VALIDITY_DAYS,
    };

    #[test]
    fn identity_tag_matches_node_hmac_key() {
        // Dihitung dengan Node: createHmac('sha256', 'test-pepper')
        //   .update('redis:v1:u1').digest('hex')
        assert_eq!(
            identity_tag("test-pepper", "u1"),
            "5a54299567d46d2779611b68dc6fec951016b6dbb4d392235958be655c889ddb"
        );
        assert_eq!(
            tokens_revoked_after_key("test-pepper", "u1"),
            "tokens_revoked_after:5a54299567d46d2779611b68dc6fec951016b6dbb4d392235958be655c889ddb"
        );
    }

    #[test]
    fn watermark_rejects_older_tokens_only() {
        assert!(token_revoked_by_watermark(
            1_700_000_099,
            Some("1700000100")
        ));
        assert!(!token_revoked_by_watermark(
            1_700_000_100,
            Some("1700000100")
        ));
        assert!(!token_revoked_by_watermark(
            1_700_000_101,
            Some("1700000100")
        ));
        assert!(!token_revoked_by_watermark(1_700_000_099, None));
        assert!(!token_revoked_by_watermark(
            1_700_000_099,
            Some("bukan-angka")
        ));
    }

    /// Bangun sertifikat self-signed dengan offset validitas relatif ke sekarang.
    fn cert_with_offsets(not_before: time::Duration, not_after: time::Duration) -> Vec<u8> {
        let mut params =
            rcgen::CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()])
                .expect("params");
        let now = time::OffsetDateTime::now_utc();
        params.not_before = now + not_before;
        params.not_after = now + not_after;
        let key_pair = rcgen::KeyPair::generate().expect("keypair");
        params.self_signed(&key_pair).expect("cert").der().to_vec()
    }

    #[test]
    fn fresh_local_cert_is_reused() {
        let cert = cert_with_offsets(
            -time::Duration::days(1),
            time::Duration::days(LOCAL_CERT_VALIDITY_DAYS),
        );
        assert!(local_cert_is_usable(&cert).is_ok());
    }

    #[test]
    fn expired_cert_is_rotated() {
        // Sertifikat warisan dari disk: kedaluwarsa beberapa hari lalu.
        let cert = cert_with_offsets(-time::Duration::days(30), -time::Duration::days(20));
        let err = local_cert_is_usable(&cert).expect_err("harus ditolak");
        assert!(err.contains("kedaluwarsa"), "alasan: {err}");
    }

    #[test]
    fn cert_near_expiry_is_rotated() {
        // Masih valid, tetapi sisa < margin rotasi (1 hari).
        let cert = cert_with_offsets(-time::Duration::days(10), time::Duration::hours(5));
        let err = local_cert_is_usable(&cert).expect_err("harus ditolak");
        assert!(err.contains("margin rotasi"), "alasan: {err}");
    }

    #[test]
    fn cert_with_span_over_webtransport_limit_is_rotated() {
        // Rentang 30 hari > batas keras Chrome (14 hari).
        let cert = cert_with_offsets(-time::Duration::days(1), time::Duration::days(29));
        let err = local_cert_is_usable(&cert).expect_err("harus ditolak");
        assert!(err.contains("batas WebTransport"), "alasan: {err}");
    }

    #[test]
    fn not_yet_valid_cert_is_rotated() {
        let cert = cert_with_offsets(time::Duration::days(2), time::Duration::days(9));
        let err = local_cert_is_usable(&cert).expect_err("harus ditolak");
        assert!(err.contains("notBefore"), "alasan: {err}");
    }

    #[test]
    fn garbage_bytes_are_rotated_not_fatal() {
        let err = local_cert_is_usable(b"not a certificate").expect_err("harus ditolak");
        assert!(err.contains("tidak bisa di-parse"), "alasan: {err}");
    }
}
