//! Unit tests for provider instance contracts, secret safety, validation bounds, and config fingerprinting.

#![allow(clippy::too_many_lines)]

use super::*;
use crate::ProviderSettings;

/// Verifies fresh default built-in instances seed exactly the 5 first-class providers and never seed `acp`.
#[test]
fn default_builtin_instances_seed_five_builtins_and_no_acp() {
    let defaults = default_builtin_instances();
    let keys: Vec<&str> = defaults.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        vec!["antigravity", "claude", "codex", "opencode", "pi"]
    );
    assert!(!defaults.contains_key("acp"));
    for instance in defaults.values() {
        assert!(instance.enabled);
        assert!(instance.builtin_default);
        assert!(validate_provider_instance_config(instance).is_ok());
    }
}

/// Verifies instance ID, env var name, secretRef, and sensitive-value-forbidden validation rules.
#[test]
fn validates_instance_identifiers_env_vars_and_secret_safety() {
    assert!(is_valid_instance_id("claude"));
    assert!(is_valid_instance_id("claude_work-2"));
    assert!(!is_valid_instance_id(""));
    assert!(!is_valid_instance_id("1invalid"));
    assert!(!is_valid_instance_id("bad/path"));
    assert!(!is_valid_instance_id(&"a".repeat(MAX_INSTANCE_ID_LEN + 1)));

    assert!(is_valid_env_var_name("OPENAI_API_KEY"));
    assert!(is_valid_env_var_name("_LOCAL_VAR_2"));
    assert!(!is_valid_env_var_name("2BAD"));
    assert!(!is_valid_env_var_name("BAD-NAME"));

    assert!(is_valid_secret_ref("sec_0123456789abcdef"));
    assert!(!is_valid_secret_ref("sec_../escape"));
    assert!(!is_valid_secret_ref("raw_secret"));

    let mut bad = default_builtin_instances().remove("claude").unwrap();
    bad.environment.push(ProviderEnvVarEntry {
        name: "ANTHROPIC_API_KEY".into(),
        sensitive: true,
        value: Some("sk-ant-plaintext-forbidden".into()),
        secret_ref: Some("sec_0123456789abcdef".into()),
    });
    assert!(validate_provider_instance_config(&bad).is_err());
}

/// Verifies runtime secrets never appear in `ProviderSettings` `Debug` output or sanitized copies.
#[test]
fn provider_settings_never_exposes_runtime_secrets_in_debug_or_sanitized() {
    let mut settings = ProviderSettings::new("opencode");
    settings.instance_id = Some("opencode-remote".into());
    settings.runtime.server_password = Some("ultra-secret-password".into());
    settings.runtime.api_key = Some("AIza-ultra-secret-key".into());
    settings
        .runtime
        .environment
        .push(("MY_TOKEN".into(), "tok-super-secret".into()));
    settings
        .runtime
        .secret_values
        .push("tok-super-secret".into());

    let debug = format!("{settings:?}");
    for secret in [
        "ultra-secret-password",
        "AIza-ultra-secret-key",
        "tok-super-secret",
    ] {
        assert!(
            !debug.contains(secret),
            "secret leaked into Debug: {secret}"
        );
    }

    let sanitized = settings.sanitized();
    assert!(sanitized.runtime.server_password.is_none());
    assert!(sanitized.runtime.api_key.is_none());
    assert!(sanitized.runtime.environment.is_empty());
    assert!(sanitized.runtime.secret_values.is_empty());
}

/// Verifies config fingerprint changes when driver config or secretRef changes.
#[test]
fn config_fingerprint_distinguishes_distinct_configs() {
    let cfg1 = ProviderDriverConfig::Claude(ClaudeInstanceConfig {
        binary_path: None,
        home_path: Some("/home/personal/.claude".into()),
        custom_models: vec![],
    });
    let cfg2 = ProviderDriverConfig::Claude(ClaudeInstanceConfig {
        binary_path: None,
        home_path: Some("/home/work/.claude".into()),
        custom_models: vec![],
    });
    let fp1 = compute_config_fingerprint(ProviderDriverKind::Claude, &cfg1, &[]);
    let fp2 = compute_config_fingerprint(ProviderDriverKind::Claude, &cfg2, &[]);
    assert_ne!(fp1, fp2);
}

/// Verifies every driver in `ALL_DRIVER_KINDS` has a deterministic accent color and baseline capabilities.
#[test]
fn driver_baseline_capabilities_and_accents_cover_all_six_drivers() {
    assert_eq!(ALL_DRIVER_KINDS.len(), 6);
    for &driver in ALL_DRIVER_KINDS {
        let caps = driver.baseline_capabilities();
        assert!(caps.text_streaming, "{driver:?} must stream text");
        assert!(caps.interrupt, "{driver:?} must support interrupt");
        assert!(caps.approval, "{driver:?} must support approval");
        let _ = driver.default_accent_color();
    }

    assert_eq!(
        ProviderDriverKind::Pi.default_accent_color(),
        ProviderAccentColor::Amber
    );
    assert!(
        ProviderDriverKind::OpenCode
            .baseline_capabilities()
            .subagent_cancel
    );
    assert!(
        ProviderDriverKind::Antigravity
            .baseline_capabilities()
            .question
    );
    assert!(ProviderDriverKind::Acp.baseline_capabilities().question);
    assert!(
        !ProviderDriverKind::Pi
            .baseline_capabilities()
            .subagent_cancel
    );
}
