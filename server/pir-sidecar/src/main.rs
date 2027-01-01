// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

use std::env;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use nyx_pir_sidecar::http::{AppState, router};
use nyx_pir_sidecar::shard::Shard;
use tokio::net::TcpListener;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

const DEFAULT_SHARD_DIR: &str = "pir-shards";

fn ensure_bind_allowed(addr: SocketAddr, allow_non_loopback: bool) -> Result<()> {
    if addr.ip().is_loopback() || allow_non_loopback {
        return Ok(());
    }
    bail!(
        "PIR_BIND must be loopback (127.0.0.1 / ::1); set PIR_ALLOW_NON_LOOPBACK_BIND=1 \
         only if this port sits on an internal network (e.g. Docker compose)"
    );
}

fn parse_role() -> Result<String> {
    let role = env::var("PIR_ROLE").unwrap_or_else(|_| "a".to_string());
    match role.trim() {
        "a" | "b" => Ok(role.trim().to_string()),
        other => bail!("PIR_ROLE must be 'a' or 'b' (got {other})"),
    }
}

// A corrupt shard fails boot: being down is better than serving wrong data.
fn load_shards(state: &AppState, dir: &Path) -> Result<usize> {
    if !dir.exists() {
        warn!(dir = %dir.display(), "shard directory does not exist; the service starts empty");
        return Ok(0);
    }

    let mut manifests: Vec<PathBuf> = std::fs::read_dir(dir)
        .with_context(|| format!("failed to read directory {}", dir.display()))?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|ext| ext == "json")
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("shard-"))
        })
        .collect();
    manifests.sort_by_key(|path| {
        path.file_stem()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("shard-"))
            .and_then(|id| id.parse::<u32>().ok())
            .unwrap_or(u32::MAX)
    });

    let mut loaded = 0;
    for manifest_path in &manifests {
        let bin_path = manifest_path.with_extension("bin");
        let shard = Shard::from_files(&bin_path, manifest_path)?;
        let shard_id = shard.manifest.shard;
        let epoch = shard.manifest.epoch;
        let entries = shard.manifest.entry_count;
        state.shards.install(shard).map_err(|error| {
            anyhow::anyhow!("shard {shard_id} rejected at boot: {}", error.code())
        })?;
        loaded += 1;
        info!(shard = shard_id, epoch, entries, "PIR shard loaded");
    }
    Ok(loaded)
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("nyx_pir_sidecar=info")),
        )
        .init();

    let bind = env::var("PIR_BIND").unwrap_or_else(|_| "127.0.0.1:9470".to_string());
    let addr: SocketAddr = bind
        .parse()
        .with_context(|| format!("PIR_BIND is not a valid address: {bind}"))?;
    // Fail-closed: a non-loopback bind needs the explicit opt-in.
    ensure_bind_allowed(
        addr,
        env::var("PIR_ALLOW_NON_LOOPBACK_BIND").as_deref() == Ok("1"),
    )?;

    let role = parse_role()?;
    let admin_token = env::var("PIR_ADMIN_TOKEN")
        .ok()
        .filter(|value| !value.is_empty())
        .map(String::into_bytes);
    if admin_token.is_none() {
        warn!("PIR_ADMIN_TOKEN is empty: /admin/rebuild disabled");
    }

    let state = AppState::new(role.clone(), admin_token);
    let dir =
        PathBuf::from(env::var("PIR_SHARD_DIR").unwrap_or_else(|_| DEFAULT_SHARD_DIR.to_string()));
    let loaded = load_shards(&state, &dir)?;
    if loaded == 0 {
        warn!(dir = %dir.display(), "no shard loaded; /manifest and /query answer 404");
    }

    let app = router(state);
    let listener = TcpListener::bind(addr)
        .await
        .with_context(|| format!("failed to bind {addr}"))?;
    info!(%addr, %role, shards = loaded, "PIR sidecar is running");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("PIR server stopped with an error")?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install the Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install the SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::ensure_bind_allowed;

    fn addr(raw: &str) -> std::net::SocketAddr {
        raw.parse().expect("valid test address")
    }

    #[test]
    fn loopback_is_always_allowed() {
        assert!(ensure_bind_allowed(addr("127.0.0.1:9470"), false).is_ok());
        assert!(ensure_bind_allowed(addr("[::1]:9470"), false).is_ok());
    }

    #[test]
    fn non_loopback_is_rejected_by_default() {
        assert!(ensure_bind_allowed(addr("0.0.0.0:9470"), false).is_err());
    }

    #[test]
    fn non_loopback_needs_an_opt_in() {
        assert!(ensure_bind_allowed(addr("0.0.0.0:9470"), true).is_ok());
    }
}
