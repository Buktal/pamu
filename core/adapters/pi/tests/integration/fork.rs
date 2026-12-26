//! Contract tests for `PiAdapter::fork_native_session` verifying isolated file copy +
//! `get_entries` + `fork(entryId)` for whole-session and turn-level forks, source file
//! immutability, and zero staging-file leak on error.

use std::{fs, path::Path};

use pamu_adapter_pi::PiAdapter;
use pamu_provider_api::{
    ForkNativeSessionRequest, NativeSessionOpError, PiInstanceConfig, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};

/// Builds Pi fixture settings pointing at `tests/fixtures/pi.js`.
fn pi_fixture_settings() -> ResolvedProviderLaunch {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/pi.js");
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "pi".into(),
        executable_path: Some(fixture.clone()),
        provider_config: Some(ProviderConfig::Pi(PiInstanceConfig {
            binary_path: Some(fixture.to_string_lossy().into_owned()),
            ..PiInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    })
}

#[tokio::test]
async fn pi_fork_native_session_handles_full_turn_level_immutability_and_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let source_file = dir.path().join("source-session.jsonl");
    let source_content = [
        r#"{"id":"e1","role":"user","text":"Turn 1"}"#,
        r#"{"id":"e2","role":"assistant","text":"Reply 1"}"#,
        r#"{"id":"e3","role":"user","text":"Turn 2"}"#,
        r#"{"id":"e4","role":"assistant","text":"Reply 2"}"#,
        r#"{"id":"e5","role":"user","text":"Turn 3"}"#,
        r#"{"id":"e6","role":"assistant","text":"Reply 3"}"#,
    ]
    .join("\n")
        + "\n";
    fs::write(&source_file, &source_content).unwrap();

    let adapter = PiAdapter;
    let settings = pi_fixture_settings();

    // Whole-session fork creates a distinct session file preserving all 6 entries.
    let full = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: source_file.to_string_lossy().into_owned(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: Some("Pi Full Fork".into()),
            },
            settings.clone(),
        )
        .await
        .expect("whole-session Pi fork should succeed");
    assert_ne!(
        Path::new(&full.native_session_id),
        source_file.as_path(),
        "forked session file must be distinct from source"
    );
    let full_lines: Vec<String> = fs::read_to_string(&full.native_session_id)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(full_lines.len(), 6);

    // Turn-level fork at turn 2 truncates the forked file after entry e4 without touching source.
    let turn2 = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: source_file.to_string_lossy().into_owned(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: Some(2),
                up_to_native_ref: None,
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("turn-2 Pi fork should succeed");
    let turn2_lines: Vec<String> = fs::read_to_string(&turn2.native_session_id)
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(turn2_lines.len(), 4);
    assert!(turn2_lines.last().unwrap().contains(r#""id":"e4""#));
    assert_eq!(
        fs::read_to_string(&source_file).unwrap(),
        source_content,
        "source Pi session file must remain byte-identical"
    );

    // Out-of-range turn returns NotFound and cleans up its staging copy.
    let files_before: usize = fs::read_dir(dir.path()).unwrap().count();
    let missing_turn = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: source_file.to_string_lossy().into_owned(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: Some(9),
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("out-of-range turn must return NotFound");
    assert!(matches!(missing_turn, NativeSessionOpError::NotFound(_)));
    let files_after: usize = fs::read_dir(dir.path()).unwrap().count();
    assert_eq!(
        files_after, files_before,
        "failed Pi fork must clean up staging copy with zero residue"
    );
}
