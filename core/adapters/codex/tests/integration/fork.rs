//! Contract tests for `CodexAdapter::fork_native_session` verifying `thread/fork` for
//! whole-session forks, `thread/read` + `lastTurnId` turn-level forks, target worktree `cwd`
//! propagation, continuation identity sharing across shadow homes, and `NotFound` mapping.

use std::path::Path;

use pamu_adapter_codex::CodexAdapter;
use pamu_provider_api::{
    CodexInstanceConfig, ForkNativeSessionRequest, NativeSessionOpError, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};

/// Builds Codex fixture settings pointing at `tests/fixtures/codex.js`.
fn codex_fixture_settings(home_path: &Path, shadow_home: Option<&Path>) -> ResolvedProviderLaunch {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "codex".into(),
        executable_path: Some(fixture.clone()),
        provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
            binary_path: Some(fixture.to_string_lossy().into_owned()),
            home_path: Some(home_path.to_string_lossy().into_owned()),
            shadow_home_path: shadow_home.map(|p| p.to_string_lossy().into_owned()),
            ..CodexInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    })
}

#[tokio::test]
async fn codex_fork_native_session_supports_whole_session_turn_level_and_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("codex-home");
    let shadow_a = dir.path().join("shadow-a");
    let shadow_b = dir.path().join("shadow-b");
    let wt_dir = dir.path().join("wt-branch");
    std::fs::create_dir_all(&wt_dir).unwrap();

    let adapter = CodexAdapter;
    let settings_a = codex_fixture_settings(&home, Some(&shadow_a));
    let settings_b = codex_fixture_settings(&home, Some(&shadow_b));
    assert_eq!(
        adapter.continuation_identity(&settings_a),
        adapter.continuation_identity(&settings_b),
        "instances sharing base homePath must share continuation_identity even with distinct shadowHomePath"
    );

    let full = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "fixture-thread".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: Some("Codex Fork".into()),
            },
            settings_a.clone(),
        )
        .await
        .expect("whole-session Codex fork should succeed");
    assert_eq!(full.native_session_id, "fixture-thread-fork-full");
    assert_eq!(full.title.as_deref(), Some("Codex Fork"));
    assert_eq!(
        full.continuation_identity,
        adapter.continuation_identity(&settings_a)
    );

    let at_turn = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "fixture-thread".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: Some(wt_dir.clone()),
                up_to_turn_ordinal: Some(2),
                up_to_native_ref: None,
                title: None,
            },
            settings_a.clone(),
        )
        .await
        .expect("turn-level Codex fork should resolve lastTurnId via thread/read");
    assert_eq!(
        at_turn.native_session_id,
        "fixture-thread-fork-at-native-turn-2"
    );
    assert!(
        at_turn
            .title
            .as_deref()
            .is_some_and(|title| title.contains("wt-branch")),
        "target worktree directory should be passed as cwd to thread/fork"
    );

    let missing = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "missing-thread".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: None,
            },
            settings_a,
        )
        .await
        .expect_err("missing Codex thread should map to NotFound");
    assert!(matches!(missing, NativeSessionOpError::NotFound(_)));
}
