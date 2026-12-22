//! Unit tests for `xtask` cryptographic minisign verification, `clap` CLI validation,
//! and runtime-backed smoke fixtures.

#![allow(clippy::too_many_lines)]

use std::{fs, path::PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
#[cfg(feature = "seed-smoke-db")]
use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, RuntimeBuilder, RuntimeError, StorageError, StorageFailureKind,
    ThreadSearchMode, ThreadSearchQuery, model::TurnItem,
};
#[cfg(feature = "seed-smoke-db")]
use pamu_provider_api::TurnStatus;
use tempfile::tempdir;

#[cfg(feature = "seed-smoke-db")]
use crate::SmokeDbKind;
#[cfg(feature = "seed-smoke-db")]
use crate::seed_smoke_db::{
    CORRUPT_FIXTURE_BYTES, SMOKE_ASSISTANT_REPLY, SMOKE_COMPOSER_DRAFT, SMOKE_TURN_PROMPT,
    seed_smoke_db,
};
use crate::{
    run_cli,
    verify_sig::{load_pubkey_from_tauri_config, parse_public_key, verify_artifact_signature},
};

/// Official minisign Ed25519 test vectors (prehashed and legacy).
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
fn verify_sig_accepts_prehashed_and_rejects_legacy_signatures() {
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

    // Legacy non-prehashed signatures must be rejected fail-closed without loading artifacts into memory.
    let legacy_err =
        verify_artifact_signature(&pubkey_raw, &artifact_path, &legacy_sig_path).unwrap_err();
    assert!(
        legacy_err.contains("legacy non-prehashed"),
        "expected fail-closed legacy rejection, got: {legacy_err}"
    );

    // Verify clap CLI path with --tauri-config reading plugins.updater.pubkey.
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
    run_cli([
        "xtask",
        "verify-sig",
        "--tauri-config",
        &tauri_conf.to_string_lossy(),
        "--artifact",
        &artifact_path.to_string_lossy(),
        "--sig",
        &prehashed_sig_path.to_string_lossy(),
    ])
    .unwrap();

    // Clap ArgGroup enforces mutual exclusion and requiredness between --pubkey and --tauri-config.
    assert!(
        run_cli([
            "xtask",
            "verify-sig",
            "--pubkey",
            TEST_PUBKEY_RAW,
            "--tauri-config",
            &tauri_conf.to_string_lossy(),
            "--artifact",
            &artifact_path.to_string_lossy(),
            "--sig",
            &prehashed_sig_path.to_string_lossy(),
        ])
        .is_err()
    );
    assert!(
        run_cli([
            "xtask",
            "verify-sig",
            "--artifact",
            &artifact_path.to_string_lossy(),
            "--sig",
            &prehashed_sig_path.to_string_lossy(),
        ])
        .is_err()
    );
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

    let repo_tauri_conf = PathBuf::from(env!("PAMU_WORKSPACE_ROOT"))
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

#[test]
fn cli_help_and_version_return_success() {
    run_cli(["xtask", "--help"]).expect("xtask --help should succeed");
    run_cli(["xtask", "--version"]).expect("xtask --version should succeed");
    run_cli(["xtask", "verify-sig", "--help"]).expect("xtask verify-sig --help should succeed");
}

#[cfg(feature = "seed-smoke-db")]
#[test]
fn seed_smoke_db_current_roundtrips_through_real_agent_runtime_public_apis() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    run_cli(["xtask", "seed-smoke-db", &db_path.to_string_lossy()]).unwrap();
    assert!(
        !dir.path().join("smoke-workspace").exists(),
        "seed-smoke-db must not leave smoke-workspace behind in the output parent directory"
    );

    let tokio_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    tokio_rt.block_on(async {
        let runtime = RuntimeBuilder::new(&db_path, []).build().unwrap();

        let workspaces = runtime.workspaces().await.unwrap();
        assert_eq!(workspaces.len(), 1);

        let threads = runtime.threads().await.unwrap();
        assert_eq!(threads.len(), 1);
        let thread = &threads[0];
        assert_eq!(thread.provider.provider, "claude");

        let snapshot = runtime.snapshot(thread.id).await.unwrap();
        assert_eq!(snapshot.turns.len(), 1);
        let turn = &snapshot.turns[0];
        assert_eq!(turn.prompt, SMOKE_TURN_PROMPT);
        assert_eq!(turn.status, TurnStatus::Completed);
        assert!(
            turn.items.iter().any(|item| matches!(
                item,
                TurnItem::AssistantText { text, .. } if text == SMOKE_ASSISTANT_REPLY
            )),
            "expected seeded assistant turn_items, got: {:?}",
            turn.items
        );

        let draft = runtime
            .get_composer_draft(thread.id)
            .await
            .unwrap()
            .expect("expected persisted smoke composer draft");
        assert_eq!(draft.text, SMOKE_COMPOSER_DRAFT);

        let search = runtime
            .search_threads(ThreadSearchQuery {
                query: "baseline".to_string(),
                workspace_id: None,
                include_archived: false,
                limit: Some(10),
            })
            .await
            .unwrap();
        assert_eq!(search.mode, ThreadSearchMode::FtsTrigram);
        assert!(
            search.hits.iter().any(|hit| hit.thread_id == thread.id),
            "expected FTS5 search hit for seeded turn, got: {:?}",
            search.hits
        );

        let _ = runtime.shutdown().await;
    });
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

    let higher_err = RuntimeBuilder::new(&higher_path, []).build().err().unwrap();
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

    let corrupt_err = RuntimeBuilder::new(&corrupt_path, [])
        .build()
        .err()
        .unwrap();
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
