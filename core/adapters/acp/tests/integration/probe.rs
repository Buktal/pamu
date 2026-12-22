//! Probe integration tests for the Generic ACP (`acp`) local-command flavor.
//! Verifies local commands negotiate real capabilities during `initialize` without faking unsupported features
//! and handle user-configured local vs official `registry` sources cleanly.

use std::path::Path;

use pamu_adapter_acp::AcpAdapter;
use pamu_provider_api::{
    AcpInstanceConfig, AcpSourceKind, ProviderAdapter, ProviderDriverConfig, ProviderLaunchSpec,
    ProviderStatus, ResolvedProviderLaunch,
};

/// Verifies generic ACP `local` probing negotiates exact capabilities from `initialize` per instance args
/// and rejects unconfigured `registry` source cleanly.
#[tokio::test]
async fn probes_generic_acp_local_command_with_honest_negotiated_capabilities() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let adapter = AcpAdapter::generic();

    // Minimal peer: no resume, no image.
    let minimal_status = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-minimal".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Local,
                command_path: Some(fixture.to_string_lossy().into_owned()),
                command_args: vec!["--no-resume".into()],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match minimal_status {
        ProviderStatus::Available {
            version,
            capabilities: Some(caps),
            ..
        } => {
            assert_eq!(version, "1.0.0");
            assert!(caps.text_streaming);
            assert!(caps.interrupt);
            assert!(caps.approval);
            assert!(!caps.resume, "minimal peer must not claim resume");
            assert!(
                !caps.image_inline,
                "minimal peer must not claim image_inline"
            );
            assert!(!caps.tool_progress, "baseline must not fake tool_progress");
            assert!(!caps.model_catalog);
            assert!(!caps.slash_commands);
        }
        other => panic!("expected Available with minimal capabilities, got {other:?}"),
    }

    // Rich peer: resume + image enabled via literal args.
    let rich_status = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-rich".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Local,
                command_path: Some(fixture.to_string_lossy().into_owned()),
                command_args: vec!["--image-cap".into()],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    match rich_status {
        ProviderStatus::Available {
            capabilities: Some(caps),
            ..
        } => {
            assert!(caps.resume);
            assert!(caps.image_inline);
            assert!(caps.max_inline_attachment_bytes.is_some());
        }
        other => panic!("expected Available with rich capabilities, got {other:?}"),
    }

    // Registry source without a registry launch payload is rejected cleanly.
    let registry_status = adapter
        .probe(ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "acp".into(),
            instance_id: Some("acp-reg".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Registry,
                agent_id: Some("some-registry-agent".into()),
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        }))
        .await;
    assert!(matches!(
        registry_status,
        ProviderStatus::Unavailable { .. }
    ));
}
