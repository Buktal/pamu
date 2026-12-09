//! Integration and boundary tests for `DiagnosticBundleBuilder` verifying real `.zip` extraction,
//! strict whitelist enforcement, three-layer redaction, explicit LLM token-count allowlist,
//! exact 10 MiB limit retention, and over-10-MiB `ERROR`/`WARN`-first trimming.

use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read},
    path::PathBuf,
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
            version: 4,
            theme: "dark".to_string(),
            language: "zh-cn".to_string(),
            window_maximized: Some(false),
            default_provider_instance_id: Some("claude".to_string()),
            onboarding_dismissed: true,
            terminal_shell: Some(r"C:\Users\Alice\bin\pwsh.exe".to_string()),
            auto_check_updates: true,
            provider_instance_count: 5,
        },
        providers: vec![DiagnosticProviderSnapshot {
            id: "opencode-remote".to_string(),
            driver: "opencode".to_string(),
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
            probe_summary: DiagnosticProviderProbeSummary {
                status: "available".to_string(),
                version: Some("1.4.2".to_string()),
                auth_state: Some("authenticated".to_string()),
                reason: Some(r"probed temp cache at D:\Temp\Alice\opencode.log".to_string()),
                diagnostic_codes: vec!["opencode_ready".to_string()],
            },
        }],
        external_mcp_servers: Vec::new(),
        max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    }
}

