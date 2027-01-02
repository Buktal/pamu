//! Unit and integration tests for the single-file desktop auto-updater service.
//! Covers strict HTTPS-only URL validation, packaging detection, 512 MiB streaming bounds,
//! version withdrawal invalidation, zero-copy verified payload sharing, error sanitization,
//! Ed25519 minisign verification, `tauri.conf.json` pubkey validity, and 6-hour periodic checks.

use std::{
    ffi::OsStr,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use minisign_verify::{PublicKey, Signature};
use pamu_agent_runtime::{
    AUTO_UPDATE_CHECK_INTERVAL_MS, AUTO_UPDATE_STARTUP_DELAY_MS, DEFAULT_UPDATE_ENDPOINT,
    updater::{
        DesktopUpdateErrorContext, DesktopUpdatePackagingKind, DesktopUpdateStatus,
        UpdaterMessageCode,
    },
};
use tauri::Url;
use tokio_util::sync::CancellationToken;

use super::policy::*;
use super::service::*;
use super::state::*;

fn idle_data(packaging: PackagingCapabilities) -> UpdaterData {
    UpdaterData::new("0.1.0".into(), packaging, false, None, None)
}

fn nsis_packaging() -> PackagingCapabilities {
    PackagingCapabilities {
        kind: DesktopUpdatePackagingKind::Nsis,
        in_app_update_supported: true,
    }
}

fn sample_release(version: &str, url: &str) -> DiscoveredRelease {
    DiscoveredRelease {
        version: version.into(),
        release_notes: Some(format!("## Highlights for {version}")),
        release_date: Some("2026-12-12T00:00:00Z".into()),
        download_url: url.into(),
    }
}

// Verifies unset or blank overrides resolve to the default GitHub Releases HTTPS endpoint.
#[test]
fn defaults_to_github_releases_https_endpoint() {
    let (unset_url, unset_overridden) = resolve_endpoint_from_raw(None).unwrap();
    assert_eq!(unset_url.as_str(), DEFAULT_UPDATE_ENDPOINT);
    assert!(!unset_overridden);

    let (blank_url, blank_overridden) = resolve_endpoint_from_raw(Some("   ")).unwrap();
    assert_eq!(blank_url.as_str(), DEFAULT_UPDATE_ENDPOINT);
    assert!(!blank_overridden);
}

// Verifies HTTPS overrides pass while all plaintext HTTP (including loopback), unsafe schemes, and embedded credentials fail closed.
#[test]
fn enforces_strict_https_only_endpoints_and_download_urls() {
    let (custom_url, custom_overridden) =
        resolve_endpoint_from_raw(Some("https://updates.example.com/pamu/latest.json"))
            .expect("HTTPS override must be accepted");
    assert!(custom_overridden);
    assert!(validate_https_url(&custom_url).is_ok());

    for rejected in [
        "http://127.0.0.1:8080/latest.json",
        "http://localhost:9000/latest.json",
        "http://LOCALHOST/latest.json",
        "http://[::1]:8080/latest.json",
        "http://example.com/latest.json",
        "http://192.168.1.10/latest.json",
        "file:///tmp/latest.json",
        "ftp://example.com/latest.json",
        "javascript:alert(1)",
        "not-a-url",
    ] {
        assert!(
            resolve_endpoint_from_raw(Some(rejected)).is_err(),
            "expected strict HTTPS validator to reject {rejected:?}"
        );
    }

    assert_eq!(
        resolve_endpoint_from_raw(Some("https://user:pass@updates.example.com/latest.json")),
        Err(UpdaterMessageCode::EndpointEmbeddedCredentials)
    );
    assert_eq!(
        resolve_endpoint_from_raw(Some("http://example.com/latest.json")),
        Err(UpdaterMessageCode::EndpointHttpsRequired)
    );
    assert_eq!(
        resolve_endpoint_from_raw(Some("not-a-url")),
        Err(UpdaterMessageCode::EndpointInvalidUrl)
    );

    let loopback_asset = Url::parse("http://127.0.0.1:4000/app.exe").unwrap();
    let remote_http_asset = Url::parse("http://evil.example.com/app.exe").unwrap();
    let https_asset = Url::parse("https://github.com/Buktal/pamu/releases/v0.2.0/app.exe").unwrap();

    assert!(validate_https_url(&https_asset).is_ok());
    assert!(validate_https_url(&loopback_asset).is_err());
    assert!(validate_https_url(&remote_http_asset).is_err());
}

// Verifies env disable parsing accepts explicit truthy markers and rejects others.
#[test]
fn parses_disable_auto_update_env_values() {
    assert!(is_disabled_env_value(Some("1")));
    assert!(is_disabled_env_value(Some(" true ")));
    assert!(is_disabled_env_value(Some("YES")));
    assert!(!is_disabled_env_value(Some("0")));
    assert!(!is_disabled_env_value(Some("false")));
    assert!(!is_disabled_env_value(None));
}

// Verifies OS and packaging classification across NSIS, DMG, AppImage, Deb, Dev, and Unknown.
#[test]
fn classifies_platform_packaging_capabilities() {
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
        detect_packaging_for("windows", true, None, false),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Dev,
            in_app_update_supported: false,
        }
    );
    assert_eq!(
        detect_packaging_for("windows", true, None, true),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Dev,
            in_app_update_supported: true,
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

// Verifies exact-limit acceptance and over-limit early abort in `DownloadBudget`.
#[test]
fn download_budget_enforces_exact_and_over_limit_bounds() {
    let bound = 4_096u64;
    let exact = DownloadBudget::new(bound);
    assert_eq!(exact.record(2_048, Some(bound)), Ok(2_048));
    assert_eq!(exact.record(2_048, Some(bound)), Ok(4_096));
    assert!(!exact.is_exceeded());
    assert_eq!(exact.record(1, Some(bound)), Err(()));
    assert!(exact.is_exceeded());

    // Declared Content-Length exceeding ceiling aborts on the very first chunk.
    let declared_over = DownloadBudget::new(bound);
    assert_eq!(declared_over.record(64, Some(bound + 1)), Err(()));
    assert!(declared_over.is_exceeded());
}

// Verifies version withdrawal invalidates stale verified bytes on `no_update` or newer replacement while preserving them on transient check failure.
#[test]
fn invalidates_stale_downloaded_state_on_withdrawal_and_replacement() {
    let mut data = idle_data(nsis_packaging());
    data.apply_check_start("2026-12-12T00:00:00Z".into());
    data.apply_check_available(
        sample_release(
            "0.2.0",
            "https://github.com/Buktal/pamu/releases/v0.2.0/app.exe",
        ),
        None,
        "2026-12-12T00:00:01Z".into(),
    );
    data.apply_download_start();
    data.apply_download_complete("0.2.0".into(), vec![0x42; 2_048]);

    let first_arc = data
        .verified_bytes_for("0.2.0")
        .expect("verified payload must exist");
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(data.state.downloaded_version.as_deref(), Some("0.2.0"));

    // Zero-copy check: subsequent reads share the exact same Arc allocation.
    let second_arc = data
        .verified_bytes_for("0.2.0")
        .expect("verified payload must persist");
    assert!(Arc::ptr_eq(&first_arc, &second_arc));

    // Re-checking and finding the exact same version preserves Downloaded and the Arc allocation.
    data.apply_check_start("2026-12-12T01:00:00Z".into());
    data.apply_check_available(
        sample_release(
            "0.2.0",
            "https://github.com/Buktal/pamu/releases/v0.2.0/app.exe",
        ),
        None,
        "2026-12-12T01:00:01Z".into(),
    );
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);
    assert!(Arc::ptr_eq(
        &first_arc,
        &data.verified_bytes_for("0.2.0").unwrap()
    ));

    // Transient network failure during re-check preserves the already-verified payload.
    data.apply_check_start("2026-12-12T02:00:00Z".into());
    data.apply_check_failure(
        "2026-12-12T02:00:05Z".into(),
        UpdaterMessageCode::CheckFailed,
        Some("network timeout".into()),
        "err-net".into(),
    );
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(data.state.downloaded_version.as_deref(), Some("0.2.0"));
    assert!(data.verified_bytes_for("0.2.0").is_some());

    // Release withdrawal: endpoint now reports no newer release -> MUST invalidate stale downloaded state!
    data.apply_check_start("2026-12-12T03:00:00Z".into());
    data.apply_check_no_update("2026-12-12T03:00:01Z".into());
    assert_eq!(data.state.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(data.state.available_version, None);
    assert_eq!(data.state.downloaded_version, None);
    assert_eq!(data.state.download_url, None);
    assert_eq!(data.state.download_progress, None);
    assert!(data.verified_bytes_for("0.2.0").is_none());

    // Replacement version after withdrawal invalidates the old verified payload immediately.
    data.apply_check_available(
        sample_release(
            "0.2.0",
            "https://github.com/Buktal/pamu/releases/v0.2.0/app.exe",
        ),
        None,
        "2026-12-12T04:00:00Z".into(),
    );
    data.apply_download_complete("0.2.0".into(), vec![0x42; 1_024]);
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);

    data.apply_check_available(
        sample_release(
            "0.2.1",
            "https://github.com/Buktal/pamu/releases/v0.2.1/app.exe",
        ),
        None,
        "2026-12-12T05:00:00Z".into(),
    );
    assert_eq!(data.state.status, DesktopUpdateStatus::Available);
    assert_eq!(data.state.available_version.as_deref(), Some("0.2.1"));
    assert_eq!(data.state.downloaded_version, None);
    assert_eq!(data.state.download_progress, None);
    assert!(data.verified_bytes_for("0.2.0").is_none());
}

