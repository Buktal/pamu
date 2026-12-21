//! Unit tests for Pi lightweight read-only subagent card lifecycle translation.

#![allow(clippy::too_many_lines)]

use pamu_provider_api::{ProviderEvent, SubagentStatus};
use serde_json::json;
use uuid::Uuid;

use crate::turn::Turn;

/// Verifies Pi `subagent` tool events emit lightweight `SubagentLifecycle` (`has_detailed_stream = false`).
#[test]
fn maps_pi_subagent_tool_events_to_lightweight_card_lifecycle() {
    let turn_id = Uuid::new_v4();
    let mut turn = Turn::new(turn_id, "p-1".into(), false);

    let started = turn.handle_tool_start(&json!({
        "toolCallId": "pi-sub-1",
        "toolName": "subagent",
        "args": {
            "agent": "planner",
            "task": "Outline migration plan"
        }
    }));
    assert!(started.iter().any(|ev| matches!(
        ev,
        ProviderEvent::SubagentLifecycle { update, .. }
            if update.native_subagent_id == "pi-sub-1"
                && update.name == "planner"
                && !update.has_detailed_stream
                && !update.can_cancel
                && update.status == SubagentStatus::Running
    )));

    let updated = turn.handle_tool_update(&json!({
        "toolCallId": "pi-sub-1",
        "toolName": "subagent",
        "args": { "agent": "planner", "task": "Outline migration plan" },
        "partialResult": { "content": [{ "type": "text", "text": "Reviewing modules" }] }
    }));
    assert!(updated.iter().any(|ev| matches!(
        ev,
        ProviderEvent::SubagentLifecycle { update, .. }
            if update.current_step_summary.as_deref() == Some("Reviewing modules")
    )));

    let ended = turn.handle_tool_end(&json!({
        "toolCallId": "pi-sub-1",
        "toolName": "subagent",
        "args": { "agent": "planner", "task": "Outline migration plan" },
        "isError": false,
        "result": { "content": [{ "type": "text", "text": "Plan ready" }] }
    }));
    assert!(ended.iter().any(|ev| matches!(
        ev,
        ProviderEvent::SubagentLifecycle { update, .. }
            if update.status == SubagentStatus::Completed && !update.has_detailed_stream
    )));
}

/// Verifies Pi injects `--no-extensions` before Pamu's own `--extension <approval>` on untrusted
/// workspaces and omits `--no-extensions` once trusted.
#[test]
fn injects_no_extensions_for_untrusted_workspace_while_keeping_pamu_approval_extension() {
    use std::path::Path;

    let ext = Path::new("/tmp/pamu-pi-approval.js");
    let untrusted_args = crate::build_pi_connect_args(None, &["--verbose".into()], ext, false);
    let no_ext_pos = untrusted_args
        .iter()
        .position(|a| a == "--no-extensions")
        .expect("untrusted Pi launch must pass --no-extensions");
    let pamu_ext_pos = untrusted_args
        .iter()
        .position(|a| a == "--extension")
        .expect("Pi launch must retain Pamu approval --extension");
    assert!(
        no_ext_pos < pamu_ext_pos,
        "--no-extensions must precede Pamu's own --extension flag"
    );

    let trusted_args = crate::build_pi_connect_args(None, &["--verbose".into()], ext, true);
    assert!(!trusted_args.iter().any(|a| a == "--no-extensions"));
    assert!(trusted_args.iter().any(|a| a == "--extension"));
}

#[test]
fn pi_message_usage_extracts_disjoint_buckets_ignores_zero_cost_and_parses_rate_limit() {
    use serde_json::json;

    let msg = json!({
        "model": "anthropic/claude-sonnet-4",
        "usage": {
            "input": 900,
            "output": 350,
            "cacheRead": 2000,
            "cacheWrite": 150,
            "reasoning": 80,
            "cost": { "total": 0.031 }
        }
    });
    let report = crate::events::parse_pi_message_usage(&msg).expect("pi usage");
    assert_eq!(
        report.model_id.as_deref(),
        Some("anthropic/claude-sonnet-4")
    );
    assert_eq!(report.input_tokens, 900);
    assert_eq!(report.output_tokens, 350);
    assert_eq!(report.cache_read_tokens, 2000);
    assert_eq!(report.cache_write_tokens, 150);
    assert_eq!(report.reasoning_tokens, 80);
    assert_eq!(report.provider_reported_cost_usd, Some(0.031));

    let msg_zero = json!({
        "model": "ollama/qwen3",
        "usage": { "input": 400, "output": 100, "cost": { "total": 0.0 } }
    });
    let report_zero = crate::events::parse_pi_message_usage(&msg_zero).expect("pi zero cost");
    assert_eq!(report_zero.provider_reported_cost_usd, None);

    let failure = crate::events::build_pi_failure(
        Some("rate_limit_exceeded".into()),
        "429 Too Many Requests; retry-after: 30",
        None,
    );
    assert_eq!(
        failure.category,
        pamu_provider_api::FailureCategory::RateLimit
    );
    assert_eq!(failure.retry_after_ms, Some(30_000));
}

