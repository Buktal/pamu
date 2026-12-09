//! Real loopback HTTP + Ed25519 minisign integration tests exercising `UpdateService` end-to-end.
//! Covers normal signed updates, safe-exit confirmation/settlement, interrupted downloads,
//! tampered payloads/mismatched signatures, up-to-date/downgrade rejection, and install failure recovery.

use std::{
    collections::HashMap,
    io::Cursor,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use minisign::{KeyPair, PublicKey, PublicKeyBox, SignatureBox};
use pamu_agent_runtime::{
    model::{
        ActiveTurnSummary, PendingInteractionKind, PendingInteractionSummary, RuntimeExitSummary,
        TurnStatus, UnsavedFileBufferSummary,
    },
    updater::{
        DesktopUpdateErrorContext, DesktopUpdateInstallOutcome, DesktopUpdatePackagingKind,
        DesktopUpdateState, DesktopUpdateStatus,
    },
};
use serde::Deserialize;
use tauri::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};
use uuid::Uuid;

use super::{
    endpoint::{
        EndpointValidationError, ResolvedEndpoint, resolve_endpoint_from_raw, validate_download_url,
    },
    packaging::PackagingCapabilities,
    service::{
        BoxFuture, DiscoveredUpdate, DownloadProgressCallback, UpdateHostHooks, UpdateService,
        UpdateTransport, UpdaterBackendError,
    },
    state::DiscoveredReleaseMeta,
};

/// Encodes raw bytes into standard RFC 4648 base64 (matching Tauri v2 updater manifest encoding).
fn encode_base64(input: &[u8]) -> String {
    pamu_provider_api::util::encode_base64(input)
}

/// Decodes standard RFC 4648 base64 strings used by Tauri v2 `pubkey` and `.sig` fields.
pub(crate) fn decode_base64_for_test(input: &str) -> Result<Vec<u8>, String> {
    pamu_provider_api::util::decode_base64(input)
}

/// Signs arbitrary artifact bytes with a minisign Ed25519 keypair and returns Tauri's base64 `.sig` value.
fn sign_artifact_base64(keypair: &KeyPair, version: &str, bytes: &[u8]) -> String {
    let trusted_comment = format!("timestamp:1700000000\tfile:pamu-update.bin\tversion:{version}");
    let sig_box = minisign::sign(
        Some(&keypair.pk),
        &keypair.sk,
        Cursor::new(bytes),
        Some(&trusted_comment),
        Some("untrusted comment: signature from Pamu test signer"),
    )
    .unwrap();
    encode_base64(sig_box.to_string().as_bytes())
}

/// Encodes a minisign `PublicKey` into the base64 string format stored in `tauri.conf.json`.
fn encode_pubkey_base64(pk: &PublicKey) -> String {
    let pk_box = pk.to_box().unwrap();
    encode_base64(pk_box.to_string().as_bytes())
}

/// Compares dotted `major.minor.patch` semver strings for test manifest evaluation.
fn is_newer_version(current: &str, candidate: &str) -> bool {
    let parse = |raw: &str| -> Option<(u64, u64, u64)> {
        let mut parts = raw.trim_start_matches('v').split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        let patch = parts.next()?.parse().ok()?;
        Some((major, minor, patch))
    };
    matches!((parse(current), parse(candidate)), (Some(cur), Some(cand)) if cand > cur)
}

/// Subset of Tauri v2 static `latest.json` manifest consumed by the loopback integration transport.
#[derive(Deserialize)]
struct StaticManifest {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
    platforms: HashMap<String, StaticManifestPlatform>,
}

/// Single platform entry inside `latest.json`.
#[derive(Deserialize)]
struct StaticManifestPlatform {
    url: String,
    signature: String,
}

/// Real loopback HTTP + Ed25519 minisign transport exercising `UpdateService` without a GUI display.
struct LoopbackHttpMinisignTransport {
    current_version: String,
    target_key: String,
    pubkey_base64: String,
    client: reqwest::Client,
    install_calls: Arc<AtomicUsize>,
    installed_payloads: Arc<Mutex<Vec<Vec<u8>>>>,
    fail_install: Arc<AtomicBool>,
}

impl LoopbackHttpMinisignTransport {
    /// Creates a loopback HTTP + minisign Ed25519 verification transport for integration testing.
    fn new(current_version: &str, pubkey_base64: String) -> Self {
        Self {
            current_version: current_version.to_string(),
            target_key: "windows-x86_64".to_string(),
            pubkey_base64,
            client: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap(),
            install_calls: Arc::new(AtomicUsize::new(0)),
            installed_payloads: Arc::new(Mutex::new(Vec::new())),
            fail_install: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Verifies artifact bytes against the base64 minisign `.sig` and public key before accepting.
    fn verify_ed25519(&self, bytes: &[u8], signature_b64: &str) -> Result<(), UpdaterBackendError> {
        let pk_raw = decode_base64_for_test(&self.pubkey_base64)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid pubkey base64: {err}")))?;
        let pk_text = String::from_utf8(pk_raw)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid pubkey utf8: {err}")))?;
        let pk = PublicKeyBox::from_string(&pk_text)
            .and_then(PublicKeyBox::into_public_key)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))?;

        let sig_raw = decode_base64_for_test(signature_b64)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid sig base64: {err}")))?;
        let sig_text = String::from_utf8(sig_raw)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid sig utf8: {err}")))?;
        let sig_box = SignatureBox::from_string(&sig_text)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))?;

        minisign::verify(&pk, &sig_box, Cursor::new(bytes), true, false, false)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))
    }
}