/// Verifies strict file whitelist, excluded sensitive stores, three-layer redaction, and allowlisted token counts.
#[test]
fn builds_whitelisted_redacted_zip_and_excludes_sensitive_stores() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(log_dir.join("secrets")).unwrap();

    // Non-whitelisted files that must NEVER appear inside the archive.
    fs::write(log_dir.join("pamu-log.lock"), "lock").unwrap();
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
        log_dir.join("secrets").join("sec_1234567890abcdef.secret"),
        r#"{"v":1,"value":"super-store-secret-value-9988"}"#,
    )
    .unwrap();
    fs::write(
        log_dir.join("workspace-source.rs"),
        "fn secret_business_logic() {}",
    )
    .unwrap();
    fs::write(log_dir.join("unrelated.log"), "do not include").unwrap();

    // Whitelisted rotated log + active log containing secrets, paths, and allowlisted token counts.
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

    let built = DiagnosticBundleBuilder::build(sample_input(log_dir)).expect("build succeeds");
    assert!(!built.preview.truncated);
    assert_eq!(built.preview.included_events, 2);
    assert_eq!(built.preview.omitted_events, 0);
    assert_eq!(built.preview.included_error_warn_events, 2);
    assert_eq!(
        built.preview.suggested_file_name,
        "pamu-diagnostics-v0.1.0-20251128-074500Z.zip"
    );

    let entries = unzip_all_text(&built.zip_bytes);
    let keys: Vec<&str> = entries.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        vec![
            "environment.json",
            "external_mcp.redacted.json",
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
        "qtok_999",
        "C:\\Users\\Alice",
        "c:/users/alice",
        "D:\\Temp\\Alice",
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

    // Verify path normalization precedence (nested workspace -> <workspace-2>, parent -> <workspace-1>, home -> ~).
    let settings_out: Value = serde_json::from_str(&entries["settings.redacted.json"]).unwrap();
    assert_eq!(settings_out["autoCheckUpdates"], true);

    let providers_out: Value = serde_json::from_str(&entries["providers.redacted.json"]).unwrap();
    assert_eq!(providers_out[0]["probeSummary"]["status"], "available");
    assert_eq!(providers_out[0]["probeSummary"]["version"], "1.4.2");
    assert_eq!(
        providers_out[0]["probeSummary"]["authState"],
        "authenticated"
    );
    assert_eq!(
        providers_out[0]["probeSummary"]["reason"],
        r"probed temp cache at D:\Temp\~\opencode.log"
    );

    let archived_out: Value =
        serde_json::from_str(entries["logs/pamu_2025-11-27.jsonl"].trim()).unwrap();
    let archived_summary = archived_out["summary"].as_str().unwrap();
    assert!(
        archived_summary.contains(r"<workspace-2>\src\main.rs"),
        "expected nested workspace placeholder, got: {archived_summary}"
    );
    assert!(
        archived_summary.contains("~/appdata/pamu"),
        "expected home tilde placeholder, got: {archived_summary}"
    );
    // Allowlisted LLM token-count/budget fields stay numeric and intact.
    assert_eq!(archived_out["max_tokens"], 4096);
    assert_eq!(archived_out["budget_tokens"], 2048);
    assert_eq!(archived_out["cache_read_input_tokens"], 128);
    // Plural credential keys are redacted.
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

    // Verify settings and providers redaction.
    assert!(entries["settings.redacted.json"].contains(r"~\\bin\\pwsh.exe"));
    assert!(entries["providers.redacted.json"].contains(r"<workspace-1>\\bin\\opencode.exe"));
    assert!(entries["providers.redacted.json"].contains(r"<workspace-2>"));

    // Verify manifest explicitly records excluded stores and redaction counters.
    let manifest: DiagnosticBundleManifest =
        serde_json::from_str(&entries["manifest.json"]).unwrap();
    assert!(!manifest.truncated);
    assert_eq!(manifest.included_events, 2);
    assert_eq!(manifest.omitted_events, 0);
    assert!(manifest.excluded_stores.iter().any(|s| s == "secrets/"));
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

/// Verifies exact-limit retention (`zip_len == max_bytes`, `truncated = false`) vs 1-byte-over trimming (`truncated = true`).
#[test]
fn enforces_exact_limit_retention_and_one_byte_over_truncation() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    let mut lines = String::new();
    // Place an old ERROR record before 20 INFO records to verify ERROR survives truncation.
    lines.push_str(&format!(
        "{}\n",
        serde_json::json!({
            "timestamp_ms": 1_000_u64,
            "level": "ERROR",
            "stage": "runtime",
            "summary": format!("critical-error-marker {}", incompressible_ascii(1, 512))
        })
    ));
    for idx in 1..=20_u64 {
        lines.push_str(&format!(
            "{}\n",
            serde_json::json!({
                "timestamp_ms": 1_000 + idx * 100,
                "level": "INFO",
                "stage": "runtime",
                "summary": format!("info-record-{idx:02} {}", incompressible_ascii(idx + 10, 512))
            })
        ));
    }
    fs::write(log_dir.join("pamu.log"), lines).unwrap();

    // Converge to the exact compressed size fixed point where `zip_bytes.len() <= exact_bytes`
    // stays untruncated and `exact_bytes - 1` forces truncation.
    let initial = DiagnosticBundleBuilder::build(sample_input(log_dir.clone())).unwrap();
    assert!(!initial.preview.truncated);
    let mut exact_bytes = initial.zip_bytes.len() as u64;
    for _ in 0..32 {
        let mut probe_input = sample_input(log_dir.clone());
        probe_input.max_bytes = exact_bytes;
        let probe = DiagnosticBundleBuilder::build(probe_input).unwrap();
        if probe.preview.truncated {
            exact_bytes += 1;
            continue;
        }
        // Check if shrinking by 1 byte triggers truncation, accounting for deflate
        // Huffman steps when `manifest.json` encodes `max_bytes`.
        let mut lower_input = sample_input(log_dir.clone());
        lower_input.max_bytes = exact_bytes - 1;
        let lower = DiagnosticBundleBuilder::build(lower_input).unwrap();
        if lower.preview.truncated {
            break;
        }
        exact_bytes = (lower.zip_bytes.len() as u64).min(exact_bytes - 1);
    }

    // Exact limit: must remain completely untruncated with zip size <= exact_bytes.
    let mut exact_input = sample_input(log_dir.clone());
    exact_input.max_bytes = exact_bytes;
    let at_exact = DiagnosticBundleBuilder::build(exact_input).unwrap();
    assert!(!at_exact.preview.truncated);
    assert_eq!(at_exact.preview.included_events, 21);
    assert_eq!(at_exact.preview.omitted_events, 0);
    assert!(at_exact.zip_bytes.len() as u64 <= exact_bytes);

    // 1 byte below exact size: must truncate oldest INFO while preserving the old ERROR and newest INFO.
    let mut over_input = sample_input(log_dir);
    over_input.max_bytes = exact_bytes - 1;
    let over = DiagnosticBundleBuilder::build(over_input).unwrap();
    assert!(over.preview.truncated);
    assert!((over.zip_bytes.len() as u64) < exact_bytes);
    assert_eq!(over.preview.included_error_warn_events, 1);
    assert_eq!(over.preview.omitted_error_warn_events, 0);
    assert!(over.preview.omitted_events >= 1);
    assert_eq!(
        over.preview.included_events + over.preview.omitted_events,
        21
    );

    let unzipped = unzip_all_text(&over.zip_bytes);
    let log_text = &unzipped["logs/pamu.jsonl"];
    assert!(log_text.contains("critical-error-marker"));
    assert!(log_text.contains("info-record-20"));
    assert!(!log_text.contains("info-record-01"));
}

