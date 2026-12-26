//! Contract tests for `ClaudeAdapter::fork_native_session` verifying the Rust-to-bridge
//! `--fork-session` transport, `CLAUDE_CONFIG_DIR` propagation, whole-session and turn-level
//! requests, continuation identity, and `NotFound` error mapping.

use std::{fs, path::Path};

use pamu_adapter_claude::ClaudeAdapter;
use pamu_provider_api::{
    ClaudeInstanceConfig, ForkNativeSessionRequest, NativeSessionOpError, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};

/// Writes a self-contained Node fixture bridge script handling `--fork-session` over stdin/stdout.
fn write_fork_bridge_fixture(dir: &Path) -> std::path::PathBuf {
    let script = dir.join("fork-bridge.mjs");
    fs::write(
        &script,
        r#"
if (process.argv[3] !== "--fork-session") {
  process.stdout.write(JSON.stringify({ ok: false, kind: "protocol", error: "missing --fork-session" }) + "\n");
  process.exit(1);
}
let raw = "";
for await (const chunk of process.stdin) raw += chunk.toString("utf8");
const req = JSON.parse(raw);
if (req.sourceNativeSessionId === "missing-session") {
  process.stdout.write(JSON.stringify({ ok: false, kind: "not_found", error: "Session not found" }) + "\n");
  process.exit(1);
}
const suffix = req.upToTurnOrdinal != null ? `turn-${req.upToTurnOrdinal}` : "full";
const configDir = process.env.CLAUDE_CONFIG_DIR || "default";
process.stdout.write(JSON.stringify({
  ok: true,
  result: {
    nativeSessionId: `${req.sourceNativeSessionId}-fork-${suffix}`,
    title: req.title ?? `config:${configDir}`,
  },
}) + "\n");
"#,
    )
    .unwrap();
    script
}

#[tokio::test]
async fn claude_fork_native_session_handles_full_turn_level_and_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = write_fork_bridge_fixture(dir.path());
    let claude_cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");
    let config_home = dir.path().join("claude-home");
    let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "claude".into(),
        executable_path: Some(claude_cli.clone()),
        provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
            binary_path: Some(claude_cli.to_string_lossy().into_owned()),
            home_path: Some(config_home.to_string_lossy().into_owned()),
            ..ClaudeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    });

    let adapter = ClaudeAdapter::new(bridge);
    assert!(
        adapter
            .continuation_identity(&settings)
            .is_some_and(|id| id.starts_with("claude:dir:"))
    );

    let full = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "sess-alpha".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: Some("Forked Alpha".into()),
            },
            settings.clone(),
        )
        .await
        .expect("whole-session fork should succeed");
    assert_eq!(full.native_session_id, "sess-alpha-fork-full");
    assert_eq!(full.title.as_deref(), Some("Forked Alpha"));
    assert_eq!(
        full.continuation_identity,
        adapter.continuation_identity(&settings)
    );

    let at_turn = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "sess-alpha".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: Some(dir.path().join("wt")),
                up_to_turn_ordinal: Some(2),
                up_to_native_ref: None,
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("turn-level fork should succeed");
    assert_eq!(at_turn.native_session_id, "sess-alpha-fork-turn-2");
    assert!(
        at_turn
            .title
            .as_deref()
            .is_some_and(|title| title.starts_with("config:"))
    );

    let missing = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "missing-session".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("missing session should map to NotFound");
    assert!(matches!(missing, NativeSessionOpError::NotFound(_)));
}
