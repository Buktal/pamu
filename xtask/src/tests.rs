//! Unit tests for `xtask` cryptographic minisign verification, `clap` CLI validation,
//! release preflight/packaging/manifest/changelog helpers, and runtime-backed smoke fixtures.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{collections::HashMap, fs, path::PathBuf};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
#[cfg(feature = "seed-smoke-db")]
use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, RuntimeBuilder, RuntimeError, StorageError, StorageFailureKind,
    ThreadSearchMode, ThreadSearchQuery, model::TurnItem,
};
#[cfg(feature = "seed-smoke-db")]
use pamu_provider_api::TurnStatus;
use sha2::{Digest, Sha256};
use tempfile::tempdir;

#[cfg(feature = "seed-smoke-db")]
use crate::{
    SmokeDbKind,
    seed_smoke_db::{
        CORRUPT_FIXTURE_BYTES, SMOKE_ASSISTANT_REPLY, SMOKE_COMPOSER_DRAFT, SMOKE_TURN_PROMPT,
        seed_smoke_db,
    },
};
use crate::{
    cli::{PreflightReleaseCliArgs, ReleaseSigningMode},
    collect_package::{CollectPackageOptions, collect_desktop_package, parse_bundle_formats},
    release_notes::generate_release_notes,
    release_signing::{
        VersionAlignmentInput, is_valid_semver, parse_explicit_boolean_flag,
        resolve_and_validate_preflight, validate_release_signing,
        validate_release_version_alignment, validate_tauri_pubkey,
    },
    run_cli,
    tauri_config::TauriConfig,
    update_manifest::{
        BuildManifestOptions, REQUIRED_PLATFORMS, build_update_manifest, is_valid_iso8601_utc,
        validate_https_base_url, write_update_manifest,
    },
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
    run_cli(["xtask", "preflight-release", "--help"])
        .expect("xtask preflight-release --help should succeed");
    run_cli(["xtask", "prepare-release", "--help"])
        .expect("xtask prepare-release --help should succeed");
}

#[cfg(feature = "seed-smoke-db")]
#[test]
fn seed_smoke_db_current_roundtrips_through_real_agent_runtime_public_apis() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("agent.sqlite3");
    let sha_path = dir.path().join("agent.sqlite3.sha256");
    run_cli([
        "xtask",
        "seed-smoke-db",
        &db_path.to_string_lossy(),
        "--sha256-out",
        &sha_path.to_string_lossy(),
    ])
    .unwrap();
    let emitted_sha = fs::read_to_string(&sha_path).unwrap();
    assert_eq!(
        emitted_sha.trim(),
        crate::collect_package::compute_file_sha256(&db_path).unwrap()
    );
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

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn write_fixture(path: &std::path::Path, bytes: &[u8]) -> String {
    fs::write(path, bytes).unwrap();
    sha256_hex(bytes)
}

fn seed_four_platform_test_vectors(
    root: &std::path::Path,
    version: &str,
) -> HashMap<&'static str, (String, String)> {
    let wrapped_sig = to_tauri_base64(TEST_PREHASHED_SIG_BOX);
    let specs = [
        (
            "darwin-aarch64",
            format!("Pamu_{version}_aarch64.app.tar.gz"),
        ),
        ("darwin-x86_64", format!("Pamu_{version}_x64.app.tar.gz")),
        ("linux-x86_64", format!("Pamu_{version}_amd64.AppImage")),
        ("windows-x86_64", format!("Pamu_{version}_x64-setup.exe")),
    ];
    let mut map = HashMap::new();
    for (platform, filename) in specs {
        let dir = root.join(platform);
        fs::create_dir_all(&dir).unwrap();
        let digest = write_fixture(&dir.join(&filename), TEST_PAYLOAD);
        fs::write(
            dir.join(format!("{filename}.sig")),
            format!("{wrapped_sig}\n"),
        )
        .unwrap();
        fs::write(dir.join("SHA256SUMS"), format!("{digest}  {filename}\n")).unwrap();
        map.insert(platform, (filename, digest));
    }
    map
}