/// Verifies the real 10 MiB (`DIAGNOSTIC_BUNDLE_MAX_BYTES`) upper bound:
/// - Just under/at 10 MiB stays untruncated (`truncated = false`).
/// - Exceeding 10 MiB trims oldest `INFO` records, preserves ALL `ERROR`/`WARN` records, keeps `.zip <= 10 MiB`,
///   and records exact counts and included time range in `manifest.json`.
#[test]
fn enforces_real_ten_mib_upper_bound_with_error_warn_priority() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    // Generate ~11.5 MiB of incompressible log records (3 early ERROR/WARN + 145 INFO records of ~80 KiB each).
    let mut all_lines = Vec::new();
    for (idx, level) in [(0_u64, "ERROR"), (1_u64, "WARN"), (2_u64, "ERROR")] {
        all_lines.push(format!(
            "{}\n",
            serde_json::json!({
                "timestamp_ms": 10_000 + idx * 100,
                "level": level,
                "stage": "provider",
                "summary": format!("priority-{level}-{idx} {}", incompressible_ascii(idx + 1, 2048))
            })
        ));
    }

    let info_count: u64 = 145;
    for idx in 0..info_count {
        all_lines.push(format!(
            "{}\n",
            serde_json::json!({
                "timestamp_ms": 20_000 + idx * 100,
                "level": "INFO",
                "stage": "runtime",
                "summary": format!("info-bulk-{idx:03} {}", incompressible_ascii(idx + 1000, 82_000))
            })
        ));
    }

    // First verify an under-10-MiB subset (~8 MiB) stays untruncated.
    let under_limit_body: String = all_lines[..100].concat();
    fs::write(log_dir.join("pamu.log"), &under_limit_body).unwrap();
    let under = DiagnosticBundleBuilder::build(sample_input(log_dir.clone())).unwrap();
    assert!(!under.preview.truncated);
    assert!(under.zip_bytes.len() as u64 <= DIAGNOSTIC_BUNDLE_MAX_BYTES);
    assert_eq!(under.preview.included_events, 100);
    assert_eq!(under.preview.omitted_events, 0);

    // Now write all 148 records (> 10 MiB compressed) and verify strict 10 MiB trimming.
    let over_limit_body: String = all_lines.concat();
    fs::write(log_dir.join("pamu.log"), &over_limit_body).unwrap();
    let trimmed = DiagnosticBundleBuilder::build(sample_input(log_dir)).unwrap();
    assert!(
        trimmed.zip_bytes.len() as u64 <= DIAGNOSTIC_BUNDLE_MAX_BYTES,
        "zip exceeded 10 MiB: {}",
        trimmed.zip_bytes.len()
    );
    assert!(trimmed.preview.truncated);
    assert_eq!(trimmed.preview.max_bytes, DIAGNOSTIC_BUNDLE_MAX_BYTES);
    assert_eq!(trimmed.preview.included_error_warn_events, 3);
    assert_eq!(trimmed.preview.omitted_error_warn_events, 0);
    assert!(trimmed.preview.omitted_events > 0);
    assert_eq!(
        trimmed.preview.included_events + trimmed.preview.omitted_events,
        3 + info_count
    );

    let unzipped = unzip_all_text(&trimmed.zip_bytes);
    let manifest: DiagnosticBundleManifest =
        serde_json::from_str(&unzipped["manifest.json"]).unwrap();
    assert!(manifest.truncated);
    assert_eq!(manifest.included_events, trimmed.preview.included_events);
    assert_eq!(manifest.omitted_events, trimmed.preview.omitted_events);
    assert_eq!(manifest.included_error_warn_events, 3);
    assert_eq!(manifest.omitted_error_warn_events, 0);

    let log_lines: Vec<&str> = unzipped["logs/pamu.jsonl"].lines().collect();
    assert_eq!(log_lines.len() as u64, manifest.included_events);
    // All 3 early ERROR/WARN records survived even though oldest INFO records were dropped.
    assert!(unzipped["logs/pamu.jsonl"].contains("priority-ERROR-0"));
    assert!(unzipped["logs/pamu.jsonl"].contains("priority-WARN-1"));
    assert!(unzipped["logs/pamu.jsonl"].contains("priority-ERROR-2"));
    // Oldest INFO was dropped while newest INFO survived.
    assert!(!unzipped["logs/pamu.jsonl"].contains("info-bulk-000"));
    assert!(unzipped["logs/pamu.jsonl"].contains("info-bulk-144"));

    // Included time range starts at earliest preserved ERROR (10_000) and ends at newest INFO.
    let range = manifest.included_time_range.expect("time range present");
    assert_eq!(range.start_ms, 10_000);
    assert_eq!(range.end_ms, 20_000 + (info_count - 1) * 100);
}

