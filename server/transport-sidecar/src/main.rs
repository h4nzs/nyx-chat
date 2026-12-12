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
// Clients send HELLO (opcode 0x0B) on the bidi control stream after
// authenticating; the sidecar replies with the INTERSECTION of capabilities both
// sides understand, and does NOT forward this frame to Redis/Node (pure
// transport control). Old clients/sidecars neither send nor answer it → treated
// as legacy (empty list) with no behavior change.
//
// The pure decision (HELLO + `[opcode][len:u32 BE][payload]` frames) lives in
// the lib crate `protocol.rs` so it can be tested/fuzzed without a real
// WebTransport socket (`cargo test`, `cargo run --release --bin fuzz-framing`).
// Its numeric contract stays in sync with `packages/shared/src/transport.ts`.
use transport_sidecar::protocol::{
    classify_inbound, downstream_user_ids, hello_reply_frame, hello_reply_payload, kick_frame,
    parse_inbound_frame, parse_transport_hello, InboundFrame, InboundHeader, ACK_OPCODE,
    FRAME_HEADER_BYTES, HANDSHAKE_OPCODE, KICK_OPCODE, MAX_BIDI_PAYLOAD_BYTES,
};
use transport_sidecar::sessions::SessionTable;

// [docs/30 WS-G(6)] Transport metrics. Definition + rendering live in the lib
// crate (`src/metrics.rs`, pure & tested without a socket); this file only has
// the I/O path.
use transport_sidecar::metrics::{
    parse_metrics_addr, AuthFailure, AuthMethod, ConnectionOutcome, Direction, DownstreamOutcome,
    Path as MetricsPath, RejectReason, TransportMetrics,
};

/// Hard WebTransport limit for `serverCertificateHashes`: Chrome rejects a
/// certificate whose validity span is > 14 days (and rejects one already expired).
const WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS: i64 = 14;
/// Validity of the local certificate we issue (10 days, per the specification).
const LOCAL_CERT_VALIDITY_DAYS: i64 = 10;
/// Rotate early: a certificate with < 1 day left is considered due for replacement.
const LOCAL_CERT_ROTATE_MARGIN_HOURS: i64 = 24;

const CERT_PATH: &str = "transport_cert.der";
const KEY_PATH: &str = "transport_key.der";