impl UpdateTransport for LoopbackHttpMinisignTransport {
    /// Fetches `latest.json` from the real loopback HTTP server and compares versions.
    fn check<'a>(
        &'a self,
        endpoint: &'a ResolvedEndpoint,
    ) -> BoxFuture<'a, Result<Option<DiscoveredUpdate>, UpdaterBackendError>> {
        Box::pin(async move {
            let response = self
                .client
                .get(endpoint.url.as_str())
                .send()
                .await
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            if response.status() == reqwest::StatusCode::NO_CONTENT {
                return Ok(None);
            }
            if !response.status().is_success() {
                return Err(UpdaterBackendError::Check(format!(
                    "HTTP {}",
                    response.status().as_u16()
                )));
            }
            let manifest: StaticManifest = response
                .json()
                .await
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            if !is_newer_version(&self.current_version, &manifest.version) {
                return Ok(None);
            }
            let platform = manifest.platforms.get(&self.target_key).ok_or_else(|| {
                UpdaterBackendError::Check(format!("target {} missing", self.target_key))
            })?;
            let download_url = Url::parse(&platform.url)
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            validate_download_url(&download_url, endpoint.is_loopback)
                .map_err(|err| UpdaterBackendError::Check(err.summary().to_string()))?;

            Ok(Some(DiscoveredUpdate {
                meta: DiscoveredReleaseMeta {
                    version: manifest.version,
                    release_notes: manifest.notes,
                    release_date: manifest.pub_date,
                    download_url: download_url.to_string(),
                },
                signature: platform.signature.clone(),
                tauri_update: None,
            }))
        })
    }

    /// Streams artifact bytes from the real loopback HTTP server, aborting before full buffering on over-limit payloads and enforcing Ed25519 verification.
    fn download_and_verify<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        allow_loopback_http: bool,
        max_payload_bytes: u64,
        on_progress: DownloadProgressCallback,
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdaterBackendError>> {
        Box::pin(async move {
            let url = Url::parse(&update.meta.download_url)
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?;
            validate_download_url(&url, allow_loopback_http)
                .map_err(|err| UpdaterBackendError::Download(err.summary().to_string()))?;

            let mut response = self
                .client
                .get(url.as_str())
                .send()
                .await
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?;
            if !response.status().is_success() {
                return Err(UpdaterBackendError::Download(format!(
                    "download HTTP {}",
                    response.status().as_u16()
                )));
            }
            let total_len = response.content_length();
            if total_len.is_some_and(|total| total > max_payload_bytes) {
                return Err(UpdaterBackendError::Download(
                    "更新包体积超过安全上限".into(),
                ));
            }
            let mut buffer = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?
            {
                if (buffer.len() as u64).saturating_add(chunk.len() as u64) > max_payload_bytes {
                    return Err(UpdaterBackendError::Download(
                        "更新包体积超过安全上限".into(),
                    ));
                }
                buffer.extend_from_slice(&chunk);
                on_progress(buffer.len() as u64, total_len);
            }
            if let Some(expected) = total_len
                && buffer.len() as u64 != expected
            {
                return Err(UpdaterBackendError::Download(
                    "truncated download stream before expected Content-Length".into(),
                ));
            }

            // Fail closed on any Ed25519 signature mismatch before returning verified bytes.
            self.verify_ed25519(&buffer, &update.signature)?;
            Ok(buffer)
        })
    }

    /// Re-verifies bytes and records installation invocations (or simulates installer failure).
    fn install_and_restart<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        verified_bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), UpdaterBackendError>> {
        Box::pin(async move {
            self.verify_ed25519(verified_bytes, &update.signature)?;
            self.install_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_install.load(Ordering::SeqCst) {
                return Err(UpdaterBackendError::Install(
                    "simulated installer launch failure".into(),
                ));
            }
            self.installed_payloads
                .lock()
                .unwrap()
                .push(verified_bytes.to_vec());
            Ok(())
        })
    }
}

/// Recording host hooks verifying emitted states, safe-exit gating, and settlement ordering.
struct RecordingHostHooks {
    emitted: Arc<Mutex<Vec<DesktopUpdateState>>>,
    exit_summary: Arc<Mutex<RuntimeExitSummary>>,
    settle_calls: Arc<AtomicUsize>,
    abort_calls: Arc<AtomicUsize>,
    fail_prepare_exit: Arc<AtomicBool>,
}

