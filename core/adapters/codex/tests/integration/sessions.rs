//! Contract tests for `CodexAdapter::list_native_sessions` (`thread/list`) and
//! `CodexAdapter::read_native_session_history` (`thread/read`), verifying subagent/ephemeral
//! exclusion, cursor pagination, and normalized turn + compact tool summaries.

use std::path::Path;

use pamu_adapter_codex::CodexAdapter;
use pamu_provider_api::{
    CodexInstanceConfig, NativeSessionListRequest, NativeSessionOpError, ProviderAdapter,
    ProviderDriverConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};

/// Builds Codex fixture settings pointing at `tests/fixtures/codex.js`.
fn codex_fixture_settings(home_path: &Path) -> ResolvedProviderLaunch {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "codex".into(),
        executable_path: Some(fixture.clone()),
        driver_config: Some(ProviderDriverConfig::Codex(CodexInstanceConfig {
            binary_path: Some(fixture.to_string_lossy().into_owned()),
            home_path: Some(home_path.to_string_lossy().into_owned()),
            ..CodexInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    })
}

#[tokio::test]
async fn codex_lists_top_level_sessions_with_cursor_and_reads_turn_history() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("codex-home");
    let settings = codex_fixture_settings(&home);
    let adapter = CodexAdapter;

    let page1 = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(temp.path().to_path_buf()),
                limit: 50,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page1.sessions.len(), 1);
    assert_eq!(page1.sessions[0].native_session, "codex-native-1");
    assert_eq!(
        page1.sessions[0].title.as_deref(),
        Some("Refactor runtime storage")
    );
    assert_eq!(page1.next_cursor.as_deref(), Some("page-2"));

    let page2 = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(temp.path().to_path_buf()),
                limit: 50,
                cursor: page1.next_cursor.clone(),
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page2.sessions.len(), 1);
    assert_eq!(page2.sessions[0].native_session, "codex-native-2");
    assert_eq!(page2.next_cursor, None);

    let history = adapter
        .read_native_session_history(
            "codex-native-1".into(),
            Some(temp.path().to_path_buf()),
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(history.turns.len(), 3);
    assert_eq!(history.turns[0].prompt, "Inspect Cargo.toml");
    assert_eq!(history.turns[0].response, "Checked workspace manifest.");
    assert_eq!(history.turns[0].tool_summaries.len(), 1);
    assert_eq!(history.turns[0].tool_summaries[0].tool_name, "shell");
    assert_eq!(history.turns[1].tool_summaries[0].tool_name, "edit");

    let missing = adapter
        .read_native_session_history("missing-thread".into(), None, settings)
        .await
        .expect_err("missing Codex thread should map to NotFound");
    assert!(matches!(missing, NativeSessionOpError::NotFound(_)));
}