#[test]
fn collect_desktop_package_handles_multi_and_single_format_and_fails_closed() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let target = "x86_64-unknown-linux-gnu";
    let deb_dir = root.join("target").join(target).join("release/bundle/deb");
    let appimage_dir = root
        .join("target")
        .join(target)
        .join("release/bundle/appimage");
    fs::create_dir_all(&deb_dir).unwrap();
    fs::create_dir_all(&appimage_dir).unwrap();
    let conf = root.join("tauri.conf.json");
    fs::write(
        &conf,
        serde_json::json!({
            "productName": "Pamu",
            "identifier": "win.buktal.pamu",
            "version": "0.1.0"
        })
        .to_string(),
    )
    .unwrap();

    let deb_name = "Pamu_0.1.0_amd64.deb";
    let appimage_name = "Pamu_0.1.0_amd64.AppImage";
    let deb_hash = write_fixture(&deb_dir.join(deb_name), b"synthetic-deb-bytes");
    let appimage_bytes = b"\x7fELFappimage";
    let appimage_hash = write_fixture(&appimage_dir.join(appimage_name), appimage_bytes);
    fs::write(appimage_dir.join(format!("{appimage_name}.sig")), b"sig").unwrap();

    let dest = root.join("desktop-package");
    fs::create_dir_all(&dest).unwrap();
    fs::write(dest.join("stale-previous-version.deb"), b"stale").unwrap();
    let formats = parse_bundle_formats("deb,appimage").unwrap();
    let meta = collect_desktop_package(&CollectPackageOptions {
        target,
        formats: &formats,
        revision: "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
        cargo_target_dir: &root.join("target"),
        tauri_config_path: &conf,
        destination: &dest,
        release_stage: false,
    })
    .unwrap();
    assert!(!dest.join("stale-previous-version.deb").exists());
    assert_eq!(meta.artifact, deb_name);
    assert_eq!(meta.sha256, deb_hash);
    assert_eq!(meta.artifacts.len(), 2);
    assert_eq!(meta.artifacts[1].sha256, appimage_hash);
    assert_eq!(
        fs::read_to_string(dest.join("SHA256SUMS")).unwrap(),
        format!("{deb_hash}  {deb_name}\n{appimage_hash}  {appimage_name}\n")
    );
    let build_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dest.join("build.json")).unwrap()).unwrap();
    assert_eq!(build_json["artifacts"].as_array().unwrap().len(), 2);

    // Release staging copies appimage .sig and omits build.json.
    let stage_dest = root.join("release-stage");
    run_cli([
        "xtask",
        "collect-desktop-package",
        target,
        "deb,appimage",
        "--revision",
        "5340cb9d9c13999c75e96f9e4c5802c3d9ca868a",
        "--cargo-target-dir",
        &root.join("target").to_string_lossy(),
        "--tauri-config",
        &conf.to_string_lossy(),
        "--destination",
        &stage_dest.to_string_lossy(),
        "--release-stage",
    ])
    .unwrap();
    assert!(stage_dest.join(format!("{appimage_name}.sig")).is_file());
    assert!(!stage_dest.join("build.json").exists());

    fs::remove_file(appimage_dir.join(format!("{appimage_name}.sig"))).unwrap();
    let missing_sig_err = collect_desktop_package(&CollectPackageOptions {
        target,
        formats: &formats,
        revision: "rev",
        cargo_target_dir: &root.join("target"),
        tauri_config_path: &conf,
        destination: &root.join("out-missing-sig"),
        release_stage: true,
    })
    .unwrap_err();
    assert!(missing_sig_err.contains("Missing Ed25519 signature file"));

    fs::remove_file(appimage_dir.join(appimage_name)).unwrap();
    let missing_err = collect_desktop_package(&CollectPackageOptions {
        target,
        formats: &formats,
        revision: "rev",
        cargo_target_dir: &root.join("target"),
        tauri_config_path: &conf,
        destination: &root.join("out-missing"),
        release_stage: false,
    })
    .unwrap_err();
    assert!(missing_err.contains("Expected one .AppImage installer"));

    fs::write(appimage_dir.join("Pamu_0.1.0_amd64.AppImage"), b"a").unwrap();
    fs::write(appimage_dir.join("Pamu_0.2.0_amd64.AppImage"), b"b").unwrap();
    let dup_err = collect_desktop_package(&CollectPackageOptions {
        target,
        formats: &formats,
        revision: "rev",
        cargo_target_dir: &root.join("target"),
        tauri_config_path: &conf,
        destination: &root.join("out-dup"),
        release_stage: false,
    })
    .unwrap_err();
    assert!(dup_err.contains("found 2"));

    assert!(
        parse_bundle_formats("deb,unknown")
            .unwrap_err()
            .contains("Unsupported")
    );
    assert!(
        parse_bundle_formats("deb,deb")
            .unwrap_err()
            .contains("Duplicate")
    );
    assert!(
        parse_bundle_formats("")
            .unwrap_err()
            .contains("at least one")
    );
}

