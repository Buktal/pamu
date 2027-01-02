//! Integration and boundary tests for streaming `DiagnosticBundleBuilder` verifying real `.zip` extraction,
//! strict whitelist enforcement, three-layer redaction, explicit LLM token-count allowlist,
//! exact 10 MiB limit retention, chronological trimming of older logs, and atomic file replacement.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read},
    path::PathBuf,
    time::{Duration, SystemTime},
};

use serde_json::Value;
use zip::ZipArchive;

use super::*;

/// Extracts every entry from a real `.zip` byte buffer into a map of `archive_path -> utf8_content`.
fn unzip_all_text(zip_bytes: &[u8]) -> BTreeMap<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes)).expect("valid zip archive");
    let mut entries = BTreeMap::new();
    for idx in 0..archive.len() {
        let mut file = archive.by_index(idx).expect("zip entry");
        let name = file.name().expect("valid entry name").into_owned();
        let mut body = String::new();
        file.read_to_string(&mut body).expect("utf-8 zip entry");
        entries.insert(name, body);
    }
    entries
}

/// Streams a bundle into an in-memory cursor and returns `(summary, zip_bytes)`.
fn build_to_vec(
    input: DiagnosticBundleInput,
) -> Result<(DiagnosticBundleWriteSummary, Vec<u8>), DiagnosticBundleError> {
    let mut cursor = Cursor::new(Vec::new());
    let summary = DiagnosticBundleBuilder::write_to(input, &mut cursor)?;
    let bytes = cursor.into_inner();
    assert_eq!(summary.bytes_written, bytes.len() as u64);
    Ok((summary, bytes))
}

/// Generates a deterministic high-entropy ASCII string of length `len` so deflate cannot trivially collapse it.
fn incompressible_ascii(seed: u64, len: usize) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut state = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut out = String::with_capacity(len);
    for _ in 0..len {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let idx = ((state >> 58) & 0x3F) as usize;
        out.push(ALPHABET[idx] as char);
    }
    out
}

