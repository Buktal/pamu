//! OpenCode 2.x connection rules, capabilities contract, and settings normalization tests.

use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_provider_api::{
    OpenCodeInstanceConfig, ProviderAdapter, ProviderDriverConfig, ProviderLaunchSpec,
    WorkspaceBinding,
};

/// Builds minimal OpenCode `ProviderLaunchSpec` with an optional top-level `server_url`.
fn settings(url: Option<&str>) -> ProviderLaunchSpec {
    ProviderLaunchSpec {
        provider: "opencode".into(),
        executable_path: None,
        server_url: url.map(Into::into),
        ..ProviderLaunchSpec::default()
    }
}

/// Verifies URL normalization, invalid URL rejection, `driver_config` precedence, and workspace binding.
#[test]
fn normalizes_and_rejects_server_urls() {
    let adapter = OpenCodeAdapter::default();
    let ok = adapter
        .normalize_settings(settings(Some(" http://127.0.0.1:4096 ")))
        .unwrap();
    assert_eq!(ok.server_url.as_deref(), Some("http://127.0.0.1:4096/"));
    assert_eq!(
        adapter.workspace_binding(&ok),
        WorkspaceBinding::Remote,
        "remote server URL must use Remote workspace binding"
    );

    let from_driver = adapter
        .normalize_settings(ProviderLaunchSpec {
            provider: "opencode".into(),
            driver_config: Some(ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some(" https://opencode.example.com:8443/prefix ".into()),
                server_password_secret_ref: None,
                custom_models: Vec::new(),
            })),
            ..ProviderLaunchSpec::default()
        })
        .unwrap();
    assert_eq!(
        from_driver.server_url.as_deref(),
        Some("https://opencode.example.com:8443/prefix")
    );
    assert_eq!(
        adapter.workspace_binding(&from_driver),
        WorkspaceBinding::Remote
    );

    let empty = adapter.normalize_settings(settings(Some("  "))).unwrap();
    assert_eq!(empty.server_url, None);
    assert_eq!(adapter.workspace_binding(&empty), WorkspaceBinding::Local);

    for invalid in [
        "ftp://127.0.0.1",
        "http://user:pass@127.0.0.1",
        "http://127.0.0.1/?x=1",
        "http://127.0.0.1/#frag",
        "http://",
        "not a url",
    ] {
        assert!(
            adapter.normalize_settings(settings(Some(invalid))).is_err(),
            "should reject invalid server URL: {invalid}"
        );
    }
}

/// Verifies `OpenCodeAdapter` advertises the complete OpenCode 2.x capability baseline.
#[test]
fn declares_full_opencode_v2_capabilities() {
    let adapter = OpenCodeAdapter::default();
    let desc = adapter.description();
    assert_eq!(desc.id, "opencode");
    assert!(desc.supports_server_url);
    assert!(desc.capabilities.text_streaming);
    assert!(desc.capabilities.tool_progress);
    assert!(desc.capabilities.interrupt);
    assert!(desc.capabilities.approval);
    assert!(desc.capabilities.question);
    assert!(desc.capabilities.resume);
    assert!(desc.capabilities.image_inline);
    assert!(!desc.capabilities.pdf_inline);
    assert_eq!(
        desc.capabilities.max_inline_attachment_bytes,
        Some(10 * 1024 * 1024)
    );
    assert_eq!(
        desc.capabilities.max_inline_total_bytes,
        Some(20 * 1024 * 1024)
    );
    assert!(desc.capabilities.model_catalog);
    assert!(desc.capabilities.slash_commands);
    assert!(desc.capabilities.hot_switch_model);
    assert!(desc.capabilities.hot_switch_permission);
}