#[test]
fn check_release_signing_validates_pubkey_flags_profiles_and_versions() {
    let valid_pubkey = to_tauri_base64(TEST_PUBKEY_BOX);
    assert!(validate_tauri_pubkey(&valid_pubkey).is_ok());
    assert!(validate_tauri_pubkey("").is_err());
    assert!(validate_tauri_pubkey("not-base64!!!").is_err());
    assert!(validate_tauri_pubkey(TEST_PUBKEY_RAW).is_err());
    assert!(validate_tauri_pubkey(&to_tauri_base64("plain text without header")).is_err());

    let make_key = |len: usize| {
        let mut raw = vec![0x22u8; len];
        raw[0] = 0x45;
        raw[1] = 0x64;
        to_tauri_base64(&format!(
            "untrusted comment: minisign public key\n{}\n",
            BASE64_STANDARD.encode(raw)
        ))
    };
    assert!(validate_tauri_pubkey(&make_key(42)).is_ok());
    assert!(validate_tauri_pubkey(&make_key(41)).is_err());
    assert!(validate_tauri_pubkey(&make_key(43)).is_err());

    let config: TauriConfig = serde_json::from_value(
        serde_json::json!({ "plugins": { "updater": { "pubkey": valid_pubkey } } }),
    )
    .unwrap();
    let empty_env = HashMap::new();
    let (preview_errors, preview_summary) =
        validate_release_signing(ReleaseSigningMode::Preview, &empty_env, &config);
    assert!(preview_errors.is_empty());
    assert!(!preview_summary.updater.enabled);

    let mode_err = run_cli([
        "xtask",
        "check-release-signing",
        "--mode",
        "nightly",
        "--tauri-config",
        "apps/desktop/src-tauri/tauri.conf.json",
    ])
    .unwrap_err();
    assert!(mode_err.contains("invalid value 'nightly'"));

    let mut base_env = HashMap::new();
    base_env.insert("TAURI_SIGNING_PRIVATE_KEY".to_string(), "key".to_string());
    let (unsigned_errors, unsigned_summary) =
        validate_release_signing(ReleaseSigningMode::Release, &base_env, &config);
    assert!(unsigned_errors.is_empty());
    assert_eq!(unsigned_summary.windows.mode, "unsigned-preview");
    assert_eq!(unsigned_summary.macos.mode, "unsigned-preview");

    for bad in ["true", "false", "yes", "no", "2", "on"] {
        let mut env = base_env.clone();
        env.insert("PAMU_ENABLE_WINDOWS_SIGN".to_string(), bad.to_string());
        assert!(parse_explicit_boolean_flag(&env, "PAMU_ENABLE_WINDOWS_SIGN").is_err());
    }

    let mut pfx_env = base_env.clone();
    pfx_env.insert("PAMU_ENABLE_WINDOWS_SIGN".to_string(), "1".to_string());
    assert!(
        !validate_release_signing(ReleaseSigningMode::Release, &pfx_env, &config)
            .0
            .is_empty()
    );
    pfx_env.insert("WINDOWS_CERTIFICATE".to_string(), "pfx".to_string());
    pfx_env.insert("WINDOWS_CERTIFICATE_PASSWORD".to_string(), "pw".to_string());
    let (pfx_errors, pfx_summary) =
        validate_release_signing(ReleaseSigningMode::Release, &pfx_env, &config);
    assert!(pfx_errors.is_empty());
    assert_eq!(pfx_summary.windows.provider, Some("pfx"));

    let mut mac_env = base_env;
    mac_env.insert("PAMU_ENABLE_MAC_SIGN".to_string(), "1".to_string());
    mac_env.insert("APPLE_CERTIFICATE".to_string(), "p12".to_string());
    mac_env.insert("APPLE_CERTIFICATE_PASSWORD".to_string(), "pw".to_string());
    mac_env.insert(
        "APPLE_SIGNING_IDENTITY".to_string(),
        "Developer ID".to_string(),
    );
    assert!(
        validate_release_signing(ReleaseSigningMode::Release, &mac_env, &config)
            .0
            .iter()
            .any(|e| e.contains("notarization"))
    );
    mac_env.insert("APPLE_API_KEY".to_string(), "pem".to_string());
    mac_env.insert("APPLE_API_KEY_ID".to_string(), "kid".to_string());
    mac_env.insert("APPLE_API_ISSUER".to_string(), "iss".to_string());
    let (mac_errors, mac_summary) =
        validate_release_signing(ReleaseSigningMode::Release, &mac_env, &config);
    assert!(mac_errors.is_empty());
    assert_eq!(
        mac_summary.macos.notarization_provider,
        Some("app-store-connect-api")
    );

    let fake_repo = tempdir().unwrap();
    let tauri_dir = fake_repo.path().join("apps/desktop/src-tauri");
    fs::create_dir_all(&tauri_dir).unwrap();
    fs::write(
        fake_repo.path().join("package.json"),
        r#"{"version":"0.9.0"}"#,
    )
    .unwrap();
    fs::write(
        fake_repo.path().join("apps/desktop/package.json"),
        r#"{"version":"0.9.0"}"#,
    )
    .unwrap();
    fs::write(
        tauri_dir.join("Cargo.toml"),
        "[package]\nname = \"pamu\"\nversion = \"0.9.0\"\n",
    )
    .unwrap();
    let tauri_conf_path = tauri_dir.join("tauri.conf.json");
    fs::write(
        &tauri_conf_path,
        serde_json::json!({
            "version": "0.9.0",
            "plugins": { "updater": { "pubkey": valid_pubkey } }
        })
        .to_string(),
    )
    .unwrap();
    run_cli([
        "xtask".to_string(),
        "check-release-signing".to_string(),
        "--mode".to_string(),
        "preview".to_string(),
        "--tauri-config".to_string(),
        tauri_conf_path.display().to_string(),
        "--expected-version".to_string(),
        "0.9.0".to_string(),
    ])
    .unwrap();

    assert!(is_valid_semver("0.1.0"));
    assert!(is_valid_semver("0.2.0-preview.1"));
    assert!(is_valid_semver("1.0.0+build.42"));
    for invalid in ["v0.1.0", "=0.1.0", " 0.1.0 ", "01.0.0", "0.1"] {
        assert!(!is_valid_semver(invalid));
    }
    let aligned = validate_release_version_alignment(&VersionAlignmentInput {
        expected_version: "0.2.0",
        root_package_version: Some("0.2.0"),
        desktop_package_version: Some("0.2.0"),
        tauri_config_version: Some("0.2.0"),
        cargo_toml_text: "[workspace.package]\nversion = \"9.9.9\"\n\n[package]\nname = \"pamu\"\nversion = \"0.2.0\"\n",
    });
    assert!(aligned.is_empty());
    let mismatched = validate_release_version_alignment(&VersionAlignmentInput {
        expected_version: "0.2.0",
        root_package_version: Some("0.1.0"),
        desktop_package_version: Some("0.2.0"),
        tauri_config_version: Some("0.2.0"),
        cargo_toml_text: "[package]\nname = \"pamu\"\nversion = \"0.1.0\"\n",
    });
    assert_eq!(mismatched.len(), 2);
}

