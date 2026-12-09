//! Contract tests for `AcpAdapter::list_native_sessions` (`session/list`) and
//! `AcpAdapter::read_native_session_history` (`session/load` replay):
//! - honestly returns `Unsupported` when `sessionCapabilities.list` is not advertised
//! - honestly returns `Unsupported` when `list` is advertised without `loadSession`/`resume`
//! - invokes `session/list` and replays `session/load` notifications when both are advertised

use std::path::Path;

use pamu_adapter_acp::AcpAdapter;
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, NativeSessionListRequest, NativeSessionOpError,
    ProviderAdapter, ProviderDriverConfig, ProviderSettings, ResolvedRuntimeContext,
};

/// Builds generic local ACP settings pointing at `tests/fixtures/acp.js` with optional flags.
fn acp_fixture_settings(extra_args: Vec<&str>) -> ProviderSettings {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    ProviderSettings {
        provider: "acp".into(),
        instance_id: Some("acp-sessions-test".into()),
        executable_path: Some(peer.clone()),
        server_url: None,
        driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
            source: AcpSourceKind::Local,
            command_path: Some(peer.to_string_lossy().into_owned()),
            command_args: extra_args.into_iter().map(str::to_string).collect(),
            ..AcpInstanceConfig::default()
        })),
        runtime: ResolvedRuntimeContext::default(),
    }
}

#[tokio::test]
async fn acp_list_sessions_honestly_rejects_when_list_or_restore_capability_is_missing() {
    let temp = tempfile::tempdir().unwrap();
    let adapter = AcpAdapter::generic();

    // Missing `sessionCapabilities.list`.
    let no_list = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(temp.path().to_path_buf()),
                limit: 50,
                cursor: None,
            },
            acp_fixture_settings(vec![]),
        )
        .await
        .expect_err("ACP peer without sessionCapabilities.list must return Unsupported");
    assert_eq!(no_list, NativeSessionOpError::Unsupported);

    // Advertises `list` but has neither `loadSession` nor `resume`.
    let no_restore = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(temp.path().to_path_buf()),
                limit: 50,
                cursor: None,
            },
            acp_fixture_settings(vec!["--with-list", "--no-resume"]),
        )
        .await
        .expect_err("ACP peer without loadSession or resume must return Unsupported");
    assert_eq!(no_restore, NativeSessionOpError::Unsupported);
}

#[tokio::test]
async fn acp_lists_sessions_and_replays_history_when_capabilities_are_advertised() {
    let temp = tempfile::tempdir().unwrap();
    let adapter = AcpAdapter::generic();
    let settings = acp_fixture_settings(vec!["--with-list"]);

    let page = adapter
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
    assert_eq!(page.sessions.len(), 1);
    assert_eq!(page.sessions[0].native_session, "acp-native-1");
    assert_eq!(
        page.sessions[0].title.as_deref(),
        Some("ACP Architecture Review")
    );
    assert_eq!(page.next_cursor.as_deref(), Some("acp-page-2"));

    let history = adapter
        .read_native_session_history(
            "acp-native-1".into(),
            Some(temp.path().to_path_buf()),
            settings,
        )
        .await
        .unwrap();
    assert_eq!(history.turns.len(), 1);
    assert_eq!(history.turns[0].prompt, "Explain ACP replay");
    assert_eq!(
        history.turns[0].response,
        "ACP replays prior turns via session/update."
    );
    assert_eq!(history.turns[0].tool_summaries.len(), 1);
    assert_eq!(history.turns[0].tool_summaries[0].title, "Read spec.md");
}