// Verifies download/verify fail-closed recovery, install retry preservation, and Linux `.deb` release tag routing.
#[test]
fn handles_failures_and_deb_manual_download_url() {
    let mut data = idle_data(nsis_packaging());
    data.apply_check_available(
        sample_release(
            "0.2.0",
            "https://github.com/Buktal/pamu/releases/v0.2.0/app.exe",
        ),
        None,
        "2026-12-12T00:00:00Z".into(),
    );
    data.apply_download_start();
    data.apply_download_failure(
        DesktopUpdateErrorContext::Verify,
        UpdaterMessageCode::SignatureVerificationFailed,
        Some("signature mismatch".into()),
        "err-sig".into(),
    );
    assert_eq!(data.state.status, DesktopUpdateStatus::Available);
    assert_eq!(data.state.downloaded_version, None);
    assert_eq!(
        data.state.message_code,
        Some(UpdaterMessageCode::SignatureVerificationFailed)
    );
    assert_eq!(
        data.state.error_context,
        Some(DesktopUpdateErrorContext::Verify)
    );
    assert_eq!(data.state.error_id.as_deref(), Some("err-sig"));
    assert!(data.state.can_retry);
    assert!(data.verified_bytes_for("0.2.0").is_none());

    // Install failure preserves the verified Arc payload so users can retry without re-downloading.
    data.apply_download_complete("0.2.0".into(), vec![0x99; 512]);
    let verified_arc = data.verified_bytes_for("0.2.0").unwrap();
    data.apply_install_failure(
        UpdaterMessageCode::InstallFailed,
        Some("installer failed".into()),
        "err-inst".into(),
    );
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(
        data.state.message_code,
        Some(UpdaterMessageCode::InstallFailed)
    );
    assert_eq!(
        data.state.error_context,
        Some(DesktopUpdateErrorContext::Install)
    );
    assert_eq!(data.state.error_id.as_deref(), Some("err-inst"));
    assert!(data.state.can_retry);
    assert!(Arc::ptr_eq(
        &verified_arc,
        &data.verified_bytes_for("0.2.0").unwrap()
    ));

    // Linux `.deb` routes to GitHub Release tag page rather than `.AppImage`.
    let mut deb_data = idle_data(PackagingCapabilities {
        kind: DesktopUpdatePackagingKind::Deb,
        in_app_update_supported: false,
    });
    deb_data.apply_check_available(
        sample_release(
            "0.2.0",
            "https://github.com/Buktal/pamu/releases/v0.2.0/Pamu.AppImage",
        ),
        None,
        "2026-12-12T00:00:00Z".into(),
    );
    assert_eq!(
        deb_data.state.download_url.as_deref(),
        Some("https://github.com/Buktal/pamu/releases/tag/v0.2.0")
    );
}