#[test]
fn build_update_manifest_verifies_in_process_and_fails_closed() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let seeded = seed_four_platform_test_vectors(root, "0.2.0");
    let pubkey = parse_public_key(&to_tauri_base64(TEST_PUBKEY_BOX)).unwrap();
    let base_url = "https://github.com/Buktal/pamu/releases/download/v0.2.0";
    let pub_date = "2026-11-28T00:00:00Z";

    assert!(is_valid_iso8601_utc(pub_date));
    assert!(is_valid_iso8601_utc("2026-11-28T00:00:00.000Z"));
    assert!(is_valid_iso8601_utc("2026-11-28T00:00:00.5Z"));
    assert!(!is_valid_iso8601_utc("2026-11-28"));
    assert!(!is_valid_iso8601_utc("2026-13-01T00:00:00Z"));
    assert!(!is_valid_iso8601_utc("2026-11-28T00:00:00.1234Z"));
    assert!(!is_valid_iso8601_utc("2026-11-28T00:00:00+00:00"));
    assert!(!is_valid_iso8601_utc("2026-11-28 00:00:00Z"));
    assert!(validate_https_base_url("http://example.com").is_err());
    assert!(validate_https_base_url("https://user:pass@example.com").is_err());
    assert!(validate_https_base_url("https://example.com/dl?a=1").is_err());

    let out_json = root.join("out/latest.json");
    let first = write_update_manifest(
        &BuildManifestOptions {
            version: "0.2.0",
            notes: "Release 0.2.0",
            pub_date,
            base_url: "https://github.com/Buktal/pamu/releases/download/v0.2.0/",
            artifacts_dir: root,
            public_key: &pubkey,
        },
        &out_json,
    )
    .unwrap();
    let second = build_update_manifest(&BuildManifestOptions {
        version: "0.2.0",
        notes: "Release 0.2.0",
        pub_date,
        base_url,
        artifacts_dir: root,
        public_key: &pubkey,
    })
    .unwrap();
    assert_eq!(first.json, second.json);
    assert_eq!(
        first
            .manifest
            .platforms
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        REQUIRED_PLATFORMS
    );
    assert_eq!(first.checksums.len(), seeded.len());
    for (filename, digest) in seeded.values() {
        assert!(
            first
                .checksums
                .iter()
                .any(|row| row.artifact == *filename && row.sha256 == *digest)
        );
    }

    // Wrong key fails closed.
    let repo_conf =
        PathBuf::from(env!("PAMU_WORKSPACE_ROOT")).join("apps/desktop/src-tauri/tauri.conf.json");
    let repo_pubkey = load_pubkey_from_tauri_config(&repo_conf).unwrap();
    let wrong_key_err = build_update_manifest(&BuildManifestOptions {
        version: "0.2.0",
        notes: "",
        pub_date,
        base_url,
        artifacts_dir: root,
        public_key: &repo_pubkey,
    })
    .unwrap_err();
    assert!(wrong_key_err.contains("Invalid minisign signature"));

    // Tampered 1-byte artifact fails even when SHA256SUMS is updated.
    let tampered_dir = tempdir().unwrap();
    let tampered_seeded = seed_four_platform_test_vectors(tampered_dir.path(), "0.2.0");
    let (win_file, _) = &tampered_seeded["windows-x86_64"];
    let bad_hash = write_fixture(
        &tampered_dir.path().join("windows-x86_64").join(win_file),
        b"Test",
    );
    fs::write(
        tampered_dir.path().join("windows-x86_64/SHA256SUMS"),
        format!("{bad_hash}  {win_file}\n"),
    )
    .unwrap();
    assert!(
        build_update_manifest(&BuildManifestOptions {
            version: "0.2.0",
            notes: "",
            pub_date,
            base_url,
            artifacts_dir: tampered_dir.path(),
            public_key: &pubkey,
        })
        .unwrap_err()
        .contains("Invalid minisign signature")
    );

    // Plaintext minisign signature fails closed.
    let plain_dir = tempdir().unwrap();
    let plain_seeded = seed_four_platform_test_vectors(plain_dir.path(), "0.2.0");
    let (linux_file, _) = &plain_seeded["linux-x86_64"];
    fs::write(
        plain_dir
            .path()
            .join("linux-x86_64")
            .join(format!("{linux_file}.sig")),
        TEST_PREHASHED_SIG_BOX,
    )
    .unwrap();
    assert!(
        build_update_manifest(&BuildManifestOptions {
            version: "0.2.0",
            notes: "",
            pub_date,
            base_url,
            artifacts_dir: plain_dir.path(),
            public_key: &pubkey,
        })
        .unwrap_err()
        .contains("plaintext minisign .sig is not accepted")
    );

    // Missing platform and checksum mismatch fail closed.
    fs::remove_dir_all(plain_dir.path().join("linux-x86_64")).unwrap();
    assert!(
        build_update_manifest(&BuildManifestOptions {
            version: "0.2.0",
            notes: "",
            pub_date,
            base_url,
            artifacts_dir: plain_dir.path(),
            public_key: &pubkey,
        })
        .unwrap_err()
        .contains("linux-x86_64")
    );
    let bad_sha_dir = tempdir().unwrap();
    let bad_sha_seeded = seed_four_platform_test_vectors(bad_sha_dir.path(), "0.2.0");
    let (sha_win_file, _) = &bad_sha_seeded["windows-x86_64"];
    fs::write(
        bad_sha_dir.path().join("windows-x86_64/SHA256SUMS"),
        format!("{}  {sha_win_file}\n", "0".repeat(64)),
    )
    .unwrap();
    assert!(
        build_update_manifest(&BuildManifestOptions {
            version: "0.2.0",
            notes: "",
            pub_date,
            base_url,
            artifacts_dir: bad_sha_dir.path(),
            public_key: &pubkey,
        })
        .unwrap_err()
        .contains("SHA-256 mismatch")
    );
}