#[test]
fn pi_auth_probe_detects_cli_api_key_instance_env_and_agent_auth_json() {
    use pamu_provider_api::{ProviderAuthStatus, ProviderSettings};

    let settings = ProviderSettings::new("pi");
    assert_eq!(
        crate::launch_args::inspect_local_auth(
            &settings,
            &["--api-key".into(), "sk-cli-override".into()],
        ),
        ProviderAuthStatus::Authenticated {
            label: Some("API Key (--api-key)".into()),
            account: None,
        }
    );

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("auth.json"),
        r#"{"anthropic":{"type":"api_key","key":"sk-ant"}}"#,
    )
    .unwrap();
    let mut with_agent_dir = ProviderSettings::new("pi");
    with_agent_dir.runtime.environment = vec![(
        "PI_CODING_AGENT_DIR".into(),
        dir.path().to_string_lossy().into_owned(),
    )];
    assert_eq!(
        crate::launch_args::inspect_local_auth(&with_agent_dir, &[]),
        ProviderAuthStatus::Authenticated {
            label: Some("anthropic".into()),
            account: None,
        }
    );

    let mut with_env_key = ProviderSettings::new("pi");
    with_env_key.runtime.environment = vec![("OPENAI_API_KEY".into(), "sk-openai".into())];
    assert_eq!(
        crate::launch_args::inspect_local_auth(&with_env_key, &[]),
        ProviderAuthStatus::Authenticated {
            label: Some("API Key (OPENAI_API_KEY)".into()),
            account: None,
        }
    );
}