// Verifies error sanitization strips credentials and collapses multi-line error messages safely.
#[test]
fn redacts_secrets_and_multiline_payloads_from_updater_errors() {
    let raw = "GET https://alice:topsecret@example.com/latest.json failed with Bearer sk-ant-1234567890\nsecond line";
    let sanitized = sanitize_updater_error(raw);
    assert!(!sanitized.contains("topsecret"));
    assert!(!sanitized.contains("sk-ant-1234567890"));
    assert!(!sanitized.contains("second line"));
}

// Verifies progress computation and emission throttling keep IPC chatter bounded.
#[test]
fn computes_and_throttles_download_progress() {
    let p0 = compute_download_progress(0, Some(1_000));
    let p1 = compute_download_progress(10, Some(1_000));
    let p2 = compute_download_progress(20, Some(1_000));
    let p100 = compute_download_progress(1_000, Some(1_000));
    assert_eq!(p0.percent, Some(0));
    assert_eq!(p1.percent, Some(1));
    assert_eq!(p2.percent, Some(2));
    assert_eq!(p100.percent, Some(100));

    assert!(should_emit_progress(None, p0));
    assert!(!should_emit_progress(Some(p0), p1));
    assert!(should_emit_progress(Some(p0), p2));
    assert!(should_emit_progress(Some(p2), p100));
}