#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
fn run_git_test(repo_dir: &std::path::Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(repo_dir)
        .env("GIT_AUTHOR_NAME", "Pamu Test")
        .env("GIT_AUTHOR_EMAIL", "test@pamu.local")
        .env("GIT_COMMITTER_NAME", "Pamu Test")
        .env("GIT_COMMITTER_EMAIL", "test@pamu.local")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn generate_release_notes_computes_ranges_and_strips_pgp_signatures() {
    let repo = tempdir().unwrap();
    run_git_test(repo.path(), &["init", "-b", "main"]);
    run_git_test(
        repo.path(),
        &["commit", "--allow-empty", "-m", "feat: bootstrap desktop"],
    );
    run_git_test(repo.path(), &["tag", "v0.1.0"]);
    run_git_test(
        repo.path(),
        &[
            "commit",
            "--allow-empty",
            "-m",
            "feat(updater): verify minisign signatures",
        ],
    );
    run_git_test(
        repo.path(),
        &[
            "tag",
            "-a",
            "v0.2.0-rc.1",
            "-m",
            "- Release candidate notes.",
        ],
    );
    run_git_test(
        repo.path(),
        &[
            "tag",
            "-a",
            "v0.2.0",
            "-m",
            "- Hardened release verification.\n\n-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----",
        ],
    );

    let config_path = PathBuf::from(env!("PAMU_WORKSPACE_ROOT")).join(".config/cliff.toml");
    let output_path = repo.path().join("release-notes.md");
    let markdown =
        generate_release_notes(repo.path(), "v0.2.0", &config_path, Some(&output_path)).unwrap();
    assert_eq!(fs::read_to_string(&output_path).unwrap(), markdown);
    let summary = &markdown[..markdown.find("<details>").unwrap()];
    assert!(summary.contains("**v0.2.0** · 1 change"));
    assert!(summary.contains("- Hardened release verification."));
    assert!(!summary.contains("Release candidate notes."));
    assert!(!summary.contains("BEGIN PGP SIGNATURE"));
    assert!(markdown.contains("https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.0"));

    // Unreleased draft on a commit already tagged v0.2.0-rc.1 excludes same-commit tags.
    let draft_md = generate_release_notes(repo.path(), "v0.2.1", &config_path, None).unwrap();
    assert!(draft_md.contains("https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.1"));
}

#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
fn run_git_cliff_test(
    repo_dir: &std::path::Path,
    config_path: &std::path::Path,
    args: &[&str],
) -> String {
    let output = std::process::Command::new("git-cliff")
        .arg("--config")
        .arg(config_path)
        .arg("--repository")
        .arg(repo_dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git-cliff {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn cliff_template_handles_breaking_lookalikes_lightweight_dual_tags_cap_and_empty_range() {
    let config_path = PathBuf::from(env!("PAMU_WORKSPACE_ROOT")).join(".config/cliff.toml");

    // Non-conventional prefix lookalikes excluded from highlights while breaking commits stay.
    let lookalike_repo = tempdir().unwrap();
    run_git_test(lookalike_repo.path(), &["init", "-b", "main"]);
    for msg in [
        "fixed typo",
        "feature docs",
        "performance notes",
        "feat!: drop legacy workspace schema",
        "fix(core)!: enforce strict boundary validation",
        "perf(files): cache directory index lookups",
    ] {
        run_git_test(
            lookalike_repo.path(),
            &["commit", "--allow-empty", "-m", msg],
        );
    }
    let lookalike_md =
        generate_release_notes(lookalike_repo.path(), "v0.2.0", &config_path, None).unwrap();
    let split = lookalike_md.find("<details>").unwrap();
    let (summary, folded) = lookalike_md.split_at(split);
    assert!(summary.contains("**v0.2.0** · 6 changes"));
    for excluded in [
        "fixed typo",
        "Fixed typo",
        "feature docs",
        "Feature docs",
        "performance notes",
        "Performance notes",
    ] {
        assert!(!summary.contains(excluded));
    }
    assert!(summary.contains("- **Feature:** Drop legacy workspace schema"));
    assert!(summary.contains("- **Core:** Enforce strict boundary validation"));
    assert!(summary.contains("- **Files:** Cache directory index lookups"));
    assert!(folded.contains("- fixed typo ("));
    assert!(folded.contains("- feature docs ("));
    assert!(folded.contains("- performance notes ("));

    // Lightweight dual-tag on HEAD sharing a commit with an annotated RC tag must not leak RC notes.
    let dual_repo = tempdir().unwrap();
    run_git_test(dual_repo.path(), &["init", "-b", "main"]);
    run_git_test(
        dual_repo.path(),
        &["commit", "--allow-empty", "-m", "feat: initial baseline"],
    );
    run_git_test(dual_repo.path(), &["tag", "v0.1.0"]);
    run_git_test(
        dual_repo.path(),
        &[
            "commit",
            "--allow-empty",
            "-m",
            "fix(runtime): preserve write lease ordering",
        ],
    );
    run_git_test(
        dual_repo.path(),
        &[
            "tag",
            "-a",
            "v0.2.0-rc.1",
            "-m",
            "- Release candidate notes.",
        ],
    );
    run_git_test(dual_repo.path(), &["tag", "v0.2.0"]);
    let dual_md = generate_release_notes(dual_repo.path(), "v0.2.0", &config_path, None).unwrap();
    let dual_summary = &dual_md[..dual_md.find("<details>").unwrap()];
    assert!(dual_summary.contains("**v0.2.0** · 1 change"));
    assert!(dual_summary.contains("- **Runtime:** Preserve write lease ordering"));
    assert!(!dual_summary.contains("Release candidate notes."));
    assert!(dual_md.contains("https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.0"));

    // Conventional-commit highlights cap at 7 bullets with overflow count and folded full list.
    let cap_repo = tempdir().unwrap();
    run_git_test(cap_repo.path(), &["init", "-b", "main"]);
    for msg in [
        "chore: update lockfile",
        "docs: refresh install guide",
        "feat(desktop): add help dropdown menu",
        "feat(updater): support delta progress bar",
        "feat(providers): detect OpenCode binary on Windows",
        "feat(terminal): persist pane layout per workspace",
        "feat(git): show staged hunk counts",
        "fix(runtime): recover orphaned write lease on crash",
        "fix(chat): keep scroll position when streaming",
        "fix(acp): handle empty tool output cleanly",
        "perf(files): cache directory index lookups",
    ] {
        run_git_test(cap_repo.path(), &["commit", "--allow-empty", "-m", msg]);
    }
    let cap_md = generate_release_notes(cap_repo.path(), "v0.1.0", &config_path, None).unwrap();
    let (cap_summary, cap_folded) = cap_md.split_at(cap_md.find("<details>").unwrap());
    assert!(cap_summary.contains("**v0.1.0** · 11 changes"));
    assert_eq!(
        cap_summary.lines().filter(|l| l.starts_with("- ")).count(),
        7
    );
    assert!(cap_summary.contains("Plus 2 more"));
    assert!(!cap_summary.contains("update lockfile"));
    assert!(cap_folded.contains("- chore: update lockfile ("));
    assert!(cap_folded.contains("- docs: refresh install guide ("));

    // Maintenance-only and empty commit lists render cleanly.
    let maint_repo = tempdir().unwrap();
    run_git_test(maint_repo.path(), &["init", "-b", "main"]);
    run_git_test(
        maint_repo.path(),
        &[
            "commit",
            "--allow-empty",
            "-m",
            "chore: bump rust toolchain",
        ],
    );
    run_git_test(
        maint_repo.path(),
        &["commit", "--allow-empty", "-m", "docs: fix typo"],
    );
    let maint_md = generate_release_notes(maint_repo.path(), "v0.1.2", &config_path, None).unwrap();
    let maint_summary = &maint_md[..maint_md.find("<details>").unwrap()];
    assert!(maint_summary.contains("**v0.1.2** · 2 changes"));
    assert!(maint_summary.contains("2 maintenance"));

    run_git_test(maint_repo.path(), &["tag", "v0.1.2"]);
    let empty_md = run_git_cliff_test(
        maint_repo.path(),
        &config_path,
        &[
            "--tag-pattern",
            r"^v0\.1\.2$",
            "--unreleased",
            "--tag",
            "v0.1.3",
        ],
    );
    assert!(empty_md.contains("**v0.1.3**"));
    assert!(empty_md.contains("_No commit entries were recorded for this release._"));
    assert!(empty_md.contains("https://github.com/Buktal/pamu/compare/v0.1.2...v0.1.3"));
    assert!(empty_md.contains(
        "[Install & Troubleshooting Guide](https://github.com/Buktal/pamu/blob/main/docs/user/guide.md)"
    ));
}

#[test]
fn run_cli_dispatches_all_release_subcommands_end_to_end() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let ws = PathBuf::from(env!("PAMU_WORKSPACE_ROOT"));

    // 1. check-release-signing in preview mode passes against the repo tauri.conf.json.
    let repo_conf = ws.join("apps/desktop/src-tauri/tauri.conf.json");
    run_cli([
        "xtask",
        "check-release-signing",
        "--mode",
        "preview",
        "--tauri-config",
        &repo_conf.to_string_lossy(),
    ])
    .unwrap();

    // 2. collect-desktop-package via run_cli.
    let target = "x86_64-pc-windows-msvc";
    let nsis_dir = root.join("target").join(target).join("release/bundle/nsis");
    fs::create_dir_all(&nsis_dir).unwrap();
    write_fixture(&nsis_dir.join("Pamu_0.1.0_x64-setup.exe"), b"nsis-binary");
    let pkg_dest = root.join("desktop-package");
    run_cli([
        "xtask",
        "collect-desktop-package",
        target,
        "nsis",
        "--revision",
        "deadbeef",
        "--cargo-target-dir",
        &root.join("target").to_string_lossy(),
        "--tauri-config",
        &repo_conf.to_string_lossy(),
        "--destination",
        &pkg_dest.to_string_lossy(),
    ])
    .unwrap();
    assert!(pkg_dest.join("build.json").is_file());
    assert!(pkg_dest.join("SHA256SUMS").is_file());

    // 3. generate-release-notes via run_cli, fed into build-update-manifest (--notes-file & --notes).
    let git_repo = root.join("repo");
    fs::create_dir_all(&git_repo).unwrap();
    run_git_test(&git_repo, &["init", "-b", "main"]);
    run_git_test(
        &git_repo,
        &["commit", "--allow-empty", "-m", "feat: cli smoke"],
    );
    run_git_test(
        &git_repo,
        &["tag", "-a", "v0.1.0", "-m", "- Initial release."],
    );
    let notes_path = root.join("release-notes.md");
    let cliff_conf = ws.join(".config/cliff.toml");
    run_cli([
        "xtask",
        "generate-release-notes",
        "--tag",
        "v0.1.0",
        "--repo",
        &git_repo.to_string_lossy(),
        "--config",
        &cliff_conf.to_string_lossy(),
        "--output",
        &notes_path.to_string_lossy(),
    ])
    .unwrap();
    let notes_text = fs::read_to_string(&notes_path).unwrap();

    let artifacts_dir = root.join("artifacts");
    seed_four_platform_test_vectors(&artifacts_dir, "0.1.0");
    let out_manifest_file = root.join("latest-file.json");
    let pubkey_wrapped = to_tauri_base64(TEST_PUBKEY_BOX);
    run_cli([
        "xtask",
        "build-update-manifest",
        "--version",
        "0.1.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.1.0",
        "--artifacts-dir",
        &artifacts_dir.to_string_lossy(),
        "--output",
        &out_manifest_file.to_string_lossy(),
        "--pubkey",
        &pubkey_wrapped,
        "--notes-file",
        &notes_path.to_string_lossy(),
    ])
    .unwrap();
    let parsed_file: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&out_manifest_file).unwrap()).unwrap();
    assert_eq!(parsed_file["notes"].as_str(), Some(notes_text.as_str()));

    let out_manifest_inline = root.join("latest-inline.json");
    run_cli([
        "xtask",
        "build-update-manifest",
        "--version",
        "0.1.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.1.0",
        "--artifacts-dir",
        &artifacts_dir.to_string_lossy(),
        "--output",
        &out_manifest_inline.to_string_lossy(),
        "--pubkey",
        &pubkey_wrapped,
        "--notes",
        "CLI inline release",
    ])
    .unwrap();
    let parsed_inline: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&out_manifest_inline).unwrap()).unwrap();
    assert_eq!(parsed_inline["notes"].as_str(), Some("CLI inline release"));
}