/// Builds a baseline `DiagnosticBundleInput` pointing at `log_dir`.
fn sample_input(log_dir: PathBuf) -> DiagnosticBundleInput {
    DiagnosticBundleInput {
        app_version: "0.1.0".to_string(),
        run_id: "11111111-2222-3333-4444-555555555555".to_string(),
        os: "windows".to_string(),
        arch: "x86_64".to_string(),
        packaging: "nsis".to_string(),
        generated_at_ms: 1_764_315_900_000, // 2025-11-28T07:45:00Z
        home_dir: Some(PathBuf::from(r"C:\Users\Alice")),
        log_dir: Some(log_dir),
        log_failure_id: None,
        workspace_roots: vec![
            PathBuf::from(r"C:\Users\Alice\Projects\Pamu"),
            PathBuf::from(r"C:\Users\Alice\Projects\Pamu\nested-pkg"),
        ],
        known_secrets: vec![
            "super-store-secret-value-9988".to_string(),
            "opencode-remote-pass-7766".to_string(),
        ],
        settings: DiagnosticSettingsSnapshot {
            version: 1,
            theme: "dark".to_string(),
            language: "zh-cn".to_string(),
            window_maximized: Some(false),
            default_provider_instance_id: Some("claude".to_string()),
            onboarding_dismissed: true,
            terminal_shell: Some(r"C:\Users\Alice\bin\pwsh.exe".to_string()),
            auto_check_updates: true,
            auto_download_updates: false,
            auto_archive_enabled: false,
            auto_archive_after_days: 30,
            worktrees_directory: Some(r"C:\Users\Alice\Worktrees".to_string()),
            previous_worktrees_directories: vec![r"C:\Users\Alice\OldWorktrees".to_string()],
            close_to_tray: true,
            launch_at_login: true,
            start_minimized_to_tray: true,
            ui_zoom_percent: 110,
            ui_font_size: 14,
            ui_font_family: None,
            code_font_size: 13,
            code_font_family: None,
            code_word_wrap: false,
            terminal_font_size: 13,
            terminal_font_family: None,
            preferred_external_editor: Some(r"C:\Users\Alice\Editors\code.cmd".to_string()),
            outbound_proxy_mode: crate::host_contracts::OutboundProxyMode::Custom,
            outbound_proxy_custom_url: Some(
                "http://proxyuser:proxypass123@proxy.internal:8080".to_string(),
            ),
            outbound_proxy_no_proxy: Some("localhost,127.0.0.1".to_string()),
            outbound_proxy_has_password: false,
            outbound_proxy_custom_ca_cert_path: Some(r"C:\Users\Alice\certs\corp-root.pem".to_string()),
            disabled_user_skills: vec!["legacy-skill".to_string()],
            provider_instance_count: 5,
            external_mcp_server_count: 2,
        },
        providers: vec![DiagnosticProviderSnapshot {
            id: "opencode-remote".to_string(),
            provider_kind: "opencode".to_string(),
            display_name: "Remote OpenCode".to_string(),
            enabled: true,
            builtin_default: false,
            executable_path: Some(r"C:\Users\Alice\Projects\Pamu\bin\opencode.exe".to_string()),
            home_path: Some(r"C:\Users\Alice\.opencode".to_string()),
            shadow_home_path: None,
            server_url: Some(
                "https://admin:opencode-remote-pass-7766@code.example.com:4096?api_key=url_key_secret"
                    .to_string(),
            ),
            auth_method: Some("basic".to_string()),
            has_api_key: false,
            has_server_password: true,
            launch_args: vec![
                "--workspace".to_string(),
                r"C:\Users\Alice\Projects\Pamu\nested-pkg".to_string(),
            ],
            custom_models: vec!["gpt-5".to_string()],
            environment: vec![
                DiagnosticProviderEnvSnapshot {
                    name: "ANTHROPIC_API_KEY".to_string(),
                    sensitive: true,
                    configured: true,
                    value: None,
                },
                DiagnosticProviderEnvSnapshot {
                    name: "CUSTOM_ACCESS_TOKEN".to_string(),
                    sensitive: false,
                    configured: true,
                    value: Some("leaked-non-marked-secret".to_string()),
                },
                DiagnosticProviderEnvSnapshot {
                    name: "PROJECT_HOME".to_string(),
                    sensitive: false,
                    configured: true,
                    value: Some(r"C:\Users\Alice\Projects\Pamu".to_string()),
                },
            ],
        }],
        external_mcp_servers: Vec::new(),
        max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    }
}