/// Verifies that when even `ERROR`/`WARN` records alone exceed `max_bytes`, all `INFO` and oldest
/// priority records are dropped while keeping the newest `ERROR`/`WARN` records within `max_bytes`.
#[test]
fn trims_oldest_priority_records_when_error_warn_alone_exceeds_budget() {
    let temp = tempfile::tempdir().unwrap();
    let log_dir = temp.path().join("logs");
    fs::create_dir_all(&log_dir).unwrap();

    let mut lines = String::new();
    for idx in 0..8_u64 {
        lines.push_str(&format!(
            "{}\n",
            serde_json::json!({
                "timestamp_ms": 50_000 + idx * 100,
                "level": if idx % 2 == 0 { "ERROR" } else { "WARN" },
                "stage": "provider",
                "summary": format!("prio-overflow-{idx:02} {}", incompressible_ascii(idx + 50, 1200))
            })
        ));
    }
    lines.push_str(&format!(
        "{}\n",
        serde_json::json!({
            "timestamp_ms": 60_000_u64,
            "level": "INFO",
            "stage": "runtime",
            "summary": format!("info-must-drop {}", incompressible_ascii(999, 512))
        })
    ));
    fs::write(log_dir.join("pamu.log"), lines).unwrap();

    let mut input = sample_input(log_dir);
    input.max_bytes = 5_000;
    let built = DiagnosticBundleBuilder::build(input).expect("priority-overflow build succeeds");

    assert!(built.zip_bytes.len() as u64 <= 5_000);
    assert!(built.preview.truncated);
    assert!(built.preview.included_error_warn_events >= 1);
    assert!(built.preview.omitted_error_warn_events >= 1);
    assert_eq!(
        built.preview.included_events,
        built.preview.included_error_warn_events
    );
    assert_eq!(
        built.preview.included_events + built.preview.omitted_events,
        9
    );

    let unzipped = unzip_all_text(&built.zip_bytes);
    let log_text = &unzipped["logs/pamu.jsonl"];
    assert!(log_text.contains("prio-overflow-07"));
    assert!(!log_text.contains("prio-overflow-00"));
    assert!(!log_text.contains("info-must-drop"));
}

/// Verifies that an impossible budget smaller than static metadata returns `BudgetTooSmall`.
#[test]
fn rejects_budget_smaller_than_base_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let mut input = sample_input(temp.path().to_path_buf());
    input.max_bytes = 64;
    let err = DiagnosticBundleBuilder::build(input)
        .err()
        .expect("tiny budget should fail");
    assert!(matches!(err, DiagnosticBundleError::BudgetTooSmall));
}