#[test]
fn verify_smoke_log_enforces_ready_activation_storage_failure_and_db_immutability() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("pamu.log");
    let db = dir.path().join("agent.sqlite3");
    fs::write(&db, b"sqlite-fixture-bytes").unwrap();
    let sha = crate::collect_package::compute_file_sha256(&db).unwrap();

    fs::write(&log, "{\"stage\":\"ready\",\"level\":\"INFO\"}\n").unwrap();
    run_cli([
        "xtask",
        "verify-smoke-log",
        "--expect",
        "ready",
        "--log",
        &log.to_string_lossy(),
        "--database",
        &db.to_string_lossy(),
        "--timeout-ms",
        "100",
    ])
    .unwrap();

    fs::write(&log, "{\"stage\":\"activation\",\"level\":\"INFO\"}\n").unwrap();
    run_cli([
        "xtask",
        "verify-smoke-log",
        "--expect",
        "activation",
        "--log",
        &log.to_string_lossy(),
        "--timeout-ms",
        "100",
    ])
    .unwrap();

    let err_id = uuid::Uuid::new_v4();
    fs::write(
        &log,
        format!("{{\"stage\":\"storage\",\"level\":\"ERROR\",\"error_id\":\"{err_id}\"}}\n"),
    )
    .unwrap();
    run_cli([
        "xtask",
        "verify-smoke-log",
        "--expect",
        "storage-failure",
        "--log",
        &log.to_string_lossy(),
        "--database",
        &db.to_string_lossy(),
        "--expected-sha256",
        &sha,
        "--timeout-ms",
        "100",
    ])
    .unwrap();

    // Readiness must fail immediately when a numbered storage error is present.
    assert!(
        run_cli([
            "xtask",
            "verify-smoke-log",
            "--expect",
            "ready",
            "--log",
            &log.to_string_lossy(),
            "--timeout-ms",
            "100",
        ])
        .is_err()
    );

    // Sidecar creation must fail db-unchanged verification.
    let wal = dir.path().join("agent.sqlite3-wal");
    fs::write(&wal, b"dirty").unwrap();
    assert!(
        run_cli([
            "xtask",
            "verify-smoke-log",
            "--expect",
            "db-unchanged",
            "--database",
            &db.to_string_lossy(),
            "--expected-sha256",
            &sha,
        ])
        .is_err()
    );
    fs::remove_file(&wal).unwrap();
    run_cli([
        "xtask",
        "verify-smoke-log",
        "--expect",
        "db-unchanged",
        "--database",
        &db.to_string_lossy(),
        "--expected-sha256",
        &sha,
    ])
    .unwrap();
}