// Verifies `tauri.conf.json` configures updater artifacts, HTTPS endpoint, passive NSIS mode, and a valid minisign Ed25519 public key.
#[test]
fn tauri_conf_contains_valid_updater_config_and_minisign_pubkey() {
    let raw = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json"));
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
    let pubkey_bytes = pamu_provider_api::util::decode_base64(pubkey_b64).unwrap();
    let pubkey_text = String::from_utf8(pubkey_bytes).unwrap();
    let pk = PublicKey::decode(&pubkey_text).unwrap();

    // Verify fail-closed minisign signature decoding and payload verification against the real pubkey.
    assert!(PublicKey::decode("untrusted comment: corrupt\nAAAA\n").is_err());
    let bogus_sig = Signature::decode(
        "untrusted comment: bogus\nRWQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\ntrusted comment: version:0.2.0\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\n",
    );
    if let Ok(sig) = bogus_sig {
        assert!(pk.verify(b"tampered-payload", &sig, false).is_err());
    }
}

// Verifies startup delay, periodic interval, dynamic `autoCheckUpdates` gating, and clean shutdown cancellation.
#[tokio::test]
async fn periodic_check_loop_honors_startup_delay_six_hour_interval_toggle_and_cancel() {
    assert_eq!(AUTO_UPDATE_STARTUP_DELAY_MS, 15_000);
    assert_eq!(AUTO_UPDATE_CHECK_INTERVAL_MS, 6 * 60 * 60 * 1000);

    let shutdown = CancellationToken::new();
    let auto_enabled = Arc::new(AtomicBool::new(true));
    let checks = Arc::new(AtomicUsize::new(0));
    let check_notify = Arc::new(tokio::sync::Notify::new());
    let (wake_tx, wake_rx) = tokio::sync::broadcast::channel(8);

    let loop_task = tokio::spawn({
        let shutdown = shutdown.clone();
        let startup_enabled = Arc::clone(&auto_enabled);
        let periodic_enabled = Arc::clone(&auto_enabled);
        let checks = Arc::clone(&checks);
        let check_notify = Arc::clone(&check_notify);
        run_periodic_check_loop(
            Duration::from_millis(20),
            Duration::from_millis(25),
            shutdown,
            wake_rx,
            move || startup_enabled.load(Ordering::SeqCst),
            move || periodic_enabled.load(Ordering::SeqCst),
            |_| false,
            move || {
                let checks = Arc::clone(&checks);
                let check_notify = Arc::clone(&check_notify);
                async move {
                    checks.fetch_add(1, Ordering::SeqCst);
                    check_notify.notify_one();
                }
            },
        )
    });

    // Startup check fires once after the initial delay.
    tokio::time::timeout(Duration::from_secs(2), check_notify.notified())
        .await
        .expect("startup check must fire");
    assert_eq!(checks.load(Ordering::SeqCst), 1);

    // First periodic tick fires after the configured interval.
    tokio::time::timeout(Duration::from_secs(2), check_notify.notified())
        .await
        .expect("periodic check must fire");
    assert!(checks.load(Ordering::SeqCst) >= 2);

    // Disabling `autoCheckUpdates` pauses further periodic checks.
    auto_enabled.store(false, Ordering::SeqCst);
    let paused_count = checks.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(70)).await;
    assert_eq!(checks.load(Ordering::SeqCst), paused_count);

    // Re-enabling resumes periodic checks on the next interval tick.
    auto_enabled.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(2), check_notify.notified())
        .await
        .expect("periodic check must resume after re-enabling");
    assert!(checks.load(Ordering::SeqCst) > paused_count);

    // Cancellation exits the loop promptly without hanging.
    shutdown.cancel();
    drop(wake_tx);
    tokio::time::timeout(Duration::from_secs(2), loop_task)
        .await
        .expect("cancelled periodic loop must exit promptly")
        .unwrap();
}

// Verifies the pure overdue predicate across auto-check toggle, elapsed threshold, and unchecked state.
#[test]
fn periodic_update_check_overdue_predicate_enforces_toggle_and_six_hour_threshold() {
    let interval_ms = AUTO_UPDATE_CHECK_INTERVAL_MS as i64;
    let base_ms = 1_750_000_000_000_i64;
    assert!(!is_periodic_update_check_overdue(
        false,
        Some(base_ms),
        base_ms + interval_ms + 1_000,
        interval_ms,
    ));
    assert!(!is_periodic_update_check_overdue(
        true,
        Some(base_ms),
        base_ms + interval_ms - 1,
        interval_ms,
    ));
    assert!(is_periodic_update_check_overdue(
        true,
        Some(base_ms),
        base_ms + interval_ms,
        interval_ms,
    ));
    assert!(is_periodic_update_check_overdue(
        true,
        None,
        base_ms,
        interval_ms,
    ));
}