/// Verifies strict file whitelist (including crash logs), excluded sensitive stores, three-layer redaction, and allowlisted token counts.
#[test]
fn streams_whitelisted_redacted_zip_and_excludes_sensitive_stores() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    // Non-whitelisted files that must NEVER appear inside the archive.
    fs::write(log_dir.join("running"), "run-id").unwrap();
    fs::write(log_dir.join("secrets.enc"), "encrypted-secret-blob").unwrap();
    fs::write(
        log_dir.join("agent.sqlite3"),
        "SQLite format 3 chat history",
    )
    .unwrap();
    fs::write(
        log_dir.join("agent.sqlite3-wal"),
        "sqlite-wal-sensitive-turn-body",
    )
    .unwrap();
    fs::write(
        log_dir.join("agent.sqlite3-shm"),
        "sqlite-shm-sensitive-frame",
    )
    .unwrap();
    fs::write(
        log_dir.join("workspace-source.rs"),
        "fn secret_business_logic() {}",
    )
    .unwrap();
    fs::write(log_dir.join("unrelated.log"), "do not include").unwrap();

    // Whitelisted rotated log, active log, and independent crash log.
    let archived_line = serde_json::json!({
        "timestamp_ms": 1_764_315_000_000_u64,
        "version": "0.1.0",
        "run_id": "old-run",
        "stage": "provider",
        "level": "WARN",
        "summary": "Failed with super-store-secret-value-9988 at C:\\Users\\Alice\\Projects\\Pamu\\nested-pkg\\src\\main.rs and c:/users/alice/appdata/pamu",
        "max_tokens": 4096,
        "budget_tokens": 2048,
        "cache_read_input_tokens": 128,
        "access_tokens": ["at_secret_1", "at_secret_2"],
        "refresh_tokens": "rt_secret_val",
        "session_tokens": "st_secret_val",
        "cookie": "sid=cookie_secret_val",
        "dsn": "postgres://alice:dbpass@db.local/pamu"
    });
    fs::write(
        log_dir.join("pamu_2025-11-27.log"),
        format!("{archived_line}\n"),
    )
    .unwrap();

    let active_line = serde_json::json!({
        "timestamp_ms": 1_764_315_500_000_u64,
        "version": "0.1.0",
        "run_id": "11111111-2222-3333-4444-555555555555",
        "stage": "runtime",
        "level": "ERROR",
        "summary": "Authorization: Bearer tok_live_abc123456789 jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c key=sk-ant-api03-testsecret9876543210 pat=ghp_abcdefghijklmnopqrstuvwxyz1234567890 https://bob:pw123@proxy.local/v1?access_token=qtok_999 workspace C:\\Users\\Alice\\Projects\\Pamu\\README.md"
    });
    fs::write(log_dir.join("pamu.log"), format!("{active_line}\n")).unwrap();

    let crash_line = serde_json::json!({
        "timestamp_ms": 1_764_315_600_000_u64,
        "stage": "host",
        "level": "ERROR",
        "summary": "panic near D:\\Temp\\Alice\\crash.tmp"
    });
    fs::write(log_dir.join("crash.log"), format!("{crash_line}\n")).unwrap();

    assert_eq!(
        format_suggested_file_name("0.1.0", 1_764_315_900_000),
        "pamu-diagnostics-v0.1.0-20251128-074500Z.zip"
    );

    let (summary, zip_bytes) = build_to_vec(sample_input(log_dir)).expect("build succeeds");
    assert!(!summary.truncated);
    assert_eq!(summary.included_events, 3);
    assert_eq!(summary.omitted_events, 0);

    let entries = unzip_all_text(&zip_bytes);
    let keys: Vec<&str> = entries.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        vec![
            "environment.json",
            "external_mcp.redacted.json",
            "logs/crash.jsonl",
            "logs/pamu.jsonl",
            "logs/pamu_2025-11-27.jsonl",
            "manifest.json",
            "providers.redacted.json",
            "settings.redacted.json",
        ]
    );

    // Inspect every single unzipped file to guarantee zero leakage.
    let combined_text: String = entries.values().cloned().collect::<Vec<_>>().join("\n");
    for forbidden in [
        "super-store-secret-value-9988",
        "opencode-remote-pass-7766",
        "url_key_secret",
        "leaked-non-marked-secret",
        "at_secret_1",
        "at_secret_2",
        "rt_secret_val",
        "st_secret_val",
        "cookie_secret_val",
        "alice:dbpass",
        "tok_live_abc123456789",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
        "sk-ant-api03-testsecret9876543210",
        "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
        "bob:pw123",
        "proxyuser:proxypass123",
        "qtok_999",
        "C:\\Users\\Alice",
        "c:/users/alice",
        "D:\\Temp\\Alice",
        "encrypted-secret-blob",
        "SQLite format 3",
        "sqlite-wal-sensitive-turn-body",
        "sqlite-shm-sensitive-frame",
        "secret_business_logic",
        "do not include",
    ] {
        assert!(
            !combined_text.contains(forbidden),
            "forbidden content leaked into zip: {forbidden}"
        );
    }

    let settings_out: Value = serde_json::from_str(&entries["settings.redacted.json"]).unwrap();
    assert_eq!(settings_out["autoCheckUpdates"], true);
    assert_eq!(settings_out["closeToTray"], true);
    assert_eq!(settings_out["launchAtLogin"], true);
    assert_eq!(settings_out["startMinimizedToTray"], true);
    assert_eq!(settings_out["uiZoomPercent"], 110);
    assert_eq!(settings_out["outboundProxyMode"], "custom");
    assert_eq!(settings_out["outboundProxyNoProxy"], "localhost,127.0.0.1");
    assert_eq!(
        settings_out["outboundProxyCustomCaCertPath"],
        r"~\certs\corp-root.pem"
    );
    assert_eq!(settings_out["externalMcpServerCount"], 2);
    assert_eq!(
        settings_out["disabledUserSkills"],
        serde_json::json!(["legacy-skill"])
    );
    assert_eq!(settings_out["worktreesDirectory"], r"~\Worktrees");
    assert_eq!(
        settings_out["previousWorktreesDirectories"],
        serde_json::json!([r"~\OldWorktrees"])
    );
    assert_eq!(
        settings_out["preferredExternalEditor"],
        r"~\Editors\code.cmd"
    );
    assert!(
        settings_out["outboundProxyCustomUrl"]
            .as_str()
            .unwrap()
            .contains("[REDACTED]")
    );

    let archived_out: Value =
        serde_json::from_str(entries["logs/pamu_2025-11-27.jsonl"].trim()).unwrap();
    let archived_summary = archived_out["summary"].as_str().unwrap();
    assert!(archived_summary.contains(r"<workspace-2>\src\main.rs"));
    assert!(archived_summary.contains("~/appdata/pamu"));
    assert_eq!(archived_out["max_tokens"], 4096);
    assert_eq!(archived_out["budget_tokens"], 2048);
    assert_eq!(archived_out["cache_read_input_tokens"], 128);
    assert_eq!(archived_out["access_tokens"], "[REDACTED]");
    assert_eq!(archived_out["refresh_tokens"], "[REDACTED]");
    assert_eq!(archived_out["session_tokens"], "[REDACTED]");
    assert_eq!(archived_out["cookie"], "[REDACTED]");
    assert_eq!(archived_out["dsn"], "[REDACTED]");

    let active_out: Value = serde_json::from_str(entries["logs/pamu.jsonl"].trim()).unwrap();
    assert!(
        active_out["summary"]
            .as_str()
            .unwrap()
            .contains(r"<workspace-1>\README.md")
    );
    let crash_out: Value = serde_json::from_str(entries["logs/crash.jsonl"].trim()).unwrap();
    assert!(
        crash_out["summary"]
            .as_str()
            .unwrap()
            .contains(r"D:\Temp\~\crash.tmp")
    );

    assert!(entries["settings.redacted.json"].contains(r"~\\bin\\pwsh.exe"));
    assert!(entries["providers.redacted.json"].contains(r"<workspace-1>\\bin\\opencode.exe"));
    assert!(entries["providers.redacted.json"].contains(r"<workspace-2>"));

    let manifest: DiagnosticBundleManifest =
        serde_json::from_str(&entries["manifest.json"]).unwrap();
    assert!(!manifest.truncated);
    assert_eq!(manifest.included_events, 3);
    assert_eq!(manifest.omitted_events, 0);
    assert!(manifest.excluded_stores.iter().any(|s| s == "secrets.enc"));
    assert!(
        manifest
            .excluded_stores
            .iter()
            .any(|s| s == "agent.sqlite3*")
    );
    assert!(manifest.redaction_summary.secret_replacements > 0);
    assert!(manifest.redaction_summary.home_path_replacements > 0);
    assert!(manifest.redaction_summary.workspace_path_replacements > 0);
    assert!(manifest.redaction_summary.sensitive_field_replacements > 0);
}