#[test]
fn preflight_release_validates_tag_sha_prerelease_and_github_output() {
    let fake_repo = tempdir().unwrap();
    let root = fake_repo.path();
    run_git_test(root, &["init", "-b", "main"]);
    run_git_test(root, &["commit", "--allow-empty", "-m", "feat: initial"]);
    run_git_test(root, &["tag", "v0.3.0-rc.1"]);
    run_git_test(root, &["commit", "--allow-empty", "-m", "fix: follow-up"]);

    let tauri_dir = root.join("apps/desktop/src-tauri");
    fs::create_dir_all(&tauri_dir).unwrap();
    let valid_pubkey = to_tauri_base64(TEST_PUBKEY_BOX);
    for (path, version) in [
        (root.join("package.json"), "0.3.0-rc.1"),
        (root.join("apps/desktop/package.json"), "0.3.0-rc.1"),
    ] {
        fs::write(path, format!(r#"{{"version":"{version}"}}"#)).unwrap();
    }
    fs::write(
        tauri_dir.join("Cargo.toml"),
        "[package]\nname = \"pamu\"\nversion = \"0.3.0-rc.1\"\n",
    )
    .unwrap();
    let tauri_conf = tauri_dir.join("tauri.conf.json");
    fs::write(
        &tauri_conf,
        serde_json::json!({
            "version": "0.3.0-rc.1",
            "plugins": { "updater": { "pubkey": valid_pubkey } }
        })
        .to_string(),
    )
    .unwrap();

    let mut env = HashMap::new();
    env.insert("TAURI_SIGNING_PRIVATE_KEY".to_string(), "key".to_string());

    // Push event resolves prerelease=true and draft=false.
    let push_meta = resolve_and_validate_preflight(
        &PreflightReleaseCliArgs {
            event_name: "push".to_string(),
            ref_name: Some("v0.3.0-rc.1".to_string()),
            input_tag: None,
            input_draft: None,
            repo: root.to_path_buf(),
            tauri_config: tauri_conf.clone(),
            github_output: None,
        },
        &env,
    )
    .unwrap();
    assert_eq!(push_meta.version, "0.3.0-rc.1");
    assert!(!push_meta.draft);
    assert!(push_meta.prerelease);
    assert!(is_valid_iso8601_utc(&push_meta.pub_date));
    assert!(!push_meta.windows_sign);
    assert!(!push_meta.macos_sign);

    // workflow_dispatch fails when existing tag points to a different commit.
    let mismatch_err = resolve_and_validate_preflight(
        &PreflightReleaseCliArgs {
            event_name: "workflow_dispatch".to_string(),
            ref_name: None,
            input_tag: Some("v0.3.0-rc.1".to_string()),
            input_draft: Some("true".to_string()),
            repo: root.to_path_buf(),
            tauri_config: tauri_conf.clone(),
            github_output: None,
        },
        &env,
    )
    .unwrap_err();
    assert!(mismatch_err.contains("differs from checked-out commit"));

    // Invalid version prefix and invalid draft value fail closed.
    assert!(
        resolve_and_validate_preflight(
            &PreflightReleaseCliArgs {
                event_name: "workflow_dispatch".to_string(),
                ref_name: None,
                input_tag: Some("0.3.0-rc.1".to_string()),
                input_draft: Some("true".to_string()),
                repo: root.to_path_buf(),
                tauri_config: tauri_conf.clone(),
                github_output: None,
            },
            &env,
        )
        .unwrap_err()
        .contains("v<semver>")
    );
    assert!(
        resolve_and_validate_preflight(
            &PreflightReleaseCliArgs {
                event_name: "workflow_dispatch".to_string(),
                ref_name: None,
                input_tag: Some("v0.3.0-rc.1".to_string()),
                input_draft: Some("maybe".to_string()),
                repo: root.to_path_buf(),
                tauri_config: tauri_conf,
                github_output: None,
            },
            &env,
        )
        .unwrap_err()
        .contains("Invalid --input-draft")
    );
}

#[test]
fn prepare_release_verifies_digests_signatures_and_rejects_duplicates_or_tampering() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let ws = PathBuf::from(env!("PAMU_WORKSPACE_ROOT"));
    let cliff_conf = ws.join(".config/cliff.toml");
    let pubkey_wrapped = to_tauri_base64(TEST_PUBKEY_BOX);

    let git_repo = root.join("repo");
    fs::create_dir_all(&git_repo).unwrap();
    run_git_test(&git_repo, &["init", "-b", "main"]);
    run_git_test(
        &git_repo,
        &["commit", "--allow-empty", "-m", "feat: prepare release"],
    );
    run_git_test(&git_repo, &["tag", "-a", "v0.2.0", "-m", "- Ready."]);

    let artifacts_dir = root.join("artifacts");
    let seeded = seed_four_platform_test_vectors(&artifacts_dir, "0.2.0");
    let out_dir = root.join("prepared");
    let notes_path = root.join("notes.md");

    run_cli([
        "xtask",
        "prepare-release",
        "--tag",
        "v0.2.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.2.0",
        "--artifacts-dir",
        &artifacts_dir.to_string_lossy(),
        "--output-dir",
        &out_dir.to_string_lossy(),
        "--notes-output",
        &notes_path.to_string_lossy(),
        "--repo",
        &git_repo.to_string_lossy(),
        "--cliff-config",
        &cliff_conf.to_string_lossy(),
        "--pubkey",
        &pubkey_wrapped,
    ])
    .unwrap();

    let combined_sums = fs::read_to_string(out_dir.join("SHA256SUMS")).unwrap();
    assert!(combined_sums.contains("  latest.json\n"));
    for (filename, digest) in seeded.values() {
        assert!(out_dir.join(filename).is_file());
        assert!(out_dir.join(format!("{filename}.sig")).is_file());
        assert!(combined_sums.contains(&format!("{digest}  {filename}\n")));
        assert!(combined_sums.contains(&format!("  {filename}.sig\n")));
    }
    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(out_dir.join("latest.json")).unwrap()).unwrap();
    assert_eq!(manifest["version"].as_str(), Some("0.2.0"));
    assert_eq!(manifest["platforms"].as_object().unwrap().len(), 4);

    // Duplicate asset filename across two platform directories fails closed.
    let dup_dir = root.join("artifacts-dup");
    seed_four_platform_test_vectors(&dup_dir, "0.2.0");
    let shared_name = "shared.bin";
    let shared_hash = write_fixture(&dup_dir.join("linux-x86_64").join(shared_name), b"x");
    write_fixture(&dup_dir.join("windows-x86_64").join(shared_name), b"x");
    for plat in ["linux-x86_64", "windows-x86_64"] {
        let p = dup_dir.join(plat).join("SHA256SUMS");
        let existing = fs::read_to_string(&p).unwrap();
        fs::write(&p, format!("{existing}{shared_hash}  {shared_name}\n")).unwrap();
    }
    let dup_err = run_cli([
        "xtask",
        "prepare-release",
        "--tag",
        "v0.2.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.2.0",
        "--artifacts-dir",
        &dup_dir.to_string_lossy(),
        "--output-dir",
        &root.join("prepared-dup").to_string_lossy(),
        "--notes-output",
        &notes_path.to_string_lossy(),
        "--repo",
        &git_repo.to_string_lossy(),
        "--cliff-config",
        &cliff_conf.to_string_lossy(),
        "--pubkey",
        &pubkey_wrapped,
    ])
    .unwrap_err();
    assert!(dup_err.contains("Duplicate release asset filename"));

    // Bad SHA-256 fails closed.
    let bad_sha_dir = root.join("artifacts-bad-sha");
    let bad_sha_seeded = seed_four_platform_test_vectors(&bad_sha_dir, "0.2.0");
    let (win_file, _) = &bad_sha_seeded["windows-x86_64"];
    fs::write(
        bad_sha_dir.join("windows-x86_64/SHA256SUMS"),
        format!("{}  {win_file}\n", "0".repeat(64)),
    )
    .unwrap();
    assert!(
        run_cli([
            "xtask",
            "prepare-release",
            "--tag",
            "v0.2.0",
            "--pub-date",
            "2026-11-28T00:00:00Z",
            "--base-url",
            "https://github.com/Buktal/pamu/releases/download/v0.2.0",
            "--artifacts-dir",
            &bad_sha_dir.to_string_lossy(),
            "--output-dir",
            &root.join("prepared-bad-sha").to_string_lossy(),
            "--notes-output",
            &notes_path.to_string_lossy(),
            "--repo",
            &git_repo.to_string_lossy(),
            "--cliff-config",
            &cliff_conf.to_string_lossy(),
            "--pubkey",
            &pubkey_wrapped,
        ])
        .unwrap_err()
        .contains("SHA-256 mismatch")
    );

    // Tampered artifact with updated SHA256SUMS still fails Ed25519 signature verification.
    let bad_sig_dir = root.join("artifacts-bad-sig");
    let bad_sig_seeded = seed_four_platform_test_vectors(&bad_sig_dir, "0.2.0");
    let (linux_file, _) = &bad_sig_seeded["linux-x86_64"];
    let tampered_hash = write_fixture(&bad_sig_dir.join("linux-x86_64").join(linux_file), b"Test");
    fs::write(
        bad_sig_dir.join("linux-x86_64/SHA256SUMS"),
        format!("{tampered_hash}  {linux_file}\n"),
    )
    .unwrap();
    assert!(
        run_cli([
            "xtask",
            "prepare-release",
            "--tag",
            "v0.2.0",
            "--pub-date",
            "2026-11-28T00:00:00Z",
            "--base-url",
            "https://github.com/Buktal/pamu/releases/download/v0.2.0",
            "--artifacts-dir",
            &bad_sig_dir.to_string_lossy(),
            "--output-dir",
            &root.join("prepared-bad-sig").to_string_lossy(),
            "--notes-output",
            &notes_path.to_string_lossy(),
            "--repo",
            &git_repo.to_string_lossy(),
            "--cliff-config",
            &cliff_conf.to_string_lossy(),
            "--pubkey",
            &pubkey_wrapped,
        ])
        .unwrap_err()
        .contains("Invalid minisign signature")
    );
}