/// Is the stored certificate still usable for local WebTransport?
/// Returns `Err(reason)` when it must be rotated — the reason is logged.
fn local_cert_is_usable(cert_der: &[u8]) -> std::result::Result<(), String> {
    let (_, cert) = x509_parser::parse_x509_certificate(cert_der)
        .map_err(|e| format!("cannot parse DER: {e}"))?;
    let validity = cert.validity();
    let not_before = validity.not_before.timestamp();
    let not_after = validity.not_after.timestamp();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let span_days = (not_after - not_before) / 86_400;

    if span_days > WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS {
        return Err(format!(
            "validity span {} days > WebTransport limit {} days",
            span_days, WEBTRANSPORT_MAX_CERT_VALIDITY_DAYS
        ));
    }
    if now < not_before {
        return Err("notBefore is in the future (clock skew?)".to_string());
    }
    if now > not_after {
        return Err(format!(
            "expired {} hours ago",
            (now - not_after) / 3600
        ));
    }
    let remaining_hours = (not_after - now) / 3600;
    if remaining_hours < LOCAL_CERT_ROTATE_MARGIN_HOURS {
        return Err(format!("{} hours left (< rotation margin)", remaining_hours));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct Claims {
    id: Option<String>,
    sub: Option<String>,
    #[serde(rename = "deviceId")]
    device_id: Option<String>,
    /// Token kind: `access`, `refresh`, `transport`, `ohttp`.
    ///
    /// Access and refresh tokens share `JWT_SECRET`, so a signature check alone
    /// would let a 30-day refresh token open this data plane. The gate requires
    /// the exact kind instead.
    typ: Option<String>,
    /// Token id, checked against the API's `revoked_jti:<jti>` blacklist.
    jti: Option<String>,
    /// JWT issue time (seconds), used by the account recovery watermark.
    iat: Option<i64>,
}

/// Exact-kind check for a token that is about to open a stream. `None` (a
/// token minted before `typ` existed) never matches, so an old credential has
/// to be re-issued instead of being silently accepted.
fn token_type_is(claims: &Claims, expected: &str) -> bool {
    claims.typ.as_deref() == Some(expected)
}

/// Token kinds accepted by each entry path.
const TICKET_TOKEN_TYPE: &str = "transport";
const AUTH_STREAM_TOKEN_TYPE: &str = "access";

/// HMAC-SHA256(pepper, `redis:v1:<userId>`) — same as `identityTag()` in
/// `server/src/utils/redisIdentity.ts`. The watermark key must be identical in
/// Node and the sidecar; a different pepper = the watermark is invisible (fail-open).
fn identity_tag(pepper: &str, user_id: &str) -> String {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, pepper.as_bytes());
    let tag = ring::hmac::sign(&key, format!("redis:v1:{user_id}").as_bytes());
    data_encoding::HEXLOWER.encode(tag.as_ref())
}

fn tokens_revoked_after_key(pepper: &str, user_id: &str) -> String {
    format!("tokens_revoked_after:{}", identity_tag(pepper, user_id))
}

/// `true` only when the watermark exists and the token was issued before it.
/// A corrupt watermark value is treated as absent (same behavior as Node).
fn token_revoked_by_watermark(iat: i64, watermark: Option<&str>) -> bool {
    let Some(raw) = watermark else {
        return false;
    };
    match raw.trim().parse::<i64>() {
        Ok(revoked_at) => iat < revoked_at,
        Err(_) => false,
    }
}

/// The at-rest pepper must match the Node process. Dev uses the same fallback
/// (`dev-pepper:<JWT_SECRET>`) so the local sidecar and API still agree.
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
            "NYX_AT_REST_PEPPER must be set in production so the recovery watermark matches the API"
        ));
    }
    warn!(
        "NYX_AT_REST_PEPPER is not set — the sidecar uses the dev fallback derived from JWT_SECRET (same as the API)"
    );
    Ok(format!("dev-pepper:{jwt_secret}"))
}

/// `true` when the API has blacklisted this exact token id (logout, session
/// revocation). Key shape matches `server/src/utils/sessionUtils.ts`.
async fn is_jti_revoked(
    redis: &mut redis::aio::MultiplexedConnection,
    jti: Option<&str>,
) -> bool {
    let Some(jti) = jti else {
        return false;
    };
    let key = format!("revoked_jti:{jti}");
    match redis.get::<_, Option<String>>(key).await {
        // A Redis error must not turn a revoked credential into a live one, but
        // the existing contract is fail-open for infrastructure outages (the
        // Node gate does the same); the access-token TTL bounds the exposure.
        Ok(value) => value.is_some(),
        Err(e) => {
            warn!("cannot read the revoked_jti blacklist (fail-open): {e}");
            false
        }
    }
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
            // Parity with the Node authGate: Redis down does not kill sessions.
            warn!("cannot read the recovery watermark (fail-open): {e}");
            false
        }
    }
}

#[derive(Default)]
struct TicketAuth {
    user_id: Option<String>,
    device_id: Option<String>,
    iat: Option<i64>,
    jti: Option<String>,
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
    /// [AUDIT group fan-out] Recipient list for one Redis publish. Absent =
    /// an old/1:1 frame; `user_id` is still used so rolling upgrades stay compatible.
    #[serde(default)]
    user_ids: Option<Vec<String>>,
    device_id: Option<String>,
    op_code: u8,
    is_datagram: bool,
    payload: String,
}

/// Send KICK: frame first, then close the connection. The frame shape lives in
/// `protocol::kick_frame` so it is identical on every downstream path.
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

/// Wrap the payload with the opcode+length header and send it over uni/datagram.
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

