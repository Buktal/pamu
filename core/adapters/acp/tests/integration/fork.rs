//! Contract tests for `AcpAdapter::fork_native_session`:
//! - honestly rejects with `Unsupported` when peer does not advertise `sessionCapabilities.fork`
//! - invokes `session/fork` (`ForkSessionRequest`) when advertised and returns a distinct session ID
//! - honestly rejects turn-level fork requests (`up_to_turn_ordinal`) as `Unsupported`

use std::path::Path;

use pamu_adapter_acp::AcpAdapter;
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, ForkNativeSessionRequest, NativeSessionOpError,
    ProviderAdapter, ProviderDriverConfig, ProviderSettings, ResolvedRuntimeContext,
};

/// Builds generic local ACP settings pointing at `tests/fixtures/acp.js` with optional extra flags.
fn acp_fixture_settings(extra_args: Vec<&str>) -> ProviderSettings {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    ProviderSettings {
        provider: "acp".into(),
        instance_id: Some("acp-fork-test".into()),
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
async fn acp_fork_honestly_rejects_when_capability_is_not_advertised() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = AcpAdapter::generic();
    let settings = acp_fixture_settings(vec![]);

    let err = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session: "acp-sess-1".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("ACP peer without sessionCapabilities.fork must return Unsupported");
    assert_eq!(err, NativeSessionOpError::Unsupported);
}

#[tokio::test]
async fn acp_fork_succeeds_for_whole_session_when_advertised_and_rejects_turn_level() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = AcpAdapter::generic();
    let settings = acp_fixture_settings(vec!["--with-fork"]);

    let forked = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session: "acp-sess-1".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: Some("ACP Branch".into()),
            },
            settings.clone(),
        )
        .await
        .expect("ACP peer advertising sessionCapabilities.fork should succeed");
    assert_eq!(forked.native_session, "acp-sess-1-forked");
    assert_eq!(forked.title.as_deref(), Some("ACP Branch"));

    let turn_err = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session: "acp-sess-1".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: Some(1),
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("ACP turn-level fork must honestly return Unsupported");
    assert_eq!(turn_err, NativeSessionOpError::Unsupported);
}