/// Verifies chronological trimming across multiple rotated files: newest files survive and older files drop when over budget.
#[test]
fn drops_older_rotated_log_files_first_when_over_budget() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    let now = SystemTime::now();
    let old_path = log_dir.join("pamu_2025-11-26.log");
    let mid_path = log_dir.join("pamu_2025-11-27.log");
    let active_path = log_dir.join("pamu.log");

    let make_chunk = |tag: &str, seed_base: u64, count: u64| -> String {
        (0..count)
            .map(|idx| {
                format!(
                    "{}\n",
                    serde_json::json!({
                        "timestamp_ms": seed_base * 1000 + idx,
                        "level": "INFO",
                        "summary": format!("{tag}-{idx:02} {}", incompressible_ascii(seed_base * 100 + idx, 900))
                    })
                )
            })
            .collect()
    };

    fs::write(&old_path, make_chunk("oldest", 1, 5)).unwrap();
    fs::write(&mid_path, make_chunk("middle", 2, 5)).unwrap();
    fs::write(&active_path, make_chunk("newest", 3, 5)).unwrap();
    fs::File::options()
        .write(true)
        .open(&old_path)
        .unwrap()
        .set_modified(now - Duration::from_secs(7200))
        .unwrap();
    fs::File::options()
        .write(true)
        .open(&mid_path)
        .unwrap()
        .set_modified(now - Duration::from_secs(3600))
        .unwrap();

    let mut input = sample_input(log_dir);
    input.max_bytes = 9_000;
    let (summary, zip_bytes) = build_to_vec(input).expect("over-budget build succeeds");
    assert!(zip_bytes.len() as u64 <= 9_000);
    assert!(summary.truncated);
    assert_eq!(summary.included_events + summary.omitted_events, 15);
    assert!(summary.omitted_events >= 5);

    let unzipped = unzip_all_text(&zip_bytes);
    assert!(unzipped["logs/pamu.jsonl"].contains("newest-04"));
    assert!(!unzipped.contains_key("logs/pamu_2025-11-26.jsonl"));
    let manifest: DiagnosticBundleManifest =
        serde_json::from_str(&unzipped["manifest.json"]).unwrap();
    assert!(manifest.truncated);
    assert_eq!(manifest.included_events, summary.included_events);
    assert_eq!(manifest.omitted_events, summary.omitted_events);
}