impl RecordingHostHooks {
    /// Creates an empty recording host hook harness.
    fn new() -> Self {
        Self {
            emitted: Arc::new(Mutex::new(Vec::new())),
            exit_summary: Arc::new(Mutex::new(RuntimeExitSummary::default())),
            settle_calls: Arc::new(AtomicUsize::new(0)),
            abort_calls: Arc::new(AtomicUsize::new(0)),
            fail_prepare_exit: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl UpdateHostHooks for RecordingHostHooks {
    /// Captures every emitted `DesktopUpdateState` snapshot for assertions.
    fn emit_state(&self, state: &DesktopUpdateState) {
        self.emitted.lock().unwrap().push(state.clone());
    }

    /// Returns the configured synthetic active-turn / pending-interaction summary.
    fn exit_summary(&self) -> BoxFuture<'_, RuntimeExitSummary> {
        let summary = self.exit_summary.lock().unwrap().clone();
        Box::pin(async move { summary })
    }

    /// Records invocation of the safe-exit settlement barrier.
    fn prepare_safe_exit(&self) -> BoxFuture<'_, Result<(), String>> {
        self.settle_calls.fetch_add(1, Ordering::SeqCst);
        let should_fail = self.fail_prepare_exit.load(Ordering::SeqCst);
        Box::pin(async move {
            if should_fail {
                Err("应用正在退出或安装更新，请稍候".into())
            } else {
                Ok(())
            }
        })
    }

    /// Records invocation of the safe-exit rollback hook after a failed install.
    fn abort_safe_exit_on_install_failure(&self) {
        self.abort_calls.fetch_add(1, Ordering::SeqCst);
    }
}

/// Programmed response for a single HTTP request to the loopback test server.
#[derive(Clone)]
enum AssetBehavior {
    Ok(Vec<u8>),
    TruncatedDrop {
        declared_len: usize,
        sent_bytes: Vec<u8>,
    },
    Http500,
}

/// Shared mutable state driving the loopback HTTP update server in tests.
struct LoopbackServerState {
    manifest_json: String,
    asset_queue: Vec<AssetBehavior>,
}

/// Spawns a real loopback TCP HTTP server serving `/latest.json` and `/update.bin`.
async fn spawn_loopback_update_server(
    state: Arc<Mutex<LoopbackServerState>>,
) -> (String, oneshot::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut socket, _)) = accepted else { break };
                    let state = state.clone();
                    tokio::spawn(async move {
                        let mut req_buf = [0u8; 2048];
                        let n = socket.read(&mut req_buf).await.unwrap_or(0);
                        let request = String::from_utf8_lossy(&req_buf[..n]);
                        let path = request
                            .lines()
                            .next()
                            .and_then(|line| line.split_whitespace().nth(1))
                            .unwrap_or("/");

                        if path == "/latest.json" {
                            let body = state.lock().unwrap().manifest_json.clone();
                            let response = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = socket.write_all(response.as_bytes()).await;
                            let _ = socket.shutdown().await;
                        } else if path == "/update.bin" {
                            let behavior = {
                                let mut guard = state.lock().unwrap();
                                if guard.asset_queue.len() > 1 {
                                    guard.asset_queue.remove(0)
                                } else {
                                    guard.asset_queue.first().cloned().unwrap_or(AssetBehavior::Http500)
                                }
                            };
                            match behavior {
                                AssetBehavior::Ok(bytes) => {
                                    let header = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        bytes.len()
                                    );
                                    let _ = socket.write_all(header.as_bytes()).await;
                                    // Stream in multiple chunks so progress events fire deterministically.
                                    for chunk in bytes.chunks(1024) {
                                        let _ = socket.write_all(chunk).await;
                                    }
                                    let _ = socket.shutdown().await;
                                }
                                AssetBehavior::TruncatedDrop { declared_len, sent_bytes } => {
                                    let header = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        declared_len
                                    );
                                    let _ = socket.write_all(header.as_bytes()).await;
                                    let _ = socket.write_all(&sent_bytes).await;
                                    // Drop socket immediately without writing the remaining declared bytes.
                                    drop(socket);
                                }
                                AssetBehavior::Http500 => {
                                    let response = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 5\r\nConnection: close\r\n\r\nerror";
                                    let _ = socket.write_all(response.as_bytes()).await;
                                    let _ = socket.shutdown().await;
                                }
                            }
                        } else {
                            let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(response.as_bytes()).await;
                            let _ = socket.shutdown().await;
                        }
                    });
                }
            }
        }
    });

    (format!("http://{addr}"), shutdown_tx)
}

/// Builds a valid static Tauri v2 `latest.json` manifest string pointing at `asset_url`.
fn build_manifest_json(version: &str, notes: &str, asset_url: &str, signature_b64: &str) -> String {
    serde_json::json!({
        "version": version,
        "notes": notes,
        "pub_date": "2026-11-28T00:00:00Z",
        "platforms": {
            "windows-x86_64": {
                "url": asset_url,
                "signature": signature_b64
            }
        }
    })
    .to_string()
}