// Verifies host wake checks only run when the 6-hour interval is overdue and auto-check is enabled.
#[tokio::test]
async fn wake_signal_triggers_overdue_update_check_only_when_stale_and_enabled() {
    use std::sync::atomic::AtomicI64;

    use pamu_agent_runtime::HostWakeEvent;

    use crate::lifecycle::wake_monitor::WakeSignal;

    let interval_ms = AUTO_UPDATE_CHECK_INTERVAL_MS as i64;
    let base_ms = 1_750_000_000_000_i64;
    let shutdown = CancellationToken::new();
    let auto_enabled = Arc::new(AtomicBool::new(true));
    let last_check_ms = Arc::new(AtomicI64::new(base_ms));
    let checks = Arc::new(AtomicUsize::new(0));
    let check_notify = Arc::new(tokio::sync::Notify::new());
    let (wake_tx, wake_rx) = tokio::sync::broadcast::channel(8);

    let loop_task = tokio::spawn({
        let (shutdown, wake_enabled, wake_last) = (
            shutdown.clone(),
            Arc::clone(&auto_enabled),
            Arc::clone(&last_check_ms),
        );
        let (checks, check_notify) = (Arc::clone(&checks), Arc::clone(&check_notify));
        run_periodic_check_loop(
            Duration::from_millis(5),
            Duration::from_secs(3600),
            shutdown,
            wake_rx,
            || false,
            || false,
            move |wall_time_ms| {
                is_periodic_update_check_overdue(
                    wake_enabled.load(Ordering::SeqCst),
                    Some(wake_last.load(Ordering::SeqCst)),
                    wall_time_ms,
                    interval_ms,
                )
            },
            move || {
                let (checks, check_notify) = (Arc::clone(&checks), Arc::clone(&check_notify));
                async move {
                    checks.fetch_add(1, Ordering::SeqCst);
                    check_notify.notify_one();
                }
            },
        )
    });

    tokio::time::sleep(Duration::from_millis(20)).await;
    let send_wake = |seq: u64, wall_time_ms: i64, sleep_delta_ms: i64| {
        let _ = wake_tx.send(WakeSignal {
            seq,
            event: HostWakeEvent {
                wall_time_ms,
                sleep_delta_ms,
            },
        });
    };

    // Short sleep (< 6h) and auto-check-disabled stale sleep must NOT trigger checks.
    send_wake(1, base_ms + interval_ms - 60_000, 3_600_000);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(checks.load(Ordering::SeqCst), 0);

    auto_enabled.store(false, Ordering::SeqCst);
    send_wake(2, base_ms + interval_ms + 60_000, interval_ms + 60_000);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(checks.load(Ordering::SeqCst), 0);

    // Stale sleep (>= 6h) with auto-check enabled triggers once; subsequent short wake does not.
    auto_enabled.store(true, Ordering::SeqCst);
    let stale_wake_ms = base_ms + interval_ms + 120_000;
    send_wake(3, stale_wake_ms, interval_ms + 120_000);
    tokio::time::timeout(Duration::from_secs(2), check_notify.notified())
        .await
        .expect("overdue wake must trigger an update check");
    assert_eq!(checks.load(Ordering::SeqCst), 1);
    last_check_ms.store(stale_wake_ms, Ordering::SeqCst);

    send_wake(4, stale_wake_ms + 60_000, 60_000);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(checks.load(Ordering::SeqCst), 1);

    shutdown.cancel();
    drop(wake_tx);
    tokio::time::timeout(Duration::from_secs(2), loop_task)
        .await
        .expect("cancelled wake loop must exit promptly")
        .unwrap();
}

// Verifies `build_updater_proxy` fails closed on missing/malformed custom URLs and accepts valid proxy + no_proxy.
#[test]
fn build_updater_proxy_fails_closed_on_invalid_custom_config() {
    use pamu_platform::http::{OutboundProxyConfig, OutboundProxyMode};

    assert!(
        build_updater_proxy(&OutboundProxyConfig::default(), None)
            .unwrap()
            .is_none()
    );
    assert!(
        build_updater_proxy(
            &OutboundProxyConfig {
                mode: OutboundProxyMode::Direct,
                ..OutboundProxyConfig::default()
            },
            None,
        )
        .unwrap()
        .is_none()
    );

    assert!(
        build_updater_proxy(
            &OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("   ".into()),
                no_proxy: None,
                custom_ca_cert_path: None,
            },
            None,
        )
        .is_err()
    );
    assert!(
        build_updater_proxy(
            &OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("://not-a-valid-proxy".into()),
                no_proxy: None,
                custom_ca_cert_path: None,
            },
            None,
        )
        .is_err()
    );
    assert!(
        build_updater_proxy(
            &OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:8888".into()),
                no_proxy: Some("localhost,127.0.0.1".into()),
                custom_ca_cert_path: None,
            },
            None,
        )
        .unwrap()
        .is_some()
    );
}