/// Verifies the real 10 MiB (`DIAGNOSTIC_BUNDLE_MAX_BYTES`) upper bound:
/// under-limit logs stay untruncated; over-10-MiB logs trim oldest lines chronologically and stay `<= 10 MiB`.
#[test]
fn enforces_real_ten_mib_upper_bound_with_chronological_trimming() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    let total_count: u64 = 150;
    let all_lines: Vec<String> = (0..total_count)
        .map(|idx| {
            format!(
                "{}\n",
                serde_json::json!({
                    "timestamp_ms": 20_000 + idx * 100,
                    "level": "INFO",
                    "stage": "runtime",
                    "summary": format!("log-bulk-{idx:03} {}", incompressible_ascii(idx + 1000, 82_000))
                })
            )
        })
        .collect();

    // Under 10 MiB (~8 MiB): must remain completely untruncated.
    fs::write(log_dir.join("pamu.log"), all_lines[..100].concat()).unwrap();
    let (under, under_bytes) = build_to_vec(sample_input(log_dir.clone())).unwrap();
    assert!(!under.truncated);
    assert!(under_bytes.len() as u64 <= DIAGNOSTIC_BUNDLE_MAX_BYTES);
    assert_eq!(under.included_events, 100);
    assert_eq!(under.omitted_events, 0);

    // Over 10 MiB (~12.3 MiB): must drop oldest lines and retain newest lines within 10 MiB.
    fs::write(log_dir.join("pamu.log"), all_lines.concat()).unwrap();
    let (trimmed, trimmed_bytes) = build_to_vec(sample_input(log_dir)).unwrap();
    assert!(
        trimmed_bytes.len() as u64 <= DIAGNOSTIC_BUNDLE_MAX_BYTES,
        "zip exceeded 10 MiB: {}",
        trimmed_bytes.len()
    );
    assert!(trimmed.truncated);
    assert!(trimmed.omitted_events > 0);
    assert_eq!(
        trimmed.included_events + trimmed.omitted_events,
        total_count
    );

    let unzipped = unzip_all_text(&trimmed_bytes);
    let manifest: DiagnosticBundleManifest =
        serde_json::from_str(&unzipped["manifest.json"]).unwrap();
    assert!(manifest.truncated);
    assert_eq!(manifest.max_bytes, DIAGNOSTIC_BUNDLE_MAX_BYTES);
    assert_eq!(manifest.included_events, trimmed.included_events);
    assert_eq!(manifest.omitted_events, trimmed.omitted_events);

    let log_text = &unzipped["logs/pamu.jsonl"];
    assert_eq!(log_text.lines().count() as u64, manifest.included_events);
    assert!(!log_text.contains("log-bulk-000"));
    assert!(log_text.contains("log-bulk-149"));

    let range = manifest.included_time_range.expect("time range present");
    assert!(range.start_ms > 20_000);
    assert_eq!(range.end_ms, 20_000 + (total_count - 1) * 100);
}