/// Key: `"user_id:device_id:session_uuid"`. Per-user session replacement is
/// done atomically in `SessionTable::replace_user` (`sessions.rs`).
type SessionMap = Arc<SessionTable<Arc<Connection>>>;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();
    let _ = dotenv();

    // [AUDIT 2026-10-24] Fail-closed: do NOT use a default. A literal "secret"
    // fallback used to be used when env was missing, so the sidecar still started
    // (while the Node server refused to boot) and accepted HS256 signed with the
    // public key in the repo → impersonation of anyone.
    let jwt_secret = std::env::var("JWT_SECRET")
        .context("JWT_SECRET must be set (the sidecar has no fallback value)")?;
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

        // Print the ABSOLUTE path: the certificate is read relative to cwd, so
        // running the sidecar from another directory produces a DIFFERENT
        // certificate (hash differs from the one pinned in web/.env) — a real
        // source of confusion.
        let cert_abs = std::env::current_dir()
            .map(|d| d.join(cert_path).display().to_string())
            .unwrap_or_else(|_| cert_path.to_string());
        info!("Local certificate: {} (read relative to cwd)", cert_abs);

        // Reuse the old certificate ONLY when it is still valid now, its span is
        // ≤ the WebTransport limit, and its remaining lifetime is still past the
        // margin. Without this check, a stored 10-day certificate would keep being
        // used after expiry → EVERY WebTransport connection is rejected by Chrome
        // (QUIC_TLS_CERTIFICATE_UNKNOWN) and clients silently fall back to
        // WebSocket. Automatic rotation = the `VITE_TRANSPORT_CERT_HASH` pin always
        // points at the certificate the server actually serves.
        let existing = match (std::fs::read(cert_path), std::fs::read(key_path)) {
            (Ok(cert_der), Ok(key_der)) => match local_cert_is_usable(&cert_der) {
                Ok(()) => {
                    info!("Loading existing certificate from files...");
                    Some((cert_der, key_der))
                }
                Err(reason) => {
                    warn!("Stored certificate is not usable ({}). A new certificate will be created.", reason);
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
        "Make sure web/.env → VITE_TRANSPORT_CERT_HASH matches the hash above, then restart `vite dev`."
    );

    let port: u16 = std::env::var("TRANSPORT_PORT")
        .unwrap_or_else(|_| "33333".to_string())
        .parse()
        .expect("TRANSPORT_PORT must be a valid port number");

    let bind_addr: std::net::SocketAddr = format!("0.0.0.0:{}", port)
        .parse()
        .expect("Failed to parse the bind address");

    info!("🚀 WebTransport sidecar starting on {}", bind_addr);

    let config = ServerConfig::builder()
        .with_bind_address(bind_addr)
        .with_identity(identity)
        .build();

    let server = Endpoint::server(config).context("Failed to create server")?;

    let sessions: SessionMap = Arc::new(SessionTable::new());

    // [docs/30 WS-G(6) · docs/10 §10.12] Sidecar `/metrics` exporter.
    //
    // Before this the sidecar was the only NYX process with no metric visibility,
    // and its failures were SILENT: clients that cannot handshake fall back to WSS
    // (`web/src/lib/transportMode.ts`) with no error anywhere. Loopback only
    // (`parse_metrics_addr` rejects non-loopback addresses).
    let metrics = Arc::new(TransportMetrics::new());
    let metrics_addr_raw =
        std::env::var("TRANSPORT_METRICS_ADDR").unwrap_or_else(|_| "127.0.0.1:9465".to_string());
    match parse_metrics_addr(&metrics_addr_raw) {
        Ok(Some(addr)) => {
            let metrics_task = metrics.clone();
            let sessions_task = sessions.clone();
            tokio::spawn(async move { serve_metrics(addr, metrics_task, sessions_task).await });
            info!("📊 Sidecar metrics: http://{}/metrics (loopback)", addr);
        }
        Ok(None) => info!(
            "📊 Sidecar metrics disabled (TRANSPORT_METRICS_ADDR={:?})",
            metrics_addr_raw
        ),
        Err(reason) => {
            // A bad address is NOT a reason to kill the transport: clients are
            // still served. But visibility is lost, so this is an error — and the
            // `NyxTransportSidecarDown` alert (up == 0) surfaces it.
            error!("📊 Sidecar metrics NOT active: {}", reason);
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

                // `delivered` = number of sessions matching this message; 0 means
                // the device is already gone (not a failure) and the metric tells them apart.
                let mut delivered = 0usize;

                // [AUDIT group fan-out] One frame can carry `user_ids`;
                // the pure helper handles dedupe and old-frame fallback.
                let user_ids = downstream_user_ids(&down_msg.user_id, down_msg.user_ids.as_deref());
                // One registry iteration for the whole recipient list; not
                // a full scan per group member.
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
                                            // Only a ticket minted by
                                            // `/api/auth/transport-ticket` may use this path;
                                            // an access/refresh token in the URL is ignored and
                                            // the client falls back to the auth stream.
                                            if token_type_is(
                                                &token_data.claims,
                                                TICKET_TOKEN_TYPE,
                                            ) {
                                                ticket.user_id = token_data
                                                    .claims
                                                    .id
                                                    .or(token_data.claims.sub);
                                                ticket.device_id = token_data.claims.device_id;
                                                ticket.iat = token_data.claims.iat;
                                                ticket.jti = token_data.claims.jti;
                                            } else {
                                                metrics.auth_failed(AuthFailure::TicketInvalid);
                                            }
                                        }
                                        // An invalid URL ticket does not fail the session
                                        // (the client falls back to the bidi auth stream), but it
                                        // must be VISIBLE: broken ticket issuance after a deploy
                                        // makes every client take the slow path with no error.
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
                            // Handshake failed after the connection arrived (client canceled,
                            // certificate does not match the pin, QUIC version differs).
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
        jti: ticket_jti,
    } = ticket;
    let (user_id, device_id, auth_method, auth_iat, auth_jti) = if let (Some(uid), Some(did)) =
        (ticket_user_id, ticket_device_id)
    {
        info!("User {} authenticated via URL Ticket", uid);
        (uid, did, AuthMethod::Ticket, ticket_iat, ticket_jti)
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

        // A refresh token is signed with the same secret but is not a session
        // credential. Without this check a lost phone's 30-day refresh token
        // could open the data plane even after its family was revoked.
        if !token_type_is(&token_data.claims, AUTH_STREAM_TOKEN_TYPE) {
            metrics.auth_failed(AuthFailure::BwhInvalid);
            warn!("JWT typ is not 'access' — rejected before the data plane");
            return Err(anyhow::anyhow!("Unauthorized: wrong token type"));
        }

        let auth_iat = token_data.claims.iat;
        let auth_jti = token_data.claims.jti;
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
        (uid, did, AuthMethod::Bwh, auth_iat, auth_jti)
    };

    // [AUDIT recovery] Reject access tokens issued before account recovery.
    // Node enforces this watermark in REST/WSS; without the check here an old
    // token could still open WebTransport and evict the new device's session.
    if let Some(iat) = auth_iat {
        if is_token_revoked(&mut pub_conn, &at_rest_pepper, &user_id, iat).await {
            metrics.auth_failed(AuthFailure::Revoked);
            warn!(
                "Token for user {} was issued before account recovery — rejected",
                user_id
            );
            return Err(anyhow::anyhow!("Unauthorized: session revoked"));
        }
    }

    // Parity with `requireAuth`: an explicitly revoked token id is dead on
    // every transport, including a still-unexpired access token.
    if is_jti_revoked(&mut pub_conn, auth_jti.as_deref()).await {
        metrics.auth_failed(AuthFailure::Revoked);
        warn!("Token for user {} was revoked (JTI blacklist) — rejected", user_id);
        return Err(anyhow::anyhow!("Unauthorized: token revoked"));
    }

    // Exactly one count per session: the ticket path and the fallback path are mutually exclusive.
    metrics.authenticated(auth_method);
    info!(
        "User {} (device {}) finalized authentication",
        user_id, device_id
    );

    // [audit pass 4, closed 2026-11-03] Enforce "One User, One Active Device"
    // ATOMICALLY. Kick-then-insert used to be two separate steps: two concurrent
    // AUTHs for the same user could both miss the other session (not inserted
    // yet) and both pass. `replace_user` holds a per-user lock during
    // find+remove+insert, so the last winner is the only live session (concurrency
    // test in `sessions.rs`).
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

                // [docs/30 WS-G(5)] Decision shared with the uni/datagram paths:
                // CHAFF dropped, > 32 KB rejected, HELLO recognized — all through
                // `protocol::classify_inbound`.
                let header_kind = classify_inbound(op_code, length, MAX_BIDI_PAYLOAD_BYTES);
                match header_kind {
                    // CHAFF = traffic cover padding (8 KB per ping).
                    // Always dropped; the count itself is useful: it falling to 0
                    // mid-connection means the client's cover traffic died.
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
                    // Start the ingress stopwatch: the full frame has been received.
                    // What is measured is sidecar work (pure parse → Redis publish),
                    // not client wait time — so the timer starts AFTER the read finishes.
                    let ingress_started = std::time::Instant::now();

                    // [docs/29 §5.6] Capability negotiation: transport-local,
                    // NOT forwarded to Redis/Node. Reply with the server version +
                    // capability intersection.
                    if header_kind == InboundHeader::Hello {
                        match parse_transport_hello(&payload) {
                            Some(hello) => {
                                let reply = hello_reply_payload(&hello.caps);
                                let _ = send.write_all(&hello_reply_frame(&reply)).await;
                                info!(
                                    "HELLO from user {} (v{}, {} cap) → answered {} cap",
                                    uid,
                                    hello.v,
                                    hello.caps.len(),
                                    parse_transport_hello(&reply)
                                        .map(|r| r.caps.len())
                                        .unwrap_or(0)
                                );
                            }
                            None => {
                                warn!("Invalid HELLO from user {} — ignored (legacy)", uid);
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
                        // Counted only when Redis REALLY accepted it: a flat
                        // dashboard line means Redis/bridge trouble, not "no traffic".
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
                // [AUDIT PASS 4 — N4-03] The 32 KB limit applies to the uni path too.
                // It used to read the whole stream into a `Vec` with no cap (an
                // authenticated client could pin sidecar memory with many
                // streams) and forward a >32 KB payload to `nyx:upstream:*` anyway
                // — although the contract is a hard 32 KB limit.
                // Now the read stops at header + maximum payload + 1 byte, then
                // the parser is called with the same payload limit, so a frame with
                // `len` > 32 KB becomes TooLarge.
                //
                // [AUDIT PASS 5 — N5-04] Correction to the previous comment's claim:
                // the parser reads only the FIRST FRAME. A frame whose `len` is ≤ the
                // limit but is followed by extra bytes is still treated as complete
                // and the remaining bytes are ignored (not rejected) — the old
                // deliberate behavior, because the uni path is one frame per stream.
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
                    // Buffer full (or the stream keeps sending past the limit):
                    // stop reading, let the parser decide TooLarge.
                    if take < n || buffer.len() >= uni_read_limit {
                        break;
                    }
                }
                // The ingress stopwatch starts after the stream has been read
                // (see the bidi path: client wait time is not part of the
                // measured latency).
                let ingress_started = std::time::Instant::now();

                // [docs/30 WS-G(5)] Pure parser for the whole buffer: CHAFF,
                // HELLO, and truncated frames are NEVER forwarded to
                // `nyx:upstream:*` (a transport-local opcode leaking = regression).
                // [AUDIT PASS 4 — N4-03] Same payload limit as the bidi path
                // (it used to be `usize::MAX` = unlimited on this path).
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
                    // [docs/29 §5.6] HELLO is only valid on the BIDI stream (it needs
                    // a capability-intersection reply).
                    InboundFrame::Hello(_) => {
                        metrics_stream2.rejected(RejectReason::HelloWrongPath);
                        warn!(
                            "HELLO on the uni stream from user {} — ignored (must be bidi)",
                            uid
                        );
                    }
                    other => metrics_stream2.rejected(match other {
                        InboundFrame::Chaff => RejectReason::Chaff,
                        InboundFrame::TooLarge => RejectReason::TooLarge,
                        // `Incomplete`/`Truncated`: a truncated frame — not
                        // something "waited for", so it counts as malformed.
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
            // A datagram arrives whole: its receipt is already the stopwatch start.
            let ingress_started = std::time::Instant::now();
            // [docs/30 WS-G(5)] The same pure parser as the uni path.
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
                // [docs/29 §5.6] HELLO is never valid in a datagram
                // (there is no reply on this path) — do not forward it.
                InboundFrame::Hello(_) => {
                    metrics_dgram.rejected(RejectReason::HelloWrongPath);
                    warn!(
                        "HELLO in a datagram from user {} — ignored (must be bidi)",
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
// [docs/30 WS-G(6)] Sidecar metrics exporter
// ============================================================================
//
// Minimal HTTP/1.1 without new dependencies: one request per connection,
// `GET /metrics` only. Deliberately no web crate: a small surface means no new
// parser/garbage collector in the process that touches raw client traffic.
//
// Loopback ONLY (guaranteed by `parse_metrics_addr`); nginx does not proxy this path.
async fn serve_metrics(
    addr: std::net::SocketAddr,
    metrics: Arc<TransportMetrics>,
    sessions: SessionMap,
) {
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(e) => {
            error!("📊 metrics cannot listen on {}: {}", addr, e);
            return;
        }
    };

    loop {
        let (mut stream, _peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(e) => {
                warn!("📊 metrics accept failed: {}", e);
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
                // The session gauge is read from the session map at scrape time: that
                // is the only number that cannot drift (see `set_active_sessions`).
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
mod auth_tests {
    use super::{token_type_is, Claims, AUTH_STREAM_TOKEN_TYPE, TICKET_TOKEN_TYPE};

    fn claims(typ: Option<&str>) -> Claims {
        Claims {
            id: None,
            sub: None,
            device_id: None,
            typ: typ.map(str::to_string),
            jti: None,
            iat: None,
        }
    }

    #[test]
    fn refresh_token_cannot_open_the_data_plane() {
        assert!(token_type_is(&claims(Some("access")), AUTH_STREAM_TOKEN_TYPE));
        assert!(!token_type_is(&claims(Some("refresh")), AUTH_STREAM_TOKEN_TYPE));
        assert!(!token_type_is(&claims(Some("transport")), AUTH_STREAM_TOKEN_TYPE));
        // No `typ` claim = a token from before type separation: rejected.
        assert!(!token_type_is(&claims(None), AUTH_STREAM_TOKEN_TYPE));
    }

    #[test]
    fn only_a_transport_ticket_may_come_from_the_url() {
        assert!(token_type_is(&claims(Some("transport")), TICKET_TOKEN_TYPE));
        assert!(!token_type_is(&claims(Some("access")), TICKET_TOKEN_TYPE));
        assert!(!token_type_is(&claims(Some("refresh")), TICKET_TOKEN_TYPE));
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
        // Computed with Node: createHmac('sha256', 'test-pepper')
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
            Some("not-a-number")
        ));
    }

    /// Build a self-signed certificate with validity offsets relative to now.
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
        // A legacy certificate from disk: expired several days ago.
        let cert = cert_with_offsets(-time::Duration::days(30), -time::Duration::days(20));
        let err = local_cert_is_usable(&cert).expect_err("must be rejected");
        assert!(err.contains("expired"), "reason: {err}");
    }

    #[test]
    fn cert_near_expiry_is_rotated() {
        // Still valid, but less than the rotation margin (1 day) left.
        let cert = cert_with_offsets(-time::Duration::days(10), time::Duration::hours(5));
        let err = local_cert_is_usable(&cert).expect_err("must be rejected");
        assert!(err.contains("rotation margin"), "reason: {err}");
    }

    #[test]
    fn cert_with_span_over_webtransport_limit_is_rotated() {
        // A 30-day span > Chrome's hard limit (14 days).
        let cert = cert_with_offsets(-time::Duration::days(1), time::Duration::days(29));
        let err = local_cert_is_usable(&cert).expect_err("must be rejected");
        assert!(err.contains("WebTransport limit"), "reason: {err}");
    }

    #[test]
    fn not_yet_valid_cert_is_rotated() {
        let cert = cert_with_offsets(time::Duration::days(2), time::Duration::days(9));
        let err = local_cert_is_usable(&cert).expect_err("must be rejected");
        assert!(err.contains("notBefore"), "reason: {err}");
    }

    #[test]
    fn garbage_bytes_are_rotated_not_fatal() {
        let err = local_cert_is_usable(b"not a certificate").expect_err("must be rejected");
        assert!(err.contains("cannot parse"), "reason: {err}");
    }
}