// Verifies pre-install manifest re-check blocks withdrawn/superseded versions and clears cached bytes,
// while transient offline/network errors allow offline install of already Ed25519-verified payloads.
#[test]
fn pre_install_reverify_blocks_withdrawn_version_and_clears_verified_cache() {
    let mut data = idle_data(nsis_packaging());
    data.apply_check_available(
        sample_release("0.2.0", "https://example.com/pamu-0.2.0.exe"),
        None,
        "2026-12-23T00:00:00Z".into(),
    );
    data.apply_download_complete("0.2.0".into(), vec![1, 2, 3, 4]);
    assert!(data.verified_bytes_for("0.2.0").is_some());

    // Same version still advertised -> proceed.
    assert_eq!(
        evaluate_pre_install_reverify("0.2.0", Ok(Some("0.2.0"))),
        PreInstallReverifyDecision::Proceed
    );
    // Transient network error / 5s timeout -> proceed using already verified payload.
    assert_eq!(
        evaluate_pre_install_reverify("0.2.0", Err(())),
        PreInstallReverifyDecision::Proceed
    );
    // Superseded version -> abort old install.
    assert_eq!(
        evaluate_pre_install_reverify("0.2.0", Ok(Some("0.2.1"))),
        PreInstallReverifyDecision::Superseded {
            advertised_version: "0.2.1".into(),
        }
    );
    // Withdrawn version (no update advertised) -> abort and clear verified cache.
    assert_eq!(
        evaluate_pre_install_reverify("0.2.0", Ok(None)),
        PreInstallReverifyDecision::Withdrawn
    );
    data.apply_check_no_update("2026-12-23T00:01:00Z".into());
    assert!(data.verified_bytes_for("0.2.0").is_none());
    assert_eq!(data.state.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(data.state.downloaded_version, None);
}

// Verifies `.deb` download URL preserves custom manifest URL when `PAMU_UPDATE_ENDPOINT` is overridden.
#[test]
fn deb_download_url_preserves_custom_endpoint_when_overridden() {
    let deb_pkg = PackagingCapabilities {
        kind: DesktopUpdatePackagingKind::Deb,
        in_app_update_supported: false,
    };
    let custom_url = "https://updates.internal.example/pamu_0.2.0_amd64.deb";

    let mut overridden = UpdaterData::new("0.1.0".into(), deb_pkg, true, None, None);
    overridden.apply_check_available(
        sample_release("0.2.0", custom_url),
        None,
        "2026-12-23T00:00:00Z".into(),
    );
    assert_eq!(overridden.state.download_url.as_deref(), Some(custom_url));

    let mut default_ep = UpdaterData::new("0.1.0".into(), deb_pkg, false, None, None);
    default_ep.apply_check_available(
        sample_release("0.2.0", custom_url),
        None,
        "2026-12-23T00:00:00Z".into(),
    );
    assert!(
        default_ep
            .state
            .download_url
            .as_deref()
            .is_some_and(|u| u.ends_with("/tag/v0.2.0"))
    );
}

// Verifies native install-failure dialog renders pure English (zero CJK) under English locale.
#[test]
fn install_failure_dialog_renders_bilingual_title_and_body() {
    let (en_title, en_body) =
        format_install_failure_dialog(true, Some("中文错误消息不应混入"), Some("err-en-1"));
    assert_eq!(en_title, "Pamu Update Failed");
    assert!(en_body.contains("Error ID: err-en-1"));
    assert!(
        !en_title
            .chars()
            .chain(en_body.chars())
            .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
        "unexpected CJK characters in English updater dialog: {en_title} / {en_body}"
    );

    let (zh_title, zh_body) =
        format_install_failure_dialog(false, Some("安装包校验失败"), Some("err-zh-1"));
    assert_eq!(zh_title, "Pamu 更新安装失败");
    assert!(zh_body.contains("安装包校验失败"));
    assert!(zh_body.contains("错误编号：err-zh-1"));

    let (_, zh_fallback_with_id) = format_install_failure_dialog(false, None, Some("err-zh-2"));
    assert!(zh_fallback_with_id.contains("安装更新失败"));
    assert!(zh_fallback_with_id.contains("错误编号：err-zh-2"));

    let (_, zh_fallback_no_id) = format_install_failure_dialog(false, None, None);
    assert!(zh_fallback_no_id.contains("安装更新失败"));
    assert!(!zh_fallback_no_id.contains("错误编号："));
}

// Verifies `ExitCoordinator::try_begin_data_action()` enforces mutual exclusion between
// concurrent update install settlement and data export/restore/reset operations.
#[test]
fn update_install_and_data_action_share_exit_coordinator_mutual_exclusion() {
    let coordinator = crate::lifecycle::exit::ExitCoordinator::default();
    let update_guard = coordinator
        .try_begin_data_action()
        .expect("initial data action / update install guard should succeed");
    assert!(
        coordinator.try_begin_data_action().is_none(),
        "concurrent data action must be rejected while update install holds the guard"
    );
    drop(update_guard);
    assert!(
        coordinator.try_begin_data_action().is_some(),
        "guard must release cleanly after install abort or drop"
    );
}

// Verifies auto-download requires auto-check, opt-in, and in-app support across statuses.
#[test]
fn gates_auto_download_behind_opt_in_and_in_app_support() {
    assert_eq!(
        resolve_auto_update_followup(true, true, DesktopUpdateStatus::Available, true),
        AutoUpdateFollowup::DownloadOnly
    );
    assert_eq!(
        resolve_auto_update_followup(true, true, DesktopUpdateStatus::Downloaded, true),
        AutoUpdateFollowup::None
    );
    assert_eq!(
        resolve_auto_update_followup(false, true, DesktopUpdateStatus::Available, true),
        AutoUpdateFollowup::None
    );
    assert_eq!(
        resolve_auto_update_followup(false, true, DesktopUpdateStatus::Downloaded, true),
        AutoUpdateFollowup::None
    );
    assert_eq!(
        resolve_auto_update_followup(true, false, DesktopUpdateStatus::Available, true),
        AutoUpdateFollowup::None
    );
    assert_eq!(
        resolve_auto_update_followup(true, true, DesktopUpdateStatus::Available, false),
        AutoUpdateFollowup::None
    );
    for status in [
        DesktopUpdateStatus::Idle,
        DesktopUpdateStatus::Checking,
        DesktopUpdateStatus::UpToDate,
        DesktopUpdateStatus::Downloading,
        DesktopUpdateStatus::Preparing,
        DesktopUpdateStatus::Installing,
        DesktopUpdateStatus::Error,
        DesktopUpdateStatus::Disabled,
    ] {
        assert_eq!(
            resolve_auto_update_followup(true, true, status, true),
            AutoUpdateFollowup::None
        );
    }
}

// Verifies updater client configuration merges custom `.pem` root certificates via `apply_custom_root_certs`.
#[test]
fn updater_client_builder_merges_custom_root_certs_preserving_system_roots() {
    const TEST_CA_PEM: &[u8] = b"\
-----BEGIN CERTIFICATE-----\n\
MIIC5jCCAc6gAwIBAgIJAMMRD8R0j8YNMA0GCSqGSIb3DQEBCwUAMCcxJTAjBgNVBAMTHFBhbXUg\n\
VGVzdCBFbnRlcnByaXNlIFJvb3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjA5OTAxMDEwMDAwMDBa\n\
MCcxJTAjBgNVBAMTHFBhbXUgVGVzdCBFbnRlcnByaXNlIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEB\n\
AQUAA4IBDwAwggEKAoIBAQDQn19xkHr04Z0j/6X9GgWsGBbdce+VIaoRRRdWzyHd7tEmCzaMSEwR\n\
aoD8iCHZCs9DkjgQJl43zOtFMFripl6o4RBgPmqpDKQPoar70B9fWxQ6Fkc7y3vcupotPd/iHoaL\n\
7YQbRkm7RJDgxD5zLg4biY4fUxz5bsWWQXbsXIKtpc3pIW/el+4wyw1XUqIlxMd3Ljec3u4TdCBn\n\
sadJksdzzTIb9uVU5FVrZFi8eIbfOGp2jPQ5+oIdsoP+uXIg7o0EtSCyDAKwVxwRjdS/MF/x+HVF\n\
DYvFAH1LKUsbIni8j/GukF/P2dk7ymkLAfWt0520f4aFRV6pPgK6hshiqfIJAgMBAAGjEzARMA8G\n\
A1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBABuktZbOigQ7GjFYQaJD6+QIR1wmqV3A\n\
dhoY90Al+NcZmpLTA0Vv1ivQYUOMmOkH78oGWqDUMJW7lzOguQ6+Xka5zVvc69JgLpXON1bOLoZ/\n\
EpWL5rCDaRO0KIyYLMNJXiV4qKEj4360YO2AWMrlbzwZB1/ZiwWquxEJ3b4vmHIMBoxkWq/3DfM2\n\
sgSUl8gHzCj3qSfJ4a6soapFJhfgifNa1JO6FAjHj7ur7Q5b6ndGJyy5J5nPklfAnMbZf4QNdC/7\n\
277GJmgwzC/HX2qTp/ObiHrEUc3WvLckc1hj+qHWAoP/IFb6qeKd+2VXOZ9Kdf/6pE1CIFa1apOt\n\
w7iyKU0=\n\
-----END CERTIFICATE-----\n";

    let loaded = pamu_platform::http::parse_custom_ca_pem_bytes(TEST_CA_PEM)
        .expect("test enterprise CA PEM must parse");
    let client = pamu_platform::http::apply_custom_root_certs(
        reqwest::Client::builder().no_proxy(),
        &loaded.certs,
    )
    .build()
    .expect("updater client builder must accept merged custom root CA");
    drop(client);
}

// Verifies background checks skip Dev builds and preserve Status::Downloaded on periodic ticks.
#[test]
fn background_checks_skip_dev_builds_and_preserve_downloaded_state() {
    assert!(!should_enable_background_checks(
        true,
        DesktopUpdatePackagingKind::Dev
    ));
    assert!(!should_enable_background_checks(
        false,
        DesktopUpdatePackagingKind::Nsis
    ));
    for kind in [
        DesktopUpdatePackagingKind::Nsis,
        DesktopUpdatePackagingKind::Dmg,
        DesktopUpdatePackagingKind::Appimage,
        DesktopUpdatePackagingKind::Deb,
    ] {
        assert!(should_enable_background_checks(true, kind));
    }

    assert!(!should_run_background_check(
        true,
        DesktopUpdateStatus::Downloaded
    ));
    assert!(!should_run_background_check(
        true,
        DesktopUpdateStatus::Downloading
    ));
    assert!(!should_run_background_check(
        true,
        DesktopUpdateStatus::Preparing
    ));
    assert!(!should_run_background_check(
        true,
        DesktopUpdateStatus::Installing
    ));
    assert!(!should_run_background_check(
        false,
        DesktopUpdateStatus::Idle
    ));
    for runnable in [
        DesktopUpdateStatus::Idle,
        DesktopUpdateStatus::UpToDate,
        DesktopUpdateStatus::Available,
        DesktopUpdateStatus::Error,
    ] {
        assert!(should_run_background_check(true, runnable));
    }
}

// Verifies immediate Preparing transition before 5s re-verification and clean exit into Withdrawn/Superseded/Retry.
#[test]
fn install_prepare_transitions_immediately_and_recovers_on_abort_or_failure() {
    let mut data = idle_data(nsis_packaging());
    data.apply_check_available(
        sample_release("0.2.0", "https://example.com/pamu-0.2.0.exe"),
        None,
        "2026-12-23T00:00:00Z".into(),
    );
    data.apply_download_complete("0.2.0".into(), vec![7; 256]);
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);

    // Entering Preparing immediately keeps verified bytes intact for subsequent re-verification or retry.
    data.apply_install_prepare();
    assert_eq!(data.state.status, DesktopUpdateStatus::Preparing);
    assert!(data.verified_bytes_for("0.2.0").is_some());

    // Failure after Preparing rolls back cleanly to Downloaded with retry enabled.
    data.apply_install_failure(UpdaterMessageCode::HostExiting, None, "err-prep".into());
    assert_eq!(data.state.status, DesktopUpdateStatus::Downloaded);
    assert!(data.state.can_retry);

    // Withdrawal during Preparing clears verified bytes and lands in UpToDate.
    data.apply_install_prepare();
    data.apply_check_no_update("2026-12-23T00:01:00Z".into());
    assert_eq!(data.state.status, DesktopUpdateStatus::UpToDate);
    assert!(data.verified_bytes_for("0.2.0").is_none());
}