#[test]
fn pi_respects_binary_path_precedence_bounds_history_and_normalizes_thinking() {
    use std::io::Write;

    use pamu_adapter_support::reasoning::normalize_reasoning_effort;
    use pamu_provider_api::{PiInstanceConfig, ProviderDriverConfig, ProviderSettings};

    let dir = tempfile::tempdir().unwrap();
    let cfg_bin = dir.path().join("pi-configured.exe");
    let top_bin = dir.path().join("pi-fallback.exe");
    std::fs::write(&cfg_bin, "echo configured").unwrap();
    std::fs::write(&top_bin, "echo fallback").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cfg_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&top_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let settings = ProviderSettings {
        provider: "pi".into(),
        executable_path: Some(top_bin),
        driver_config: Some(ProviderDriverConfig::Pi(PiInstanceConfig {
            binary_path: Some(cfg_bin.to_string_lossy().into_owned()),
            ..PiInstanceConfig::default()
        })),
        ..ProviderSettings::default()
    };
    let resolved = crate::locate(&settings).expect("configured binary_path should resolve");
    assert_eq!(resolved, cfg_bin);

    assert_eq!(
        normalize_reasoning_effort(Some("none")).as_deref(),
        Some("off")
    );
    assert_eq!(
        crate::catalog::resolve_thinking_reset_target(None, Some("high")).as_deref(),
        Some("off")
    );
    assert_eq!(
        crate::catalog::resolve_thinking_reset_target(Some("medium"), Some("high")).as_deref(),
        Some("medium")
    );
    assert_eq!(
        crate::catalog::resolve_thinking_reset_target(Some("high"), Some("high")),
        None
    );

    let history_path = dir.path().join("oversized.jsonl");
    let mut writer = std::io::BufWriter::new(std::fs::File::create(&history_path).unwrap());
    writeln!(writer, r#"{{"type":"session","cwd":"/ws","title":"Big"}}"#).unwrap();
    let total_message_lines = crate::sessions::MAX_PI_HISTORY_LINES + 50;
    for i in 0..total_message_lines {
        writeln!(
            writer,
            r#"{{"type":"message","id":"m{i}","message":{{"role":"user","content":"line"}}}}"#
        )
        .unwrap();
    }
    writer.flush().unwrap();

    let parsed = crate::sessions::read_pi_tree_records(
        &history_path,
        std::time::Instant::now() + std::time::Duration::from_secs(5),
    )
    .unwrap();
    assert_eq!(
        parsed.records.len(),
        crate::sessions::MAX_PI_HISTORY_LINES - 1
    );
    assert!(parsed.truncated);

    // Oversized text field + base64 image block are capped per-field cleanly and flagged truncated.
    let huge_path = dir.path().join("huge-field.jsonl");
    let huge_text = "x".repeat(crate::sessions::MAX_PI_FIELD_BYTES + 2_000);
    let huge_line = serde_json::json!({
        "type": "message",
        "id": "m0",
        "message": {
            "role": "user",
            "content": [
                { "type": "text", "text": huge_text },
                { "type": "image", "data": "base64...", "mimeType": "image/png" }
            ]
        }
    });
    std::fs::write(&huge_path, format!("{huge_line}\n")).unwrap();
    let history = crate::sessions::parse_pi_tree_jsonl_history(
        &huge_path,
        "huge",
        std::time::Instant::now() + std::time::Duration::from_secs(5),
    )
    .unwrap();
    assert!(history.truncated);
    assert_eq!(history.turns.len(), 1);
    assert_eq!(
        history.turns[0].prompt.len(),
        crate::sessions::MAX_PI_FIELD_BYTES
    );

    // Already-expired deadline triggers Timeout immediately.
    let timed_out = crate::sessions::read_pi_tree_records(
        &huge_path,
        std::time::Instant::now() - std::time::Duration::from_secs(1),
    );
    assert!(matches!(
        timed_out,
        Err(pamu_provider_api::NativeSessionOpError::Timeout(_))
    ));
}

/// Verifies `resolve_launch_args` splits shell-quoted tokens via `shlex`, normalizes `--flag=value`
/// pairs, and rejects reserved flags, unpaired `--provider`, and unmatched quotes.
#[test]
fn resolve_launch_args_splits_quoted_tokens_and_rejects_reserved_or_unmatched() {
    let args = crate::launch_args::resolve_launch_args(
        r#"--system-prompt="Follow repo rules" --thinking=high --provider anthropic --model 'anthropic/claude sonnet'"#,
    )
    .expect("valid quoted Pi launch args must parse cleanly");
    assert_eq!(
        args,
        vec![
            "--system-prompt",
            "Follow repo rules",
            "--thinking",
            "high",
            "--provider",
            "anthropic",
            "--model",
            "anthropic/claude sonnet",
        ]
    );

    assert!(crate::launch_args::resolve_launch_args("--mode rpc").is_err());
    assert!(crate::launch_args::resolve_launch_args("-e /tmp/evil.js").is_err());
    assert!(crate::launch_args::resolve_launch_args("--provider anthropic").is_err());
    assert!(crate::launch_args::resolve_launch_args("--system-prompt \"unclosed").is_err());
}

/// Verifies `resolve_model_slug_checked` keeps exact multi-slash pairs when refreshed, rejects
/// unrefreshed multi-slash ambiguity, and preserves single-slash fallback for custom models.
#[test]
fn resolve_model_slug_checked_guards_unrefreshed_multi_slash_ids() {
    use crate::catalog::{ReportedModel, resolve_model_slug_checked};

    let reported = vec![ReportedModel {
        provider: "openrouter".into(),
        model_id: "anthropic/claude-3.7-sonnet".into(),
    }];

    // Exact match in reported models always succeeds regardless of slash count.
    assert_eq!(
        resolve_model_slug_checked("openrouter/anthropic/claude-3.7-sonnet", &reported, true)
            .unwrap(),
        ("openrouter".into(), "anthropic/claude-3.7-sonnet".into())
    );

    // Multi-slash slug not present in reported models must fail when catalog failed to refresh.
    let err = resolve_model_slug_checked("corp/proxy/google/gemini-2.5-pro", &reported, false)
        .unwrap_err();
    assert!(
        err.contains("多斜杠模型"),
        "expected unrefreshed multi-slash rejection, got: {err}"
    );

    // Single-slash custom fallback stays allowed even if refresh failed.
    assert_eq!(
        resolve_model_slug_checked("anthropic/claude-sonnet-4", &[], false).unwrap(),
        ("anthropic".into(), "claude-sonnet-4".into())
    );
}
