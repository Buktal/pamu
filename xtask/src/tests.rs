//! Unit tests for `xtask` cryptographic minisign verification and runtime-backed smoke fixtures.

#![allow(clippy::too_many_lines)]

use std::{fs, path::PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
#[cfg(feature = "seed-smoke-db")]
use pamu_agent_runtime::{
    AgentRuntime, CURRENT_SCHEMA_VERSION, RuntimeError, StorageError, StorageFailureKind,
};
#[cfg(feature = "seed-smoke-db")]
use rusqlite::Connection;
use tempfile::tempdir;

#[cfg(feature = "seed-smoke-db")]
use crate::seed_smoke_db::{CORRUPT_FIXTURE_BYTES, SmokeDbKind, seed_smoke_db};
use crate::{
    run_cli,
    verify_sig::{load_pubkey_from_tauri_config, parse_public_key, verify_artifact_signature},
};

/// Official minisign prehashed Ed25519 test vector (matches `minisign-verify` test suite).
const TEST_PUBKEY_RAW: &str = "RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
const TEST_PUBKEY_BOX: &str = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n";
const TEST_PREHASHED_SIG_BOX: &str = "untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1556193335\tfile:test\ny/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==\n";
const TEST_LEGACY_SIG_BOX: &str = "untrusted comment: signature from minisign secret key\nRWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=\ntrusted comment: timestamp:1555779966\tfile:test\nQtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==\n";
const TEST_PAYLOAD: &[u8] = b"test";

/// Encodes UTF-8 text as Tauri-style single-line base64.
fn to_tauri_base64(text: &str) -> String {
    BASE64_STANDARD.encode(text.as_bytes())
}

#[test]
fn verify_sig_accepts_valid_prehashed_and_legacy_signatures() {
    let dir = tempdir().unwrap();
    let artifact_path = dir.path().join("artifact.bin");
    let prehashed_sig_path = dir.path().join("artifact.bin.sig");
    let legacy_sig_path = dir.path().join("artifact-legacy.bin.sig");
    fs::write(&artifact_path, TEST_PAYLOAD).unwrap();
    fs::write(&prehashed_sig_path, to_tauri_base64(TEST_PREHASHED_SIG_BOX)).unwrap();
    fs::write(&legacy_sig_path, to_tauri_base64(TEST_LEGACY_SIG_BOX)).unwrap();

    let pubkey_wrapped = parse_public_key(&to_tauri_base64(TEST_PUBKEY_BOX)).unwrap();
    let pubkey_raw = parse_public_key(TEST_PUBKEY_RAW).unwrap();

    verify_artifact_signature(&pubkey_wrapped, &artifact_path, &prehashed_sig_path).unwrap();
    verify_artifact_signature(&pubkey_raw, &artifact_path, &legacy_sig_path).unwrap();

    // Verify CLI path with --tauri-config reading plugins.updater.pubkey.
    let tauri_conf = dir.path().join("tauri.conf.json");
    fs::write(
        &tauri_conf,
        serde_json::json!({
            "plugins": {
                "updater": {
                    "pubkey": to_tauri_base64(TEST_PUBKEY_BOX)
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let cli_args = vec![
        "verify-sig".to_string(),
        "--tauri-config".to_string(),
        tauri_conf.to_string_lossy().into_owned(),
        "--artifact".to_string(),
        artifact_path.to_string_lossy().into_owned(),
        "--sig".to_string(),
        prehashed_sig_path.to_string_lossy().into_owned(),
    ];
    run_cli(&cli_args).unwrap();
}

#[test]
fn verify_sig_rejects_one_byte_artifact_tampering() {
    let dir = tempdir().unwrap();
    let artifact_path = dir.path().join("artifact.bin");
    let sig_path = dir.path().join("artifact.bin.sig");
    fs::write(&artifact_path, b"Test").unwrap();
    fs::write(&sig_path, to_tauri_base64(TEST_PREHASHED_SIG_BOX)).unwrap();

    let pubkey = parse_public_key(&to_tauri_base64(TEST_PUBKEY_BOX)).unwrap();
    let error = verify_artifact_signature(&pubkey, &artifact_path, &sig_path).unwrap_err();
    assert!(
        error.contains("Cryptographic signature verification failed"),
        "unexpected error: {error}"
    );
}

#[test]
fn verify_sig_rejects_wrong_public_key_including_repo_tauri_pubkey() {
    let dir = tempdir().unwrap();
    let artifact_path = dir.path().join("artifact.bin");
    let sig_path = dir.path().join("artifact.bin.sig");
    fs::write(&artifact_path, TEST_PAYLOAD).unwrap();
    fs::write(&sig_path, to_tauri_base64(TEST_PREHASHED_SIG_BOX)).unwrap();

    let repo_tauri_conf = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("apps")
        .join("desktop")
        .join("src-tauri")
        .join("tauri.conf.json");
    let repo_pubkey = load_pubkey_from_tauri_config(&repo_tauri_conf).unwrap();
    let error = verify_artifact_signature(&repo_pubkey, &artifact_path, &sig_path).unwrap_err();
    assert!(
        error.contains("different key") || error.contains("verification failed"),
        "unexpected error: {error}"
    );
}

#[test]
fn verify_sig_rejects_malformed_signature_files() {
    let dir = tempdir().unwrap();
    let artifact_path = dir.path().join("artifact.bin");
    fs::write(&artifact_path, TEST_PAYLOAD).unwrap();
    let pubkey = parse_public_key(TEST_PUBKEY_RAW).unwrap();

    for (name, content) in [
        ("empty.sig", "   \n"),
        ("bad-base64.sig", "%%%not-base64%%%"),
        (
            "truncated-box.sig",
            &to_tauri_base64("untrusted comment: x\n"),
        ),
        (
            "fake-74-byte-header.sig",
            &to_tauri_base64(&format!(
                "untrusted comment: fake\n{}\ntrusted comment: fake\n{}\n",
                BASE64_STANDARD.encode({
                    let mut bytes = [0xABu8; 74];
                    bytes[0] = 0x45;
                    bytes[1] = 0x44;
                    bytes
                }),
                BASE64_STANDARD.encode([0xCDu8; 64]),
            )),
        ),
    ] {
        let sig_path = dir.path().join(name);
        fs::write(&sig_path, content).unwrap();
        assert!(
            verify_artifact_signature(&pubkey, &artifact_path, &sig_path).is_err(),
            "expected malformed signature {name} to fail closed"
        );
    }
}

#[cfg(feature = "seed-smoke-db")]
#[test]
fn seed_smoke_db_current_opens_cleanly_in_real_agent_runtime() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    seed_smoke_db(&db_path, SmokeDbKind::Current).unwrap();

    // Verify independent SQLite schema and seeded rows before runtime open.
    let conn = Connection::open(&db_path).unwrap();
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    let integrity: String = conn
        .pragma_query_value(None, "integrity_check", |row| row.get(0))
        .unwrap();
    let thread_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM threads", [], |row| row.get(0))
        .unwrap();
    let turn_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM turns", [], |row| row.get(0))
        .unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_schema
             WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB 'thread_search_fts_*'
             ORDER BY name",
        )
        .unwrap();
    let tables: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    drop(stmt);
    conn.close().unwrap();

    assert_eq!(version, CURRENT_SCHEMA_VERSION);
    assert_eq!(integrity, "ok");
    assert_eq!(thread_count, 1);
    assert_eq!(turn_count, 1);
    assert_eq!(
        tables,
        vec![
            "composer_drafts",
            "thread_context_handoffs",
            "thread_plans",
            "thread_pull_requests",
            "thread_search_docs",
            "thread_search_fts",
            "threads",
            "turn_checkpoints",
            "turn_items",
            "turns",
            "usage_daily_rollups",
            "usage_records",
            "workspace_extension_overrides",
            "workspace_extension_trust",
            "workspaces",
        ]
    );

    // Real pamu-agent-runtime must open the seeded fixture cleanly.
    let runtime = AgentRuntime::open(&db_path, []).unwrap();
    drop(runtime);
}

#[cfg(feature = "seed-smoke-db")]
#[test]
fn seed_smoke_db_higher_version_and_corrupt_are_rejected_without_mutation() {
    let dir = tempdir().unwrap();

    let higher_path = dir.path().join("higher.sqlite3");
    seed_smoke_db(&higher_path, SmokeDbKind::HigherVersion).unwrap();
    let higher_bytes_before = fs::read(&higher_path).unwrap();
    assert!(!dir.path().join("higher.sqlite3-wal").exists());
    assert!(!dir.path().join("higher.sqlite3-shm").exists());

    let higher_err = AgentRuntime::open(&higher_path, []).err().unwrap();
    assert!(
        matches!(
            higher_err,
            RuntimeError::Storage(StorageError::OpenFailed(ref failure))
                if failure.kind == StorageFailureKind::HigherSchemaVersion
                    && failure.found_version == Some(CURRENT_SCHEMA_VERSION + 1)
        ),
        "unexpected higher-version error: {higher_err:?}"
    );
    assert_eq!(fs::read(&higher_path).unwrap(), higher_bytes_before);

    let corrupt_path = dir.path().join("corrupt.sqlite3");
    seed_smoke_db(&corrupt_path, SmokeDbKind::Corrupt).unwrap();
    assert_eq!(fs::read(&corrupt_path).unwrap(), CORRUPT_FIXTURE_BYTES);

    let corrupt_err = AgentRuntime::open(&corrupt_path, []).err().unwrap();
    assert!(
        matches!(
            corrupt_err,
            RuntimeError::Storage(StorageError::OpenFailed(ref failure))
                if failure.kind == StorageFailureKind::CorruptDatabase
        ),
        "unexpected corrupt error: {corrupt_err:?}"
    );
    assert_eq!(fs::read(&corrupt_path).unwrap(), CORRUPT_FIXTURE_BYTES);
}