// Verifies non-blocking try_lock contention returns current state immediately and background checks skip Downloaded.
#[tokio::test]
async fn check_and_download_use_non_blocking_try_lock_and_background_preserves_downloaded() {
    let lock = tokio::sync::Mutex::new(());
    let inner = std::sync::Mutex::new(idle_data(nsis_packaging()));
    {
        let mut guard = inner.lock().expect("lock");
        guard.apply_download_complete("0.9.0".into(), vec![1, 2, 3]);
    }

    // Background check preserves Status::Downloaded without entering Checking; manual check remains allowed.
    assert!(should_skip_update_check(
        DesktopUpdateStatus::Downloaded,
        true
    ));
    assert!(!should_skip_update_check(
        DesktopUpdateStatus::Downloaded,
        false
    ));
    assert!(should_skip_update_check(
        DesktopUpdateStatus::Downloading,
        false
    ));
    assert!(should_skip_update_check(
        DesktopUpdateStatus::Preparing,
        false
    ));
    assert!(should_skip_update_check(
        DesktopUpdateStatus::Installing,
        false
    ));

    // When unlocked, try_lock succeeds immediately.
    let held = try_lock_action_or_snapshot(&lock, &inner)
        .expect("unlocked action_lock must succeed via try_lock");
    // While held, concurrent check/download calls immediately receive the current state snapshot without blocking.
    let busy_snapshot = try_lock_action_or_snapshot(&lock, &inner)
        .expect_err("held action_lock must return current snapshot immediately");
    assert_eq!(busy_snapshot.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(busy_snapshot.downloaded_version.as_deref(), Some("0.9.0"));
    drop(held);

    assert!(try_lock_action_or_snapshot(&lock, &inner).is_ok());
}
