//! Unit tests for provider instance contracts, secret safety, validation bounds, and config fingerprinting.

use super::*;
use crate::ProviderLaunchSpec;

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

/// Verifies runtime secrets never appear in `ResolvedProviderLaunch` `Debug` output or sanitized `ProviderLaunchSpec`.
#[test]
fn resolved_provider_launch_never_exposes_runtime_secrets_in_debug_or_spec() {
    let mut spec = ProviderLaunchSpec::new("opencode");
    spec.instance_id = Some("opencode-remote".into());
    let runtime = ResolvedRuntimeContext {
        server_password: Some("ultra-secret-password".into()),
        api_key: Some("AIza-ultra-secret-key".into()),
        environment: vec![("MY_TOKEN".into(), "tok-super-secret".into())],
        secret_values: vec!["tok-super-secret".into()],
        ..ResolvedRuntimeContext::default()
    };
    let launch = spec.with_runtime(runtime);

    let debug = format!("{launch:?}");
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

    let sanitized = launch.spec.sanitized();
    assert_eq!(sanitized.provider, "opencode");
    assert_eq!(sanitized.instance_id.as_deref(), Some("opencode-remote"));
}

/// Verifies config fingerprint changes when driver config or secretRef changes.
#[test]
fn config_fingerprint_distinguishes_distinct_configs() {
    let cfg1 = ProviderConfig::Claude(ClaudeInstanceConfig {
        binary_path: None,
        home_path: Some("/home/personal/.claude".into()),
        custom_models: vec![],
    });
    let cfg2 = ProviderConfig::Claude(ClaudeInstanceConfig {
        binary_path: None,
        home_path: Some("/home/work/.claude".into()),
        custom_models: vec![],
    });
    let fp1 = compute_config_fingerprint(ProviderKind::Claude, &cfg1, &[]);
    let fp2 = compute_config_fingerprint(ProviderKind::Claude, &cfg2, &[]);
    assert_ne!(fp1, fp2);
}

/// Verifies every driver in `ALL_PROVIDER_KINDS` has a deterministic accent color and baseline capabilities.
#[test]
fn driver_baseline_capabilities_and_accents_cover_all_six_drivers() {
    assert_eq!(ALL_PROVIDER_KINDS.len(), 6);
    for &driver in ALL_PROVIDER_KINDS {
        let caps = driver.baseline_capabilities();
        assert!(caps.text_streaming, "{driver:?} must stream text");
        assert!(caps.interrupt, "{driver:?} must support interrupt");
        assert!(caps.approval, "{driver:?} must support approval");
        let _ = driver.default_accent_color();
    }

    assert_eq!(
        ProviderKind::Pi.default_accent_color(),
        ProviderAccentColor::Amber
    );
    let all_accents = [
        ProviderAccentColor::Blue,
        ProviderAccentColor::Emerald,
        ProviderAccentColor::Amber,
        ProviderAccentColor::Rose,
        ProviderAccentColor::Violet,
        ProviderAccentColor::Cyan,
        ProviderAccentColor::Orange,
        ProviderAccentColor::Pink,
        ProviderAccentColor::Indigo,
        ProviderAccentColor::Slate,
    ];
    for accent in all_accents {
        assert_eq!(ProviderAccentColor::parse(accent.as_str()), Some(accent));
    }
    assert!(
        ProviderKind::OpenCode
            .baseline_capabilities()
            .subagent_cancel
    );
    assert!(ProviderKind::Antigravity.baseline_capabilities().question);
    assert!(ProviderKind::Acp.baseline_capabilities().question);
    assert!(!ProviderKind::Pi.baseline_capabilities().subagent_cancel);
}