/// Verifies signed update check, streaming download, Ed25519 verify, active-turn confirmation gate, and safe-exit settlement.
#[tokio::test]
async fn signed_loopback_update_completes_and_enforces_safe_exit_barrier() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x42u8; 8192];
    let signature_b64 = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "## What's New\n- Signed updater",
        &format!("{base_url}/update.bin"),
        &signature_b64,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    assert!(endpoint.overridden);
    assert!(endpoint.is_loopback);

    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    let after_check = service.check_for_updates().await;
    assert_eq!(after_check.status, DesktopUpdateStatus::Available);
    assert_eq!(after_check.available_version.as_deref(), Some("0.2.0"));
    assert_eq!(
        after_check.release_notes.as_deref(),
        Some("## What's New\n- Signed updater")
    );
    assert!(after_check.endpoint_overridden);

    let after_download = service.download_update().await;
    assert_eq!(after_download.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(after_download.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(after_download.download_progress.unwrap().percent, Some(100));
    assert_eq!(after_download.error_id, None);
    assert!(
        hooks
            .emitted
            .lock()
            .unwrap()
            .iter()
            .any(|snapshot| snapshot.status == DesktopUpdateStatus::Downloading)
    );

    // Seed active turn + pending approval: unconfirmed install MUST gate with NeedsConfirmation.
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: vec![ActiveTurnSummary {
            thread_id: Uuid::new_v4(),
            thread_title: Some("Refactor updater".into()),
            provider: "codex".into(),
            turn_id: Uuid::new_v4(),
            status: TurnStatus::Running,
            pending_requests: 1,
        }],
        pending_interactions: vec![PendingInteractionSummary {
            thread_id: Uuid::new_v4(),
            thread_title: Some("Refactor updater".into()),
            turn_id: Uuid::new_v4(),
            request_id: Uuid::new_v4(),
            kind: PendingInteractionKind::Approval,
            summary: "Run cargo test".into(),
        }],
        unsaved_files: Vec::new(),
        active_worktree_creations: Vec::new(),
        active_checkpoint_restores: Vec::new(),
        active_git_deliveries: Vec::new(),
        active_compactions: Vec::new(),
        active_mcp_servers: 0,
        ..RuntimeExitSummary::default()
    };

    let gated = service.install_update_and_restart(false).await;
    match gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            ..
        } => {
            assert_eq!(active_turns, 1);
            assert_eq!(pending_approvals, 1);
            assert_eq!(unsaved_files, 0);
        }
        other => panic!("expected NeedsConfirmation, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);
    assert_eq!(service.get_state().status, DesktopUpdateStatus::Downloaded);

    // Zero active turns + zero pending interactions + unsaved file buffers MUST still gate update install.
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: Vec::new(),
        pending_interactions: Vec::new(),
        unsaved_files: vec![UnsavedFileBufferSummary {
            workspace_id: Uuid::new_v4(),
            worktree_path: None,
            execution_root_key: None,
            workspace_name: Some("Pamu".into()),
            relative_path: "src/lib.rs".into(),
            has_conflict: false,
            missing_on_disk: false,
        }],
        active_worktree_creations: Vec::new(),
        active_checkpoint_restores: Vec::new(),
        active_git_deliveries: Vec::new(),
        active_compactions: Vec::new(),
        active_mcp_servers: 0,
        ..RuntimeExitSummary::default()
    };
    let unsaved_gated = service.install_update_and_restart(false).await;
    match unsaved_gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            summary,
        } => {
            assert_eq!(active_turns, 0);
            assert_eq!(pending_approvals, 0);
            assert_eq!(unsaved_files, 1);
            assert_eq!(summary.unsaved_files.len(), 1);
            assert_eq!(summary.unsaved_files[0].relative_path, "src/lib.rs");
        }
        other => panic!("expected NeedsConfirmation for unsaved buffers, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Zero active turns + zero pending interactions + zero unsaved files + active worktree creation MUST still gate update install.
    let wt_creation = pamu_agent_runtime::worktrees::ActiveWorktreeCreationSummary {
        operation_id: Uuid::new_v4(),
        workspace_id: Uuid::new_v4(),
        workspace_name: Some("Pamu".into()),
        branch_name: Some("pamu/a1b2c3d4".into()),
        worktree_path: Some("/data/worktrees/a1b2c3d4/Pamu".into()),
    };
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: Vec::new(),
        pending_interactions: Vec::new(),
        unsaved_files: Vec::new(),
        active_worktree_creations: vec![wt_creation.clone()],
        active_checkpoint_restores: Vec::new(),
        active_git_deliveries: Vec::new(),
        active_compactions: Vec::new(),
        active_mcp_servers: 0,
        ..RuntimeExitSummary::default()
    };
    let wt_gated = service.install_update_and_restart(false).await;
    match wt_gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            summary,
        } => {
            assert_eq!(active_turns, 0);
            assert_eq!(pending_approvals, 0);
            assert_eq!(unsaved_files, 0);
            assert_eq!(summary.active_worktree_creations, vec![wt_creation]);
        }
        other => panic!("expected NeedsConfirmation for active worktree creation, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Zero active turns + zero worktree creations + in-flight checkpoint restore MUST gate update install.
    let active_restore = pamu_agent_runtime::checkpoints::ActiveCheckpointRestoreSummary {
        tx_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        thread_title: Some("Checkpoint restore".into()),
        target_turn_id: Uuid::new_v4(),
        execution_root: r"D:\Project\Pamu".into(),
        selected_file_count: 2,
    };
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: Vec::new(),
        pending_interactions: Vec::new(),
        unsaved_files: Vec::new(),
        active_worktree_creations: Vec::new(),
        active_checkpoint_restores: vec![active_restore.clone()],
        active_git_deliveries: Vec::new(),
        active_compactions: Vec::new(),
        active_mcp_servers: 0,
        ..RuntimeExitSummary::default()
    };
    let cp_gated = service.install_update_and_restart(false).await;
    match cp_gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            summary,
        } => {
            assert_eq!(active_turns, 0);
            assert_eq!(pending_approvals, 0);
            assert_eq!(unsaved_files, 0);
            assert_eq!(summary.active_checkpoint_restores, vec![active_restore]);
        }
        other => panic!("expected NeedsConfirmation for active checkpoint restore, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Zero active turns + zero checkpoint restores + in-flight remote Git delivery MUST gate update install.
    let active_delivery = pamu_agent_runtime::pull_requests::ActiveGitDeliverySummary {
        operation_id: "push-op-updater".into(),
        kind: pamu_agent_runtime::pull_requests::GitDeliveryKind::CreatePullRequest,
        workspace_id: Uuid::new_v4(),
        workspace_name: Some("Pamu".into()),
        execution_root: r"D:\Project\Pamu".into(),
        branch_name: Some("feat/git-delivery".into()),
        remote_name: Some("origin".into()),
    };
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: Vec::new(),
        pending_interactions: Vec::new(),
        unsaved_files: Vec::new(),
        active_worktree_creations: Vec::new(),
        active_checkpoint_restores: Vec::new(),
        active_git_deliveries: vec![active_delivery.clone()],
        active_compactions: Vec::new(),
        active_mcp_servers: 0,
        ..RuntimeExitSummary::default()
    };
    let delivery_gated = service.install_update_and_restart(false).await;
    match delivery_gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            summary,
        } => {
            assert_eq!(active_turns, 0);
            assert_eq!(pending_approvals, 0);
            assert_eq!(unsaved_files, 0);
            assert_eq!(summary.active_git_deliveries, vec![active_delivery]);
        }
        other => panic!("expected NeedsConfirmation for active git delivery, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Confirmed install MUST run safe-exit settlement hook before invoking installer.
    let started = service.install_update_and_restart(true).await;
    match started {
        DesktopUpdateInstallOutcome::Started { state } => {
            assert_eq!(state.status, DesktopUpdateStatus::Installing);
        }
        other => panic!("expected Started, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transport.installed_payloads.lock().unwrap()[0], payload);

    let statuses: Vec<_> = hooks
        .emitted
        .lock()
        .unwrap()
        .iter()
        .map(|s| s.status)
        .collect();
    assert!(statuses.contains(&DesktopUpdateStatus::Preparing));
    assert!(statuses.contains(&DesktopUpdateStatus::Installing));

    let _ = shutdown_tx.send(());
}

/// Verifies mid-download socket drops and HTTP 500 errors fall back to retryable state with Error ID and recover cleanly on retry.
#[tokio::test]
async fn interrupted_download_and_http_500_return_retryable_state_and_recover() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x7au8; 4096];
    let signature_b64 = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![
            AssetBehavior::TruncatedDrop {
                declared_len: 16_384,
                sent_bytes: vec![0x7au8; 2048],
            },
            AssetBehavior::Http500,
            AssetBehavior::Ok(payload.clone()),
        ],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Retry test",
        &format!("{base_url}/update.bin"),
        &signature_b64,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );

    // Attempt 1: mid-stream TCP drop -> retryable Available + Download context + Pamu Error ID.
    let after_drop = service.download_update().await;
    assert_eq!(after_drop.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_drop.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(after_drop.error_id.is_some());
    assert!(after_drop.can_retry);
    assert_eq!(after_drop.downloaded_version, None);

    // Attempt 2: HTTP 500 -> still retryable Available + Download context + new Pamu Error ID.
    let after_500 = service.download_update().await;
    assert_eq!(after_500.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_500.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(after_500.error_id.is_some());
    assert_ne!(after_500.error_id, after_drop.error_id);
    assert!(after_500.can_retry);

    // Attempt 3: server recovers -> download & Ed25519 verify succeeds cleanly.
    let recovered = service.download_update().await;
    assert_eq!(recovered.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(recovered.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(recovered.error_context, None);
    assert_eq!(recovered.error_id, None);

    let _ = shutdown_tx.send(());
}

/// Verifies tampered payloads and signatures from an untrusted keypair fail closed before `downloaded` or install.
#[tokio::test]
async fn tampered_payload_and_wrong_key_signature_fail_closed_before_install() {
    let trusted_keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let attacker_keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let genuine_payload = vec![0x11u8; 4096];
    let mut tampered_payload = genuine_payload.clone();
    tampered_payload[128] ^= 0x01;

    let genuine_sig = sign_artifact_base64(&trusted_keypair, "0.2.0", &genuine_payload);
    let wrong_key_sig = sign_artifact_base64(&attacker_keypair, "0.2.0", &genuine_payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(tampered_payload)],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Tampered binary test",
        &format!("{base_url}/update.bin"),
        &genuine_sig,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&trusted_keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let after_tamper = service.download_update().await;
    assert_eq!(after_tamper.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_tamper.error_context,
        Some(DesktopUpdateErrorContext::Verify)
    );
    assert!(after_tamper.error_id.is_some());
    assert!(after_tamper.can_retry);
    assert_eq!(after_tamper.downloaded_version, None);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Attempting install while verification failed must refuse without running safe-exit or installer.
    let refused = service.install_update_and_restart(true).await;
    assert!(matches!(
        refused,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Now serve genuine payload signed by the WRONG Ed25519 keypair: must also fail closed.
    {
        let mut guard = server_state.lock().unwrap();
        guard.manifest_json = build_manifest_json(
            "0.2.0",
            "Wrong key test",
            &format!("{base_url}/update.bin"),
            &wrong_key_sig,
        );
        guard.asset_queue = vec![AssetBehavior::Ok(genuine_payload)];
    }
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let after_wrong_key = service.download_update().await;
    assert_eq!(after_wrong_key.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_wrong_key.error_context,
        Some(DesktopUpdateErrorContext::Verify)
    );
    assert!(after_wrong_key.error_id.is_some());
    assert_eq!(after_wrong_key.downloaded_version, None);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    let _ = shutdown_tx.send(());
}

/// Verifies equal and older versions resolve to `up-to-date` (never downgrading), and install errors recover cleanly.
#[tokio::test]
async fn rejects_downgrades_recovers_on_install_failure_and_supports_deb_check_only() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x99u8; 2048];
    let sig_downgrade = sign_artifact_base64(&keypair, "0.0.9", &payload);
    let sig_upgrade = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.0.9",
        "Older release",
        &format!("{base_url}/update.bin"),
        &sig_downgrade,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint.clone()),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    // Exact same version (`0.1.0 == 0.1.0`) resolves cleanly to `up-to-date`.
    let sig_same = sign_artifact_base64(&keypair, "0.1.0", &payload);
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.1.0",
        "Current release",
        &format!("{base_url}/update.bin"),
        &sig_same,
    );
    let same_version_check = service.check_for_updates().await;
    assert_eq!(same_version_check.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(same_version_check.available_version, None);

    // Older version (`0.0.9 < 0.1.0`) never triggers a downgrade.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.0.9",
        "Older release",
        &format!("{base_url}/update.bin"),
        &sig_downgrade,
    );
    let downgrade_check = service.check_for_updates().await;
    assert_eq!(downgrade_check.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(downgrade_check.available_version, None);

    // Upgrade to 0.2.0 and simulate installer handoff failure: must recover to Downloaded + Install error.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Upgrade release",
        &format!("{base_url}/update.bin"),
        &sig_upgrade,
    );
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    assert_eq!(
        service.download_update().await.status,
        DesktopUpdateStatus::Downloaded
    );
    transport.fail_install.store(true, Ordering::SeqCst);
    let failed_install = service.install_update_and_restart(true).await;
    match failed_install {
        DesktopUpdateInstallOutcome::Failed { state } => {
            assert_eq!(state.status, DesktopUpdateStatus::Downloaded);
            assert_eq!(
                state.error_context,
                Some(DesktopUpdateErrorContext::Install)
            );
            assert!(state.error_id.is_some());
            assert!(state.can_retry);
        }
        other => panic!("expected Failed outcome on install error, got {other:?}"),
    }
    assert_eq!(hooks.abort_calls.load(Ordering::SeqCst), 1);

    // When `prepare_safe_exit` itself fails (e.g., an unrelated exit is already in progress),
    // the updater must NOT call `abort_safe_exit_on_install_failure` and clobber that exit.
    transport.fail_install.store(false, Ordering::SeqCst);
    hooks.fail_prepare_exit.store(true, Ordering::SeqCst);
    let busy_prepare = service.install_update_and_restart(true).await;
    match busy_prepare {
        DesktopUpdateInstallOutcome::Failed { state } => {
            assert_eq!(state.status, DesktopUpdateStatus::Downloaded);
            assert_eq!(
                state.error_context,
                Some(DesktopUpdateErrorContext::Install)
            );
        }
        other => panic!("expected Failed outcome when prepare_safe_exit fails, got {other:?}"),
    }
    assert_eq!(hooks.abort_calls.load(Ordering::SeqCst), 1);
    hooks.fail_prepare_exit.store(false, Ordering::SeqCst);

    // Linux `.deb` mode: checks discover available version + release notes, but download refuses in-app download.
    let deb_service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Deb,
            in_app_update_supported: false,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );
    let deb_check = deb_service.check_for_updates().await;
    assert_eq!(deb_check.status, DesktopUpdateStatus::Available);
    assert!(!deb_check.in_app_update_supported);
    assert_eq!(deb_check.packaging_kind, DesktopUpdatePackagingKind::Deb);
    assert_eq!(
        deb_check.download_url.as_deref(),
        Some("https://github.com/Buktal/pamu/releases/tag/v0.2.0")
    );
    let deb_download = deb_service.download_update().await;
    assert_eq!(deb_download.status, DesktopUpdateStatus::Available);
    assert_eq!(deb_download.downloaded_version, None);

    let _ = shutdown_tx.send(());
}