/// Verifies `write_to_file` streams atomically to disk, replaces existing archives cleanly, and removes `.tmp` on failure.
#[test]
fn write_to_file_replaces_atomically_and_cleans_temp_on_failure() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();
    fs::write(
        log_dir.join("pamu.log"),
        "{\"timestamp_ms\":1000,\"level\":\"INFO\",\"summary\":\"ok\"}\n",
    )
    .unwrap();

    let target = temp.path().join("bundle.zip");
    let first =
        DiagnosticBundleBuilder::write_to_file(sample_input(log_dir.clone()), &target).unwrap();
    assert_eq!(fs::metadata(&target).unwrap().len(), first.bytes_written);
    assert!(!first.truncated);

    // Overwrite existing file cleanly.
    let second =
        DiagnosticBundleBuilder::write_to_file(sample_input(log_dir.clone()), &target).unwrap();
    assert_eq!(fs::metadata(&target).unwrap().len(), second.bytes_written);

    // Failed write (directory collision or tiny budget) must leave zero `.tmp` files behind.
    let blocking_dir = temp.path().join("cannot-overwrite-dir");
    fs::create_dir_all(&blocking_dir).unwrap();
    assert!(
        DiagnosticBundleBuilder::write_to_file(sample_input(log_dir.clone()), &blocking_dir)
            .is_err()
    );

    let mut tiny = sample_input(log_dir);
    tiny.max_bytes = 64;
    let err = DiagnosticBundleBuilder::write_to_file(tiny, &temp.path().join("tiny.zip"))
        .expect_err("tiny budget should fail");
    assert!(matches!(err, DiagnosticBundleError::BudgetTooSmall));
    assert!(!temp.path().join("tiny.zip").exists());

    let leftovers: Vec<_> = fs::read_dir(temp.path())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
}

/// Verifies that an impossible budget smaller than static metadata returns `BudgetTooSmall`.
#[test]
fn rejects_budget_smaller_than_base_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = sample_input(temp.path().to_path_buf());
    input.max_bytes = 64;
    let err = build_to_vec(input).expect_err("tiny budget should fail");
    assert!(matches!(err, DiagnosticBundleError::BudgetTooSmall));
}

/// Verifies `fold_home_dir_paths` handles Windows mixed-case home paths and respects segment boundaries.
#[test]
fn fold_home_dir_paths_respects_boundaries_and_windows_case() {
    use std::path::Path;
    let win_home = Path::new(r"C:\Users\Alice");
    assert_eq!(
        super::fold_home_dir_paths(r"open c:\users\alice\repo\file.rs", win_home),
        r"open ~\repo\file.rs"
    );
    assert_eq!(
        super::fold_home_dir_paths("open C:/users/alice/repo/file.rs", win_home),
        "open ~/repo/file.rs"
    );
    assert_eq!(
        super::fold_home_dir_paths(r#"{"p":"c:\\users\\alice\\repo"}"#, win_home),
        r#"{"p":"~\\repo"}"#
    );

    let unix_home = Path::new("/home/user");
    assert_eq!(
        super::fold_home_dir_paths("path=/home/username/repo home=/home/user/work", unix_home),
        "path=/home/username/repo home=~/work"
    );
}