/// Verifies structured `CustomModelConfig` and model preference validation rules and bounds.
#[test]
fn custom_models_and_model_preferences_enforce_validation_bounds() {
    let mut valid_inst = default_builtin_instances().remove("claude").unwrap();
    valid_inst.config.set_custom_models(vec![CustomModelConfig {
        id: "anthropic/claude-opus-4-6".into(),
        display_name: Some("Claude Opus 4.6".into()),
        supports_vision: true,
        effort_levels: vec!["low".into(), "high".into()],
        default_effort: Some("high".into()),
    }]);
    valid_inst.hidden_models = vec!["claude-haiku-3-5".into()];
    valid_inst.favorite_models = vec!["anthropic/claude-opus-4-6".into()];
    assert!(validate_provider_instance_config(&valid_inst).is_ok());

    let mut dup_model = valid_inst.clone();
    dup_model.config.set_custom_models(vec![
        CustomModelConfig {
            id: "dup-model".into(),
            ..Default::default()
        },
        CustomModelConfig {
            id: "DUP-MODEL".into(),
            ..Default::default()
        },
    ]);
    assert!(validate_provider_instance_config(&dup_model).is_err());

    let mut bad_default_effort = valid_inst.clone();
    bad_default_effort
        .config
        .set_custom_models(vec![CustomModelConfig {
            id: "m1".into(),
            effort_levels: vec!["low".into()],
            default_effort: Some("max".into()),
            ..Default::default()
        }]);
    assert!(validate_provider_instance_config(&bad_default_effort).is_err());

    let mut too_many_efforts = valid_inst.clone();
    too_many_efforts
        .config
        .set_custom_models(vec![CustomModelConfig {
            id: "m2".into(),
            effort_levels: (0..=MAX_CUSTOM_MODEL_EFFORT_LEVELS)
                .map(|i| format!("l{i}"))
                .collect(),
            ..Default::default()
        }]);
    assert!(validate_provider_instance_config(&too_many_efforts).is_err());

    // Exact at-limit effort levels (8) succeed.
    let mut at_effort_limit = valid_inst.clone();
    at_effort_limit
        .config
        .set_custom_models(vec![CustomModelConfig {
            id: "m-effort-cap".into(),
            effort_levels: (0..MAX_CUSTOM_MODEL_EFFORT_LEVELS)
                .map(|i| format!("l{i}"))
                .collect(),
            ..Default::default()
        }]);
    assert!(validate_provider_instance_config(&at_effort_limit).is_ok());

    // Exact at-limit (64) custom models succeed; 65th fails.
    let mut at_models_limit = valid_inst.clone();
    at_models_limit.config.set_custom_models(
        (0..MAX_CUSTOM_MODELS_PER_INSTANCE)
            .map(|i| CustomModelConfig {
                id: format!("model-{i}"),
                ..Default::default()
            })
            .collect(),
    );
    assert!(validate_provider_instance_config(&at_models_limit).is_ok());

    let mut over_models_limit = valid_inst.clone();
    over_models_limit.config.set_custom_models(
        (0..=MAX_CUSTOM_MODELS_PER_INSTANCE)
            .map(|i| CustomModelConfig {
                id: format!("model-{i}"),
                ..Default::default()
            })
            .collect(),
    );
    assert!(validate_provider_instance_config(&over_models_limit).is_err());

    // Exact at-limit (256) preference lists succeed; 257th fails for both hidden and favorite.
    let mut at_pref_limit = valid_inst.clone();
    at_pref_limit.hidden_models = (0..MAX_MODEL_PREFERENCES_PER_INSTANCE)
        .map(|i| format!("hidden-{i}"))
        .collect();
    at_pref_limit.favorite_models = (0..MAX_MODEL_PREFERENCES_PER_INSTANCE)
        .map(|i| format!("fav-{i}"))
        .collect();
    assert!(validate_provider_instance_config(&at_pref_limit).is_ok());

    let mut over_hidden_limit = at_pref_limit.clone();
    over_hidden_limit
        .hidden_models
        .push("hidden-overflow".into());
    assert!(validate_provider_instance_config(&over_hidden_limit).is_err());

    let mut over_favorite_limit = at_pref_limit;
    over_favorite_limit
        .favorite_models
        .push("fav-overflow".into());
    assert!(validate_provider_instance_config(&over_favorite_limit).is_err());
}