/// Verifies exact-limit (`== max_payload_bytes`) acceptance, over-limit (`max_payload_bytes + 1`) fail-closed
/// rejection before install, and plaintext non-loopback HTTP endpoint / download URL rejection.
#[tokio::test]
async fn enforces_exact_and_over_limit_payload_bounds_and_rejects_insecure_endpoints() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let bound_bytes: usize = 4_096;
    let exact_payload = vec![0x55u8; bound_bytes];
    let over_payload = vec![0x66u8; bound_bytes + 1];
    let sig_exact = sign_artifact_base64(&keypair, "0.2.0", &exact_payload);
    let sig_over = sign_artifact_base64(&keypair, "0.3.0", &over_payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(exact_payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Exact limit release",
        &format!("{base_url}/update.bin"),
        &sig_exact,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    )
    .with_max_payload_bytes(bound_bytes as u64);

    // 1. Exact limit: payload == max_payload_bytes passes Ed25519 verify and enters Downloaded.
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let at_limit = service.download_update().await;
    assert_eq!(at_limit.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(at_limit.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(
        at_limit.download_progress.unwrap().downloaded_bytes,
        bound_bytes as u64
    );
    assert_eq!(at_limit.error_id, None);

    // 2. Over limit: payload == max_payload_bytes + 1 fails closed before Downloaded & install.
    {
        let mut guard = server_state.lock().unwrap();
        guard.manifest_json = build_manifest_json(
            "0.3.0",
            "Oversized release",
            &format!("{base_url}/update.bin"),
            &sig_over,
        );
        guard.asset_queue = vec![AssetBehavior::Ok(over_payload)];
    }
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let over_limit = service.download_update().await;
    assert_eq!(over_limit.status, DesktopUpdateStatus::Available);
    assert_eq!(over_limit.downloaded_version, None);
    assert_eq!(
        over_limit.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(over_limit.error_id.is_some());
    assert!(over_limit.can_retry);
    assert!(matches!(
        service.install_update_and_restart(true).await,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // 3. Manifest announcing a non-loopback plaintext HTTP download URL fails closed at check time.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.4.0",
        "Insecure download URL",
        "http://evil.example.com/update.bin",
        &sig_exact,
    );
    let insecure_check = service.check_for_updates().await;
    assert_eq!(insecure_check.status, DesktopUpdateStatus::Error);
    assert_eq!(
        insecure_check.error_context,
        Some(DesktopUpdateErrorContext::Check)
    );
    assert!(insecure_check.error_id.is_some());
    assert!(insecure_check.can_retry);

    // 4. Non-loopback plaintext HTTP PAMU_UPDATE_ENDPOINT disables updater cleanly with traceable error.
    let err = resolve_endpoint_from_raw(Some("http://updates.example.com/latest.json"))
        .expect_err("non-loopback plaintext HTTP endpoint must be rejected");
    assert_eq!(err, EndpointValidationError::InsecureOrUnsupportedScheme);
    let disabled_service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        None,
        Some(err.summary().to_string()),
        Some("PAMU-ENDPOINT-001".to_string()),
        transport.clone(),
        hooks.clone(),
    );
    assert_eq!(
        disabled_service.check_for_updates().await.status,
        DesktopUpdateStatus::Disabled
    );
    assert_eq!(
        disabled_service.download_update().await.status,
        DesktopUpdateStatus::Disabled
    );
    assert!(matches!(
        disabled_service.install_update_and_restart(true).await,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));

    let _ = shutdown_tx.send(());
}

mod endpoint_tests {
    use pamu_agent_runtime::DEFAULT_UPDATE_ENDPOINT;
    use tauri::Url;

    use super::super::endpoint::*;

    // Verifies unset or blank overrides resolve cleanly to the default GitHub Releases HTTPS endpoint.
    #[test]
    fn defaults_to_github_releases_https_endpoint() {
        let unset = resolve_endpoint_from_raw(None).unwrap();
        assert_eq!(unset.url.as_str(), DEFAULT_UPDATE_ENDPOINT);
        assert!(!unset.overridden);
        assert!(!unset.is_loopback);

        let blank = resolve_endpoint_from_raw(Some("   ")).unwrap();
        assert_eq!(blank.url.as_str(), DEFAULT_UPDATE_ENDPOINT);
        assert!(!blank.overridden);
    }

    // Verifies HTTPS and loopback HTTP overrides are accepted with accurate loopback classification.
    #[test]
    fn accepts_https_and_loopback_http_overrides() {
        let https = resolve_endpoint_from_raw(Some("https://updates.example.com/pamu/latest.json"))
            .unwrap();
        assert!(https.overridden);
        assert!(!https.is_loopback);

        for loopback in [
            "http://127.0.0.1:8080/latest.json",
            "http://localhost:9000/latest.json",
            "http://LOCALHOST/latest.json",
            "http://[::1]:8080/latest.json",
        ] {
            let resolved = resolve_endpoint_from_raw(Some(loopback)).unwrap();
            assert!(resolved.overridden, "expected override for {loopback}");
            assert!(resolved.is_loopback, "expected loopback for {loopback}");
        }
    }

    // Verifies non-loopback plaintext HTTP, unsafe schemes, malformed URLs, and embedded credentials fail closed.
    #[test]
    fn rejects_plaintext_non_loopback_http_and_unsafe_schemes() {
        for rejected in [
            "http://example.com/latest.json",
            "http://192.168.1.10/latest.json",
            "http://10.0.0.1/latest.json",
            "http://0.0.0.0:8080/latest.json",
            "file:///tmp/latest.json",
            "ftp://example.com/latest.json",
            "javascript:alert(1)",
            "not-a-url",
        ] {
            assert!(
                resolve_endpoint_from_raw(Some(rejected)).is_err(),
                "expected endpoint validator to reject {rejected:?}"
            );
        }

        assert_eq!(
            resolve_endpoint_from_raw(Some("https://user:pass@updates.example.com/latest.json")),
            Err(EndpointValidationError::EmbeddedCredentials)
        );
    }

    // Verifies HTTPS manifests cannot redirect downloads onto plaintext loopback or remote HTTP URLs.
    #[test]
    fn enforces_download_url_transport_policy() {
        let https_asset =
            Url::parse("https://github.com/Buktal/pamu/releases/v0.2.0/app.exe").unwrap();
        let loopback_asset = Url::parse("http://127.0.0.1:4000/app.exe").unwrap();
        let remote_http_asset = Url::parse("http://evil.example.com/app.exe").unwrap();

        assert!(validate_download_url(&https_asset, false).is_ok());
        assert!(validate_download_url(&loopback_asset, false).is_err());
        assert!(validate_download_url(&loopback_asset, true).is_ok());
        assert!(validate_download_url(&remote_http_asset, true).is_err());
    }
}

mod packaging_tests {
    use std::ffi::OsStr;

    use pamu_agent_runtime::updater::DesktopUpdatePackagingKind;

    use super::super::packaging::*;

    // Verifies Linux `.AppImage` supports in-app updates while `.deb` degrades cleanly to manual download.
    #[test]
    fn distinguishes_linux_appimage_from_deb_and_dev() {
        assert_eq!(
            detect_packaging_for(
                "linux",
                false,
                Some(OsStr::new("/tmp/Pamu.AppImage")),
                false
            ),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Appimage,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Deb,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", false, Some(OsStr::new("")), true),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Deb,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", true, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", true, None, true),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: true,
            }
        );
    }

    // Verifies Windows NSIS, macOS DMG, development builds, and unknown platforms classify accurately.
    #[test]
    fn classifies_windows_macos_and_unknown_packaging() {
        assert_eq!(
            detect_packaging_for("windows", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Nsis,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("macos", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dmg,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("windows", true, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("freebsd", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Unknown,
                in_app_update_supported: false,
            }
        );
    }
}

mod state_tests {
    use pamu_agent_runtime::updater::{
        DesktopUpdateErrorContext, DesktopUpdatePackagingKind, DesktopUpdateState,
        DesktopUpdateStatus,
    };

    use super::super::{packaging::PackagingCapabilities, state::*};

    fn idle_state() -> DesktopUpdateState {
        initial_state(
            "0.1.0".into(),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Nsis,
                in_app_update_supported: true,
            },
            false,
            None,
            None,
        )
    }

    // Verifies the full happy path from idle through checking, available, downloading, downloaded, preparing, and installing.
    #[test]
    fn transitions_through_full_update_lifecycle() {
        let s0 = idle_state();
        assert_eq!(s0.status, DesktopUpdateStatus::Idle);

        let s1 = on_check_start(&s0, "2026-11-28T00:00:00Z".into());
        assert_eq!(s1.status, DesktopUpdateStatus::Checking);

        let s2 = on_update_available(
            &s1,
            DiscoveredReleaseMeta {
                version: "0.2.0".into(),
                release_notes: Some("## Highlights".into()),
                release_date: Some("2026-11-28T00:00:00Z".into()),
                download_url: "https://example.com/Pamu.exe".into(),
            },
            "2026-11-28T00:00:01Z".into(),
        );
        assert_eq!(s2.status, DesktopUpdateStatus::Available);
        assert_eq!(s2.available_version.as_deref(), Some("0.2.0"));
        assert_eq!(s2.downloaded_version, None);

        let s3 = on_download_start(&s2);
        assert_eq!(s3.status, DesktopUpdateStatus::Downloading);
        assert_eq!(s3.download_progress.unwrap().percent, Some(0));

        let s4 = on_download_progress(&s3, compute_download_progress(500, Some(1000)));
        assert_eq!(s4.download_progress.unwrap().percent, Some(50));

        let s5 = on_download_complete(&s4, "0.2.0".into(), 1000);
        assert_eq!(s5.status, DesktopUpdateStatus::Downloaded);
        assert_eq!(s5.downloaded_version.as_deref(), Some("0.2.0"));
        assert!(s5.can_retry);

        let s6 = on_prepare_install(&s5);
        assert_eq!(s6.status, DesktopUpdateStatus::Preparing);
        assert!(!s6.can_retry);

        let s7 = on_installing(&s6);
        assert_eq!(s7.status, DesktopUpdateStatus::Installing);
    }

    // Verifies re-check failures and no-update responses preserve an already-verified downloaded update.
    #[test]
    fn preserves_downloaded_update_across_recheck_failure_and_no_update() {
        let base = on_update_available(
            &idle_state(),
            DiscoveredReleaseMeta {
                version: "0.2.0".into(),
                release_notes: Some("Release notes".into()),
                release_date: Some("2026-11-28T00:00:00Z".into()),
                download_url: "https://example.com/Pamu.exe".into(),
            },
            "2026-11-28T00:00:00Z".into(),
        );
        let downloaded = on_download_complete(&base, "0.2.0".into(), 2048);

        let checking = on_check_start(&downloaded, "2026-11-28T01:00:00Z".into());
        assert_eq!(checking.downloaded_version.as_deref(), Some("0.2.0"));
        assert_eq!(checking.release_notes.as_deref(), Some("Release notes"));

        let after_fail = on_check_failure(
            &checking,
            "2026-11-28T01:00:05Z".into(),
            "timeout".into(),
            "err-1".into(),
        );
        assert_eq!(after_fail.status, DesktopUpdateStatus::Downloaded);
        assert_eq!(after_fail.downloaded_version.as_deref(), Some("0.2.0"));
        assert_eq!(after_fail.error_context, None);

        let after_no_update = on_no_update(&checking, "2026-11-28T01:05:00Z".into());
        assert_eq!(after_no_update.status, DesktopUpdateStatus::Downloaded);
        assert_eq!(after_no_update.downloaded_version.as_deref(), Some("0.2.0"));
    }

    // Verifies download, verify, and install failures return to the right retryable state with error metadata.
    #[test]
    fn recovers_to_retryable_states_on_download_verify_and_install_failures() {
        let available = on_update_available(
            &idle_state(),
            DiscoveredReleaseMeta {
                version: "0.2.0".into(),
                release_notes: None,
                release_date: None,
                download_url: "https://example.com/Pamu.exe".into(),
            },
            "2026-11-28T00:00:00Z".into(),
        );

        let after_download_err = on_download_failure(
            &on_download_start(&available),
            DesktopUpdateErrorContext::Download,
            "network dropped".into(),
            "err-dl".into(),
        );
        assert_eq!(after_download_err.status, DesktopUpdateStatus::Available);
        assert_eq!(after_download_err.downloaded_version, None);
        assert_eq!(
            after_download_err.error_context,
            Some(DesktopUpdateErrorContext::Download)
        );
        assert_eq!(after_download_err.error_id.as_deref(), Some("err-dl"));
        assert!(after_download_err.can_retry);

        let after_verify_err = on_download_failure(
            &on_download_start(&available),
            DesktopUpdateErrorContext::Verify,
            "signature mismatch".into(),
            "err-sig".into(),
        );
        assert_eq!(after_verify_err.status, DesktopUpdateStatus::Available);
        assert_eq!(
            after_verify_err.error_context,
            Some(DesktopUpdateErrorContext::Verify)
        );
        assert!(after_verify_err.can_retry);

        let downloaded = on_download_complete(&available, "0.2.0".into(), 4096);
        let after_install_err = on_install_failure(
            &on_installing(&on_prepare_install(&downloaded)),
            "installer failed".into(),
            "err-inst".into(),
        );
        assert_eq!(after_install_err.status, DesktopUpdateStatus::Downloaded);
        assert_eq!(
            after_install_err.error_context,
            Some(DesktopUpdateErrorContext::Install)
        );
        assert_eq!(after_install_err.error_id.as_deref(), Some("err-inst"));
        assert!(after_install_err.can_retry);
    }

    // Verifies error sanitization strips credentials and collapses multi-line diagnostics safely.
    #[test]
    fn redacts_secrets_and_multiline_payloads_from_updater_errors() {
        let raw = "GET https://alice:topsecret@example.com/latest.json failed with Bearer sk-ant-1234567890\nsecond line";
        let sanitized = sanitize_updater_error(raw);
        assert!(!sanitized.contains("topsecret"));
        assert!(!sanitized.contains("sk-ant-1234567890"));
        assert!(!sanitized.contains("second line"));
    }
}

mod tauri_backend_tests {
    use super::decode_base64_for_test;

    // Verifies `tauri.conf.json` configures updater artifacts, HTTPS endpoint, passive NSIS mode, and a valid minisign Ed25519 public key.
    #[test]
    fn tauri_conf_contains_valid_updater_config_and_minisign_pubkey() {
        let raw = include_str!("../../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();

        assert_eq!(parsed["bundle"]["createUpdaterArtifacts"], true);
        let updater = &parsed["plugins"]["updater"];
        assert_eq!(updater["windows"]["installMode"], "passive");
        let endpoints = updater["endpoints"].as_array().unwrap();
        assert_eq!(
            endpoints[0].as_str(),
            Some("https://github.com/Buktal/pamu/releases/latest/download/latest.json")
        );

        let pubkey_b64 = updater["pubkey"].as_str().unwrap();
        let pubkey_text = String::from_utf8(decode_base64_for_test(pubkey_b64).unwrap()).unwrap();
        let pk_box = minisign::PublicKeyBox::from_string(&pubkey_text).unwrap();
        assert!(pk_box.into_public_key().is_ok());
    }
}
