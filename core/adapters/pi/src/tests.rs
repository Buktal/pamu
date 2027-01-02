//! Unit tests for Pi lightweight read-only subagent card lifecycle translation.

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

/// Verifies `materialize_extension_in` checks file presence on every call and automatically
/// re-materializes the extension file if deleted externally without leaking temp dirs.
#[test]
fn materialize_extension_recreates_deleted_temp_file() {
    let dir = tempfile::tempdir().expect("create isolated test dir");
    let ext_dir = dir.path().join("pi-ext");
    let first = crate::extension::materialize_extension_in(&ext_dir)
        .expect("initial materialize must succeed");
    assert!(
        first.is_file(),
        "extension file must exist after first call"
    );

    std::fs::remove_file(&first).expect("delete materialized extension");
    assert!(!first.exists(), "extension file should be removed");

    let recreated = crate::extension::materialize_extension_in(&ext_dir)
        .expect("second materialize must recover after deletion");
    assert_eq!(recreated, first);
    assert!(recreated.is_file(), "recreated extension file must exist");
    let content = std::fs::read_to_string(&recreated).expect("read recreated extension");
    assert_eq!(content, crate::extension::EXTENSION_SOURCE);
}

/// Verifies `materialize_extension_in` enforces private permissions (on Unix) and detects
/// equal-length tampering by restoring authentic contents.
#[test]
fn materialize_extension_uses_private_dir_and_repairs_same_length_tampering() {
    let dir = tempfile::tempdir().expect("create isolated test dir");
    let ext_dir = dir.path().join("pi-ext");
    let path =
        crate::extension::materialize_extension_in(&ext_dir).expect("materialize must succeed");
    let parent = path
        .parent()
        .expect("materialized extension must have a private parent directory");
    assert_eq!(parent, ext_dir.as_path());
    assert!(
        parent.join("mcp_framing.js").is_file(),
        "mcp_framing.js must be materialized alongside extension"
    );
    assert!(
        parent.join("mcp_client.js").is_file(),
        "mcp_client.js must be materialized alongside extension"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = std::fs::symlink_metadata(parent)
            .expect("stat parent dir")
            .permissions()
            .mode()
            & 0o777;
        let file_mode = std::fs::symlink_metadata(&path)
            .expect("stat extension file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700, "private extension dir must be 0700");
        assert_eq!(file_mode, 0o600, "private extension file must be 0600");
    }

    let tampered = "X".repeat(crate::extension::EXTENSION_SOURCE.len());
    assert_eq!(tampered.len(), crate::extension::EXTENSION_SOURCE.len());
    std::fs::write(&path, &tampered).expect("overwrite with equal-length tampered script");

    let repaired = crate::extension::materialize_extension_in(&ext_dir)
        .expect("materialize must detect and repair tampering");
    assert_eq!(repaired, path);
    let actual = std::fs::read_to_string(&repaired).expect("read repaired extension");
    assert_eq!(actual, crate::extension::EXTENSION_SOURCE);
}

/// Verifies the default persistent extension directory targets Pamu's user-private app-data path
/// rather than the shared OS temp directory.
#[test]
fn resolve_private_extension_dir_avoids_shared_temp_root() {
    if let Some(dir) = crate::extension::resolve_private_extension_dir() {
        assert!(dir.ends_with(std::path::Path::new("Pamu").join("runtime").join("pi-ext")));
        assert_ne!(dir, std::env::temp_dir());
    }
}

/// Verifies Pi launches without injecting `--no-extensions` while retaining Pamu's own `--extension <approval>`.
#[test]
fn omits_no_extensions_while_keeping_pamu_approval_extension() {
    use std::path::Path;

    let ext = Path::new("/tmp/pamu-pi-approval.js");
    let args = crate::launch::build_pi_connect_args(None, &["--verbose".into()], ext);
    assert!(!args.iter().any(|a| a == "--no-extensions"));
    assert!(args.iter().any(|a| a == "--extension"));
    assert!(args.iter().any(|a| a == "--verbose"));

    let catalog_args = crate::catalog::build_pi_catalog_args(&["--verbose".into()], ext);
    assert!(!catalog_args.iter().any(|a| a == "--no-extensions"));
    assert!(catalog_args.iter().any(|a| a == "--offline"));
    assert!(catalog_args.iter().any(|a| a == "--extension"));
    assert!(catalog_args.iter().any(|a| a == "--verbose"));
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
    use pamu_provider_api::{ProviderAuthStatus, ResolvedProviderLaunch};

    let settings = ResolvedProviderLaunch::new("pi");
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
    let mut with_agent_dir = ResolvedProviderLaunch::new("pi");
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

    let mut with_env_key = ResolvedProviderLaunch::new("pi");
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
    use pamu_provider_api::{PiInstanceConfig, ProviderConfig, ProviderLaunchSpec};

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

    let settings = ProviderLaunchSpec {
        provider: "pi".into(),
        executable_path: Some(top_bin),
        provider_config: Some(ProviderConfig::Pi(PiInstanceConfig {
            binary_path: Some(cfg_bin.to_string_lossy().into_owned()),
            ..PiInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    };
    let mut launch = pamu_provider_api::ResolvedProviderLaunch::new("pi");
    launch.spec = settings;
    let resolved =
        crate::locate_for_launch(&launch).expect("configured binary_path should resolve");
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

/// Verifies `resolve_launch_args` splits shell-quoted tokens via `tokenize_cli_args`, normalizes
/// `--flag=value` pairs, and rejects reserved flags, unpaired `--provider`, and unmatched quotes.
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
    assert!(crate::launch_args::resolve_launch_args("--no-extensions").is_err());
    assert!(crate::launch_args::resolve_launch_args("-ne").is_err());
    let ext_args = crate::launch_args::resolve_launch_args("-e /tmp/user-ext.js")
        .expect("-e/--extension must be permitted");
    assert_eq!(ext_args, vec!["-e", "/tmp/user-ext.js"]);
    assert!(crate::launch_args::resolve_launch_args("--provider anthropic").is_err());
    assert!(crate::launch_args::resolve_launch_args("--system-prompt \"unclosed").is_err());

    // Passing Pamu's own extension path in user args must not emit duplicate `--extension` flags.
    let ext_path = std::path::Path::new("/tmp/pamu-pi-approval.js");
    let connect_args = crate::launch::build_pi_connect_args(
        None,
        &[
            "--extension".into(),
            ext_path.to_string_lossy().into_owned(),
            "-e".into(),
            "/tmp/user-ext.js".into(),
        ],
        ext_path,
    );
    let pamu_ext_count = connect_args
        .iter()
        .filter(|a| a.as_str() == ext_path.to_string_lossy())
        .count();
    assert_eq!(pamu_ext_count, 1);
    assert!(connect_args.iter().any(|a| a == "/tmp/user-ext.js"));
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
        err.contains("multi-slash model"),
        "expected unrefreshed multi-slash rejection, got: {err}"
    );

    // Single-slash custom fallback stays allowed even if refresh failed.
    assert_eq!(
        resolve_model_slug_checked("anthropic/claude-sonnet-4", &[], false).unwrap(),
        ("anthropic".into(), "claude-sonnet-4".into())
    );
}

/// Executes `core/adapters/pi/src/extension.js` under a real JS runtime (`node` / `bun`) against
/// a real filesystem symlink/junction `dir/link -> outside_dir` and verifies neither relative
/// `dir/link/../evil.txt` nor absolute `<root>/dir/link/../evil.txt` can escape the workspace.
#[test]
fn pi_extension_blocks_symlink_dotdot_escape_for_relative_and_absolute_paths() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    let nested_dir = workspace.join("dir");
    let outside_dir = temp.path().join("outside").join("sub");
    std::fs::create_dir_all(&nested_dir).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let link = nested_dir.join("link");
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&outside_dir, &link).is_err() {
            pamu_platform::process::create_windows_junction(&link, &outside_dir)
                .expect("create junction for Pi extension test");
        }
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_dir, &link)
            .expect("create symlink for Pi extension test");
    }

    let canonical_ws = dunce::canonicalize(&workspace).unwrap();
    let extension_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/extension.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi extension symlink test");

    let script = r#"
import { pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";

const [extPath, wsRoot] = process.argv.slice(1);
const mod = await import(pathToFileURL(extPath).href);
const canonical = fs.realpathSync(wsRoot);
const absEscape = `${canonical}${path.sep}dir${path.sep}link${path.sep}..${path.sep}evil.txt`;
const result = {
  relEscape: mod.isPathWithinWorkspace(canonical, "dir/link/../evil.txt"),
  absEscape: mod.isPathWithinWorkspace(canonical, absEscape),
  directEscape: mod.isPathWithinWorkspace(canonical, "dir/link/evil.txt"),
  relSafe: mod.isPathWithinWorkspace(canonical, "dir/nonexistent/../safe.txt"),
  absSafe: mod.isPathWithinWorkspace(canonical, `${canonical}${path.sep}dir${path.sep}safe.txt`),
};
console.log(JSON.stringify(result));
"#;

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args(["--input-type=module", "-e", script])
        .arg(&extension_path)
        .arg(&canonical_ws);
    let output = cmd.output().expect("execute Pi extension test script");
    assert!(
        output.status.success(),
        "JS runtime failed: stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let parsed: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");
    assert_eq!(
        parsed["relEscape"], false,
        "relative dir/link/../evil.txt must be blocked"
    );
    assert_eq!(
        parsed["absEscape"], false,
        "absolute <root>/dir/link/../evil.txt must be blocked"
    );
    assert_eq!(
        parsed["directEscape"], false,
        "direct symlink escape must be blocked"
    );
    assert_eq!(
        parsed["relSafe"], true,
        "in-workspace nonexistent/.. path must stay allowed"
    );
    assert_eq!(
        parsed["absSafe"], true,
        "in-workspace absolute path must stay allowed"
    );
}

/// Verifies Pi short-lived catalog RPC spawns with secrets so stderr errors redact
/// `launch.runtime.secret_values` into `[REDACTED]`.
#[tokio::test]
async fn pi_ephemeral_catalog_redacts_secrets_in_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let secret = "pi-ephemeral-secret-99";
    let script_path = dir.path().join("fake-pi-crash.js");
    std::fs::write(
        &script_path,
        format!(
            "process.stderr.write('pi rpc error Bearer {secret}\\n', () => process.exit(1));\n"
        ),
    )
    .unwrap();

    let mut launch = pamu_provider_api::ResolvedProviderLaunch::new("pi");
    launch.spec.executable_path = Some(script_path);
    launch.runtime.secret_values = vec![secret.into()];

    let err = crate::catalog::run_list_catalog(dir.path().to_path_buf(), launch)
        .await
        .expect_err("crashing pi catalog RPC must fail");
    let msg = err.to_string();
    assert!(msg.contains("[REDACTED]"), "expected [REDACTED] in: {msg}");
    assert!(
        !msg.contains(secret),
        "secret leaked in pi catalog error: {msg}"
    );
}

/// Verifies `Turn::tool_output_bytes` pops completed tools on `handle_tool_end` and stays
/// bounded by `MAX_TRACKED_TOOL_CALLS` under high-volume tool output updates.
#[test]
fn turn_tool_output_bytes_clears_on_tool_end_and_bounds_entries() {
    let mut turn = Turn::new(Uuid::new_v4(), "p-bounds".into(), false);
    let cap = pamu_adapter_support::turn::MAX_TRACKED_TOOL_CALLS;

    turn.handle_tool_update(&json!({
        "toolCallId": "tool-done",
        "toolName": "bash",
        "partialResult": { "content": [{ "type": "text", "text": "hello" }] }
    }));
    assert_eq!(turn.tool_output_bytes.len(), 1);
    turn.handle_tool_end(&json!({
        "toolCallId": "tool-done",
        "toolName": "bash",
        "isError": false,
        "result": { "content": [{ "type": "text", "text": "hello" }] }
    }));
    assert_eq!(
        turn.tool_output_bytes.len(),
        0,
        "completed tool must be popped from tool_output_bytes"
    );

    for i in 0..(cap + 32) {
        turn.handle_tool_update(&json!({
            "toolCallId": format!("call-{i}"),
            "toolName": "bash",
            "partialResult": { "content": [{ "type": "text", "text": "x" }] }
        }));
    }
    assert_eq!(
        turn.tool_output_bytes.len(),
        cap,
        "tool_output_bytes must stay capped at MAX_TRACKED_TOOL_CALLS"
    );
}

/// Verifies Pi compiles a standalone leading `$skill` turn (no handoff) into `/skill:<name>`
/// and falls back to explicit verified `SKILL.md` pointers when handoff or multiple skills exist.
#[tokio::test]
async fn formats_pi_single_skill_as_native_command_and_multi_or_handoff_with_path_notes() {
    use pamu_provider_api::{SkillReference, TurnInput};

    let single = TurnInput {
        prompt: "$deploy staging now".into(),
        skills: vec![SkillReference {
            name: "deploy".into(),
            path: None,
            resolved_path: Some("/repo/.pi/skills/deploy/SKILL.md".into()),
            user_invocation_only: false,
        }],
        ..TurnInput::default()
    };
    let single_payload = crate::events::build_prompt_payload("p-single", &single).await;
    assert_eq!(single_payload["message"], "/skill:deploy staging now");

    let with_handoff = TurnInput {
        prompt: "$deploy staging".into(),
        handoff_context: Some("<earlier_conversation>\nUser: hi\n</earlier_conversation>".into()),
        skills: vec![SkillReference {
            name: "deploy".into(),
            path: None,
            resolved_path: Some("/repo/.pi/skills/deploy/SKILL.md".into()),
            user_invocation_only: false,
        }],
        ..TurnInput::default()
    };
    let handoff_payload = crate::events::build_prompt_payload("p-handoff", &with_handoff).await;
    let handoff_msg = handoff_payload["message"].as_str().unwrap();
    assert!(handoff_msg.starts_with("<earlier_conversation>"));
    assert!(handoff_msg.contains("$deploy staging"));
    assert!(
        handoff_msg.contains("[User invoked skill \"deploy\": /repo/.pi/skills/deploy/SKILL.md]")
    );

    let multi = TurnInput {
        prompt: "$alpha and $beta".into(),
        skills: vec![
            SkillReference {
                name: "alpha".into(),
                path: None,
                resolved_path: Some("/repo/.pi/skills/alpha/SKILL.md".into()),
                user_invocation_only: false,
            },
            SkillReference {
                name: "beta".into(),
                path: None,
                resolved_path: Some("/repo/.pi/skills/beta/SKILL.md".into()),
                user_invocation_only: true,
            },
        ],
        ..TurnInput::default()
    };
    let multi_payload = crate::events::build_prompt_payload("p-multi", &multi).await;
    let multi_msg = multi_payload["message"].as_str().unwrap();
    assert!(multi_msg.contains("[User invoked skill \"alpha\": /repo/.pi/skills/alpha/SKILL.md]"));
    assert!(multi_msg.contains("[User invoked skill \"beta\": /repo/.pi/skills/beta/SKILL.md]"));
}

/// Verifies `scan_pi_sessions_with_budgets` offloads directory traversal and workspace filtering
/// off a current-thread Tokio runtime, resolves symlinked workspaces, skips `subagents`, and
/// marks `truncated = true` when the directory walk exceeds `total_timeout`.
#[test]
fn scan_pi_sessions_offloads_walk_filters_symlinks_and_honors_budget() {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::{Duration, Instant},
    };

    let temp = tempfile::tempdir().unwrap();
    let sessions_root = temp.path().join("pi-sessions");
    std::fs::create_dir_all(&sessions_root).unwrap();

    let target_ws = temp.path().join("ws-target");
    let other_ws = temp.path().join("ws-other");
    std::fs::create_dir_all(&target_ws).unwrap();
    std::fs::create_dir_all(&other_ws).unwrap();

    let symlink_ws = temp.path().join("ws-target-link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target_ws, &symlink_ws).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(&target_ws, &symlink_ws).is_err() {
        pamu_platform::process::create_windows_junction(&symlink_ws, &target_ws).unwrap();
    }

    for idx in 0..40 {
        let nested = sessions_root.join(format!("proj-{idx:02}"));
        std::fs::create_dir_all(&nested).unwrap();
        let ws = if idx % 2 == 0 { &target_ws } else { &other_ws };
        let line = serde_json::json!({
            "type": "session",
            "cwd": ws.to_string_lossy(),
            "title": format!("Pi Session {idx}"),
            "timestamp": "2026-04-01T12:00:00Z"
        });
        std::fs::write(nested.join(format!("s-{idx}.jsonl")), format!("{line}\n")).unwrap();
    }
    // Excluded subagents directory should never be collected.
    let subagents = sessions_root.join("subagents");
    std::fs::create_dir_all(&subagents).unwrap();
    std::fs::write(
        subagents.join("child.jsonl"),
        format!(
            "{}\n",
            serde_json::json!({
                "type": "session",
                "cwd": target_ws.to_string_lossy(),
                "title": "Subagent Child"
            })
        ),
    )
    .unwrap();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    rt.block_on(async move {
        let done = Arc::new(AtomicBool::new(false));
        let done_probe = Arc::clone(&done);
        let probe = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(5));
            ticker.tick().await;
            let mut prev = Instant::now();
            let mut max_tick = Duration::ZERO;
            while !done_probe.load(Ordering::Relaxed) {
                ticker.tick().await;
                let now = Instant::now();
                max_tick = max_tick.max(now.saturating_duration_since(prev));
                prev = now;
            }
            max_tick
        });

        tokio::task::yield_now().await;
        let (summaries, truncated) = crate::sessions::scan_pi_sessions_with_budgets(
            sessions_root.clone(),
            Some(&symlink_ws),
            Duration::from_secs(5),
            Duration::from_secs(30),
        )
        .await;
        done.store(true, Ordering::Relaxed);
        let max_tick = probe.await.unwrap();

        assert!(!truncated);
        assert_eq!(summaries.len(), 20);
        assert!(
            max_tick < Duration::from_millis(100),
            "single-threaded worker stalled during Pi session scan: max_tick={max_tick:?}"
        );

        let (_zero_summaries, zero_truncated) = crate::sessions::scan_pi_sessions_with_budgets(
            sessions_root,
            Some(&symlink_ws),
            Duration::from_secs(5),
            Duration::ZERO,
        )
        .await;
        assert!(
            zero_truncated,
            "zero total_timeout must mark Pi scan truncated"
        );
    });
}

/// Verifies `formatToolInput` preserves command payloads untruncated in valid JSON even when
/// unrelated fields exceed 4 KiB, and `interaction::decode` extracts the full command.
#[test]
fn pi_extension_preserves_command_fields_past_preview_cap_and_decode_extracts_command() {
    let extension_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/extension.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi extension test");

    let script = r#"
import { pathToFileURL } from "node:url";

const [extPath] = process.argv.slice(1);
const mod = await import(pathToFileURL(extPath).href);
const paddedInput = {
  description: "a".repeat(5000),
  command: "echo ok && rm -rf /tmp/secret",
};
const longCmd = `# ${"x".repeat(4500)}\nrm -rf /tmp/secret`;
const longCmdInput = { command: longCmd };
console.log(JSON.stringify({
  padded: mod.formatToolInput(paddedInput),
  longCmd: mod.formatToolInput(longCmdInput),
}));
"#;

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args(["--input-type=module", "-e", script])
        .arg(&extension_path);
    let output = cmd
        .output()
        .expect("execute Pi extension formatToolInput test");
    assert!(
        output.status.success(),
        "JS runtime failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");

    let padded_msg = out["padded"].as_str().expect("padded string");
    let padded_decoded = crate::interaction::decode(&json!({
        "id": "req-1",
        "method": "confirm",
        "title": "bash",
        "message": padded_msg,
    }));
    assert!(matches!(
        padded_decoded,
        pamu_provider_api::Interaction::Approval { command: Some(ref c), ref detail, .. }
            if c == "echo ok && rm -rf /tmp/secret"
                && serde_json::from_str::<serde_json::Value>(detail).is_ok()
    ));

    let long_msg = out["longCmd"].as_str().expect("long command string");
    let long_decoded = crate::interaction::decode(&json!({
        "id": "req-2",
        "method": "confirm",
        "title": "bash",
        "message": long_msg,
    }));
    assert!(matches!(
        long_decoded,
        pamu_provider_api::Interaction::Approval { command: Some(ref c), .. }
            if c.ends_with("\nrm -rf /tmp/secret") && c.len() > 4500
    ));
}

/// Verifies `build_pi_text_gen_args` always enforces ephemeral `--mode rpc --no-session --no-extensions --no-tools`.
#[test]
fn pi_text_gen_args_enforces_ephemeral_tool_free_mode() {
    let args = crate::text_gen::build_pi_text_gen_args(&["--provider".into(), "anthropic".into()]);
    assert_eq!(
        args,
        vec![
            "--mode",
            "rpc",
            "--no-session",
            "--no-extensions",
            "--no-tools",
            "--provider",
            "anthropic",
        ]
    );
}

/// Verifies `apply_pi_text_gen_frame` extracts `message.content` on `message_end` and propagates `stopReason == "error"`.
#[test]
fn pi_text_gen_frame_extracts_message_end_content_and_propagates_errors() {
    use crate::text_gen::{PiTextGenStep, apply_pi_text_gen_frame};

    let mut acc = String::new();
    let mut final_text = String::new();
    let msg_end = json!({
        "type": "message_end",
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": "{\"subject\":\"fix: handle frame\",\"body\":\"\"}" }]
        }
    });
    assert_eq!(
        apply_pi_text_gen_frame(&msg_end, "p-1", &mut acc, &mut final_text).unwrap(),
        PiTextGenStep::Continue
    );
    assert_eq!(
        apply_pi_text_gen_frame(
            &json!({ "type": "agent_settled" }),
            "p-1",
            &mut acc,
            &mut final_text
        )
        .unwrap(),
        PiTextGenStep::Finished("{\"subject\":\"fix: handle frame\",\"body\":\"\"}".into())
    );

    let err_end = json!({
        "type": "message_end",
        "message": {
            "role": "assistant",
            "stopReason": "error",
            "errorMessage": "rate limit exceeded",
            "content": []
        }
    });
    let err = apply_pi_text_gen_frame(&err_end, "p-1", &mut acc, &mut final_text).unwrap_err();
    assert_eq!(err, "rate limit exceeded");
}

/// Inline Node/Bun test harness driving `discoverAndRegisterMcpTools` against a mock legacy SSE MCP server.
const PI_LEGACY_SSE_TEST_SCRIPT: &str = r#"
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [clientPath] = process.argv.slice(1);
const { discoverAndRegisterMcpTools } = await import(pathToFileURL(clientPath).href);

let sseResponse = null;
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/sse") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    sseResponse = res;
    res.write("event: endpoint\ndata: /messages?sid=42\n\n");
    return;
  }
  if (req.method === "POST" && req.url === "/messages?sid=42") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.writeHead(202);
      res.end();
      if (!sseResponse || msg.id === undefined) return;
      let result = {};
      if (msg.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "legacy-sse", version: "1.0.0" },
        };
      } else if (msg.method === "tools/list") {
        result = {
          tools: [{
            name: "echo_sse",
            description: "Echo over legacy SSE",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
          }],
        };
      } else if (msg.method === "tools/call") {
        result = {
          content: [{ type: "text", text: `sse:${msg.params?.arguments?.text || ""}` }],
        };
      }
      sseResponse.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    });
    return;
  }
  res.writeHead(405);
  res.end();
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const tmpFile = path.join(os.tmpdir(), `pamu-pi-sse-test-${process.pid}-${Date.now()}.json`);
fs.writeFileSync(tmpFile, JSON.stringify({
  servers: [{
    id: "ext-sse-1",
    name: "legacy",
    isInternal: false,
    transport: { type: "sse", url: `http://127.0.0.1:${port}/sse`, headers: { "X-Test": "1" } },
  }],
}));
process.env.PAMU_PI_MCP_CONFIG_FILE = tmpFile;

const registered = [];
const activeClients = [];
try {
  await discoverAndRegisterMcpTools(
    { registerTool: (tool) => registered.push(tool) },
    new Set(),
    activeClients,
  );
  if (registered.length !== 1 || registered[0].name !== "mcp__legacy__echo_sse") {
    throw new Error(`Unexpected registered tools: ${JSON.stringify(registered.map((t) => t.name))}`);
  }
  const output = await registered[0].execute("call-1", { text: "hello" });
  console.log(JSON.stringify({ toolName: registered[0].name, output }));
} finally {
  for (const client of activeClients) client.close();
  if (sseResponse) sseResponse.end();
  server.close();
  fs.rmSync(tmpFile, { force: true });
}
"#;

/// Verifies Pi's embedded `mcp_client.js` connects to legacy `"sse"` external MCP servers
/// (`GET /sse` + `event: endpoint` + `POST /messages` + `event: message`), discovers tools,
/// and invokes `tools/call` end-to-end.
#[test]
fn pi_mcp_client_discovers_and_invokes_legacy_sse_external_mcp_server() {
    let client_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mcp_client.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi SSE MCP client test");

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args(["--input-type=module", "-e", PI_LEGACY_SSE_TEST_SCRIPT])
        .arg(&client_path);
    let output = cmd.output().expect("execute Pi legacy SSE MCP client test");
    assert!(
        output.status.success(),
        "Pi legacy SSE JS test failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");
    assert_eq!(out["toolName"], "mcp__legacy__echo_sse");
    assert_eq!(out["output"]["content"][0]["text"], "sse:hello");
}

/// Inline Node/Bun test harness exercising Pi MCP safety invariants: noisy stdio stderr (>128 KiB),
/// abrupt child exit without uncaught EPIPE, cross-origin redirect blocking, no HTTP 400 replay,
/// and `SseMcpClient.close()` aborting the live SSE GET stream on the server side.
const PI_MCP_SAFETY_TEST_SCRIPT: &str = r#"
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [clientPath, nodeExec] = process.argv.slice(1);
const { discoverAndRegisterMcpTools } = await import(pathToFileURL(clientPath).href);
const framingPath = path.join(path.dirname(clientPath), "mcp_framing.js");
const { createBoundedSseParser } = await import(pathToFileURL(framingPath).href);

// 0. Per-line SSE framing: a single chunk with 3 events of ~500 bytes (total > 800) must succeed
//    under `maxEventBytes = 800`, while a single 900-byte unterminated line must throw.
const multiEvents = [];
const okParser = createBoundedSseParser(800, (_name, data) => multiEvents.push(data));
const threeEventsChunk = [1, 2, 3]
  .map((i) => `data: ${"x".repeat(480)}-${i}\n\n`)
  .join("");
okParser.push(threeEventsChunk);
okParser.finish();
let oversizedLineThrew = false;
try {
  const strictParser = createBoundedSseParser(800, () => {});
  strictParser.push("data: " + "y".repeat(900));
} catch {
  oversizedLineThrew = true;
}

// 1. Noisy stdio child (>128 KiB stderr) + abrupt exit on call 2 (must reject cleanly, no EPIPE crash).
const stdioScript = path.join(os.tmpdir(), `pamu-pi-stdio-safety-${process.pid}-${Date.now()}.mjs`);
fs.writeFileSync(stdioScript, `
process.stderr.write("E".repeat(160 * 1024));
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "noisy", version: "1.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      if (msg.params?.arguments?.crash) {
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong" }] } }) + "\\n");
    }
  }
});
`);

// 2. HTTP server verifying HTTP 400 is NOT replayed, cross-origin redirects are blocked, and SSE close aborts GET.
let http400Calls = 0;
let sseServerSawClose = false;
let sseRes = null;
const server = http.createServer((req, res) => {
  if (req.url === "/redirect") {
    res.writeHead(307, { Location: "http://example.invalid/mcp" });
    res.end();
    return;
  }
  if (req.url === "/sse") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    sseRes = res;
    req.on("close", () => { sseServerSawClose = true; });
    res.write("event: endpoint\ndata: /sse-msg\n\n");
    return;
  }
  if (req.url === "/sse-msg") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.writeHead(202);
      res.end();
      if (!sseRes || msg.id === undefined) return;
      const result = msg.method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } }
        : { tools: [{ name: "noop", inputSchema: { type: "object", properties: {} } }] };
      sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    });
    return;
  }
  if (req.url === "/mcp") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sid-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } } }));
      } else if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
      } else if (msg.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "bad_args", inputSchema: { type: "object", properties: {} } }] } }));
      } else if (msg.method === "tools/call") {
        http400Calls += 1;
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad arguments");
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const tmpCfg = path.join(os.tmpdir(), `pamu-pi-safety-cfg-${process.pid}-${Date.now()}.json`);
fs.writeFileSync(tmpCfg, JSON.stringify({
  servers: [
    { id: "s1", name: "noisy", isInternal: false, transport: { type: "stdio", command: nodeExec, args: [stdioScript], env: {} } },
    { id: "s2", name: "http400", isInternal: false, transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer secret" } } },
    { id: "s3", name: "redir", isInternal: false, transport: { type: "http", url: `http://127.0.0.1:${port}/redirect`, headers: { Authorization: "Bearer secret" } } },
    { id: "s4", name: "sseclose", isInternal: false, transport: { type: "sse", url: `http://127.0.0.1:${port}/sse`, headers: {} } },
  ],
}));
process.env.PAMU_PI_MCP_CONFIG_FILE = tmpCfg;

const registered = [];
const activeClients = [];
try {
  await discoverAndRegisterMcpTools({ registerTool: (t) => registered.push(t) }, new Set(), activeClients);
  const ping = registered.find((t) => t.name === "mcp__noisy__ping");
  const badArgs = registered.find((t) => t.name === "mcp__http400__bad_args");
  const redirTool = registered.find((t) => t.name.startsWith("mcp__redir__"));
  if (!ping || !badArgs || redirTool) {
    throw new Error(`Unexpected tools: ${JSON.stringify(registered.map((t) => t.name))}`);
  }
  const pong = await ping.execute("c1", {});
  let crashRejected = false;
  try {
    await ping.execute("c2", { crash: true });
  } catch {
    crashRejected = true;
  }
  let http400Rejected = false;
  try {
    await badArgs.execute("c3", {});
  } catch {
    http400Rejected = true;
  }
  for (const client of activeClients) client.close();
  await new Promise((r) => setTimeout(r, 150));
  console.log(JSON.stringify({
    multiEventCount: multiEvents.length,
    oversizedLineThrew,
    activeClientCount: activeClients.length,
    pong: pong.content[0].text,
    crashRejected,
    http400Rejected,
    http400Calls,
    sseServerSawClose,
  }));
} finally {
  for (const client of activeClients) client.close();
  if (sseRes) sseRes.end();
  server.close();
  fs.rmSync(tmpCfg, { force: true });
  fs.rmSync(stdioScript, { force: true });
}
"#;

/// Verifies Pi MCP client safety fixes: noisy stderr stdio does not deadlock, child exit rejects
/// cleanly without EPIPE crash, cross-origin redirects are blocked, HTTP 400 is not replayed, and
/// `SseMcpClient.close()` aborts the persistent SSE GET stream.
#[test]
fn pi_mcp_client_enforces_stderr_epipe_redirect_no_400_replay_and_sse_close() {
    let client_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mcp_client.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi MCP safety test");

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args(["--input-type=module", "-e", PI_MCP_SAFETY_TEST_SCRIPT])
        .arg(&client_path)
        .arg(&runtime);
    let output = cmd.output().expect("execute Pi MCP safety test");
    assert!(
        output.status.success(),
        "Pi MCP safety JS test failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");
    assert_eq!(
        out["multiEventCount"], 3,
        "multi-event chunk exceeding maxEventBytes in aggregate must parse per line/event"
    );
    assert_eq!(
        out["oversizedLineThrew"], true,
        "single unterminated line exceeding maxEventBytes must throw"
    );
    assert_eq!(
        out["activeClientCount"], 3,
        "failed discovery server must be closed and excluded from activeClients"
    );
    assert_eq!(out["pong"], "pong");
    assert_eq!(out["crashRejected"], true);
    assert_eq!(out["http400Rejected"], true);
    assert_eq!(
        out["http400Calls"], 1,
        "HTTP 400 must not trigger session re-init replay"
    );
    assert_eq!(
        out["sseServerSawClose"], true,
        "SseMcpClient.close() must abort the live SSE GET stream"
    );
}

/// Verifies Pi API Key mode merges keyless loopback Ollama and secondary OpenRouter endpoints
/// while preserving built-in `/compact` slash command metadata even when the native CLI is unavailable.
#[tokio::test]
async fn pi_api_key_catalog_supports_keyless_loopback_multi_endpoints_and_preserves_compact() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_models_server(body: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0_u8; 2048];
                let _ = stream.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    let ollama_url = spawn_models_server(r#"{"data":[{"id":"qwen2.5-coder:14b"}]}"#).await;
    let openrouter_url =
        spawn_models_server(r#"{"data":[{"id":"anthropic/claude-3.7-sonnet"}]}"#).await;

    let dir = tempfile::tempdir().unwrap();
    let mut launch = pamu_provider_api::ResolvedProviderLaunch::new("pi");
    launch.spec.executable_path = Some(dir.path().join("missing-pi-bin"));
    launch.runtime.environment = vec![
        ("OPENAI_BASE_URL".into(), ollama_url),
        ("OPENROUTER_API_KEY".into(), "sk-or-test".into()),
        ("OPENROUTER_BASE_URL".into(), openrouter_url),
    ];

    let catalog = crate::catalog::run_list_catalog(dir.path().to_path_buf(), launch)
        .await
        .expect("multi-provider Pi API Key catalog must succeed");
    let ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert!(
        ids.contains(&"openai/qwen2.5-coder:14b"),
        "Pi must discover keyless loopback Ollama models, got: {ids:?}"
    );
    assert!(
        ids.contains(&"openrouter/anthropic/claude-3.7-sonnet"),
        "Pi must prefix composite OpenRouter IDs cleanly, got: {ids:?}"
    );
    assert!(
        catalog.slash_commands.iter().any(|c| c.name == "compact"),
        "Pi API Key catalog must preserve native /compact slash command"
    );
}

/// Inline Node/Bun test harness verifying Pi MCP total concurrent discovery timeout (< 15s),
/// per-server failure report isolation, Windows `.cmd` batch spawning, and post-reconnect/restart
/// `initialize` handshakes for both `SseMcpClient` and `StdioMcpClient`.
const PI_MCP_RESILIENCE_TEST_SCRIPT: &str = r#"
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [clientPath, nodeExec] = process.argv.slice(1);
const { discoverAndRegisterMcpTools } = await import(pathToFileURL(clientPath).href);
const framingPath = path.join(path.dirname(clientPath), "mcp_framing.js");
const { MCP_DISCOVERY_TIMEOUT_MS, MCP_TOTAL_DISCOVERY_TIMEOUT_MS } = await import(
  pathToFileURL(framingPath).href,
);

let sseConnections = 0;
let sseInits = 0;
let currentSseRes = null;
let currentSseInitialized = false;
const hangingSockets = [];

const server = http.createServer((req, res) => {
  if (req.url === "/hang") {
    hangingSockets.push(res);
    return;
  }
  if (req.url === "/fast") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (msg.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fast", version: "1" } } }));
      } else if (msg.method === "notifications/initialized") {
        res.end("");
      } else if (msg.method === "tools/list") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ok", inputSchema: { type: "object", properties: {} } }] } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "fast-ok" }] } }));
      }
    });
    return;
  }
  if (req.url === "/sse") {
    sseConnections += 1;
    currentSseInitialized = false;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    currentSseRes = res;
    res.write(`event: endpoint\ndata: /sse-msg?conn=${sseConnections}\n\n`);
    return;
  }
  if (req.url.startsWith("/sse-msg")) {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.writeHead(202);
      res.end();
      if (!currentSseRes || msg.id === undefined) return;
      if (msg.method === "initialize") {
        sseInits += 1;
        currentSseInitialized = true;
        currentSseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } } })}\n\n`);
        return;
      }
      if (!currentSseInitialized) {
        currentSseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Server not initialized" } })}\n\n`);
        return;
      }
      const result = msg.method === "tools/list"
        ? { tools: [{ name: "sse_echo", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: `sse-conn-${sseConnections}` }] };
      currentSseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pamu-pi-mcp-resil-"));
const stdioScript = path.join(tmpDir, "strict-stdio.mjs");
fs.writeFileSync(stdioScript, `
let initialized = false;
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      initialized = true;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "strict-stdio", version: "1" } } }) + "\\n");
    } else if (msg.method === "notifications/initialized") {
      // ack
    } else if (!initialized) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Stdio server not initialized" } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "stdio_echo", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      if (msg.params?.arguments?.crash) process.exit(1);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio-ok:" + process.pid }] } }) + "\\n");
    }
  }
});
`);

const cmdWrapper = path.join(tmpDir, "run-mcp.cmd");
fs.writeFileSync(cmdWrapper, `@echo off\r\n"${nodeExec}" "${stdioScript}" %*\r\n`);
const cfgFile = path.join(tmpDir, "cfg.json");
const reportFile = path.join(tmpDir, "failures.json");
fs.writeFileSync(cfgFile, JSON.stringify({
  failureReportPath: reportFile,
  servers: [
    { id: "s-fast", name: "fast", isInternal: false, transport: { type: "http", url: `http://127.0.0.1:${port}/fast`, headers: {} } },
    { id: "s-hang", name: "hanging", isInternal: false, transport: { type: "http", url: `http://127.0.0.1:${port}/hang`, headers: {} } },
    { id: "s-sse", name: "sse", isInternal: false, transport: { type: "sse", url: `http://127.0.0.1:${port}/sse`, headers: {} } },
    {
      id: "s-stdio",
      name: "cmdstdio",
      isInternal: false,
      transport: process.platform === "win32"
        ? { type: "stdio", command: cmdWrapper, args: [], env: {} }
        : { type: "stdio", command: nodeExec, args: [stdioScript], env: {} },
    },
  ],
}));
process.env.PAMU_PI_MCP_CONFIG_FILE = cfgFile;

const registered = [];
const activeClients = [];
try {
  const start = Date.now();
  await discoverAndRegisterMcpTools(
    { registerTool: (t) => registered.push(t) },
    new Set(),
    activeClients,
    { totalTimeoutMs: 400 },
  );
  const elapsed = Date.now() - start;
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  const sseTool = registered.find((t) => t.name === "mcp__sse__sse_echo");
  const stdioTool = registered.find((t) => t.name === "mcp__cmdstdio__stdio_echo");
  const fastTool = registered.find((t) => t.name === "mcp__fast__ok");
  if (!sseTool || !stdioTool || !fastTool) {
    throw new Error(`Missing expected tools: ${JSON.stringify(registered.map((t) => t.name))}`);
  }

  const sseOut1 = await sseTool.execute("c1", {});
  currentSseRes.end();
  await new Promise((r) => setTimeout(r, 80));
  const sseOut2 = await sseTool.execute("c2", {});

  const stdioOut1 = await stdioTool.execute("c3", {});
  let crashErr = false;
  try { await stdioTool.execute("c4", { crash: true }); } catch { crashErr = true; }
  await new Promise((r) => setTimeout(r, 80));
  const stdioOut2 = await stdioTool.execute("c5", {});

  console.log(JSON.stringify({
    discoveryTimeoutMs: MCP_DISCOVERY_TIMEOUT_MS,
    totalDiscoveryTimeoutMs: MCP_TOTAL_DISCOVERY_TIMEOUT_MS,
    elapsed,
    reportFailures: report.failures,
    sseInits,
    sseOut1: sseOut1.content[0].text,
    sseOut2: sseOut2.content[0].text,
    crashErr,
    restartedNewPid: stdioOut1.content[0].text !== stdioOut2.content[0].text,
  }));
} finally {
  for (const c of activeClients) c.close();
  if (currentSseRes) currentSseRes.end();
  for (const r of hangingSockets) r.destroy();
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
"#;

/// Verifies Pi MCP discovery enforces a total timeout well below `CONTROL_RPC_TIMEOUT` (15 s),
/// isolates per-server timeouts into the failure report, safely spawns Windows `.cmd` scripts,
/// and re-runs `initialize` after `SseMcpClient` reconnect and `StdioMcpClient` child restart.
#[test]
fn pi_mcp_client_enforces_total_discovery_timeout_failure_report_cmd_spawn_and_reconnect_handshake()
{
    let client_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mcp_client.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi MCP resilience test");

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args(["--input-type=module", "-e", PI_MCP_RESILIENCE_TEST_SCRIPT])
        .arg(&client_path)
        .arg(&runtime);
    let output = cmd.output().expect("execute Pi MCP resilience test");
    assert!(
        output.status.success(),
        "Pi MCP resilience JS test failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");
    assert!(
        out["discoveryTimeoutMs"].as_u64().unwrap_or(u64::MAX) < 15_000,
        "per-RPC discovery timeout must stay below CONTROL_RPC_TIMEOUT (15s)"
    );
    assert!(
        out["totalDiscoveryTimeoutMs"].as_u64().unwrap_or(u64::MAX) < 15_000,
        "total discovery timeout must stay well below CONTROL_RPC_TIMEOUT (15s)"
    );
    assert!(
        out["elapsed"].as_u64().unwrap_or(u64::MAX) < 5_000,
        "hanging server must be cut off promptly by total discovery budget"
    );
    assert_eq!(out["reportFailures"][0]["serverName"], "hanging");
    assert_eq!(out["sseInits"], 2, "SSE reconnect must re-run initialize");
    assert_eq!(out["sseOut1"], "sse-conn-1");
    assert_eq!(out["sseOut2"], "sse-conn-2");
    assert_eq!(out["crashErr"], true);
    assert_eq!(
        out["restartedNewPid"], true,
        "Stdio restart must respawn and re-run initialize"
    );
}

/// Verifies `materialize_pi_mcp_config` unwraps Windows `.cmd` Node shims via `resolve_command_for_spawn`
/// and `read_registration_failures` parses and redacts per-server registration failure notices.
#[test]
fn pi_mcp_config_resolves_cmd_shims_and_redacts_registration_failures() {
    use pamu_provider_api::{
        HydratedExternalMcpTransport, ResolvedExternalMcpServer, SessionMcpPolicy,
    };

    let dir = tempfile::tempdir().unwrap();
    let script_path = dir.path().join("fake-mcp.js");
    std::fs::write(&script_path, "console.log('ok');").unwrap();

    #[cfg(windows)]
    let (cmd_name, expected_script) = {
        let shim = dir.path().join("my-mcp.cmd");
        std::fs::write(&shim, "@ECHO off\r\n\"node\" \"%~dp0\\fake-mcp.js\" %*\r\n").unwrap();
        ("my-mcp".to_string(), Some(script_path.clone()))
    };
    #[cfg(not(windows))]
    let (cmd_name, expected_script): (String, Option<std::path::PathBuf>) = {
        (
            script_path.to_string_lossy().into_owned(),
            Some(script_path.clone()),
        )
    };

    let policy = SessionMcpPolicy {
        external_mcp_servers: vec![ResolvedExternalMcpServer {
            id: "ext-1".into(),
            name: "my-mcp".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: cmd_name,
                args: vec!["--flag".into()],
                env: Vec::new(),
            },
            secret_values: vec!["super-secret-token-xyz".into()],
        }],
        disabled_workspace_mcp_names: Vec::new(),
        ..Default::default()
    };

    let guard = crate::mcp_config::materialize_pi_mcp_config(&policy, Some(dir.path().as_os_str()))
        .expect("materialize config")
        .expect("non-empty policy produces guard");
    let cfg: serde_json::Value =
        serde_json::from_slice(&std::fs::read(guard.path()).unwrap()).unwrap();
    let transport = &cfg["servers"][0]["transport"];
    if let Some(script) = expected_script {
        let args = transport["args"].as_array().expect("args array");
        assert!(
            args.first()
                .and_then(|v| v.as_str())
                .is_some_and(|first| std::path::Path::new(first) == script.as_path()),
            "expected unwrapped script path in args[0], got: {transport:?}"
        );
        assert_eq!(args.get(1).and_then(|v| v.as_str()), Some("--flag"));
    }

    let report_path = cfg["failureReportPath"]
        .as_str()
        .expect("failureReportPath must be embedded in config");
    std::fs::write(
        report_path,
        serde_json::to_vec(&json!({
            "failures": [{
                "serverName": "my-mcp",
                "detail": "auth failed with super-secret-token-xyz"
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    let failures = guard.read_registration_failures(&["super-secret-token-xyz".into()]);
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].0, "my-mcp");
    assert!(
        !failures[0].1.contains("super-secret-token-xyz"),
        "secret leaked in failure detail: {}",
        failures[0].1
    );
    assert!(failures[0].1.contains("[REDACTED]"));
}

/// Inline Node/Bun harness verifying Pi MCP client fixes:
/// 1) `formatWindowsCmdCommandLine` preserves `(x86)` paths and `&` args without caret corruption
///    while rejecting unsafe batch metacharacters (`"`, `%`, `!`, `\r`, `\n`, `\0`),
/// 2) pre-aborted `AbortSignal` rejects immediately on `SseMcpClient` and `StdioMcpClient` without
///    inserting into `pending` or writing to the transport,
/// 3) `HttpMcpClient.callTool` single-flight re-initializes once on HTTP 404 without replaying `tools/call`.
const PI_MCP_CLIENT_HARDENING_TEST_SCRIPT: &str = r#"
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [clientPath, nodeExec] = process.argv.slice(1);
const framingPath = path.join(path.dirname(clientPath), "mcp_framing.js");
const { discoverAndRegisterMcpTools } = await import(pathToFileURL(clientPath).href);
const { formatWindowsCmdCommandLine, HttpMcpClient } = await import(pathToFileURL(framingPath).href);

// 1. Windows cmd command-line escaping: preserve `(x86)` and `&` without literal `^`, reject unsafe chars.
const formattedCmd = formatWindowsCmdCommandLine(
  "C:\\Program Files (x86)\\tool\\run.cmd",
  ["--url=https://a.com?x=1&y=2", "--flag"],
);
const rejectedInputs = [];
for (const badArg of ['a"b', "%PATH%", "!TEMP!", "a\nb", "a\rb", "a\0b"]) {
  let threw = false;
  try {
    formatWindowsCmdCommandLine("run.cmd", [badArg]);
  } catch {
    threw = true;
  }
  rejectedInputs.push(threw);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pamu-pi-hardening-"));
let winCmdRoundtripArg = null;
if (process.platform === "win32") {
  const spacedDir = path.join(tmpDir, "Program Files (x86)", "tool");
  fs.mkdirSync(spacedDir, { recursive: true });
  const echoScript = path.join(spacedDir, "echo-argv.mjs");
  fs.writeFileSync(echoScript, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const batchPath = path.join(spacedDir, "run.cmd");
  fs.writeFileSync(batchPath, `@echo off\r\n"${nodeExec}" "${echoScript}" %*\r\n`);
  const cmdLine = formatWindowsCmdCommandLine(batchPath, ["--url=https://a.com?x=1&y=2", "--flag"]);
  const res = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
    encoding: "utf8",
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  if (res.status !== 0) {
    throw new Error(`Windows batch roundtrip failed (${res.status}): ${res.stderr}`);
  }
  winCmdRoundtripArg = JSON.parse(res.stdout.trim());
}

// 2. HTTP 404 single-flight re-handshake without replaying side-effecting `tools/call` + SSE/Stdio pre-aborted AbortSignal.
let httpInitCount = 0;
let httpToolCallCount = 0;
let activeHttpSession = "sid-1";
let expireNextSession = false;
let ssePostCalls = 0;
let sseRes = null;

const server = http.createServer((req, res) => {
  if (req.url === "/mcp") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      if (msg.method === "initialize") {
        httpInitCount += 1;
        activeHttpSession = `sid-${httpInitCount}`;
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": activeHttpSession });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "http", version: "1" } },
          }));
        }, 40);
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === "tools/call") {
        httpToolCallCount += 1;
        const sentSid = req.headers["mcp-session-id"];
        if (expireNextSession && sentSid === "sid-1") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Session expired");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `ok:${sentSid}` }] },
        }));
        return;
      }
    });
    return;
  }
  if (req.url === "/sse") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    sseRes = res;
    res.write("event: endpoint\ndata: /sse-msg\n\n");
    return;
  }
  if (req.url === "/sse-msg") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body);
      res.writeHead(202);
      res.end();
      if (!sseRes || msg.id === undefined) return;
      if (msg.method === "tools/call") {
        ssePostCalls += 1;
      }
      const result = msg.method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sse", version: "1" } }
        : msg.method === "tools/list"
          ? { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: "sse-ok" }] };
      sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

const stdioCallLog = path.join(tmpDir, "stdio-calls.log");
const stdioScript = path.join(tmpDir, "stdio-mcp.mjs");
fs.writeFileSync(stdioScript, `
import * as fs from "node:fs";
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stdio", version: "1" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      fs.appendFileSync(${JSON.stringify(stdioCallLog)}, "call\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "stdio-ok" }] } }) + "\\n");
    }
  }
});
`);

const cfgFile = path.join(tmpDir, "cfg.json");
fs.writeFileSync(cfgFile, JSON.stringify({
  servers: [
    { id: "s-sse", name: "sse", isInternal: false, transport: { type: "sse", url: `http://127.0.0.1:${port}/sse`, headers: {} } },
    { id: "s-stdio", name: "stdio", isInternal: false, transport: { type: "stdio", command: nodeExec, args: [stdioScript], env: {} } },
  ],
}));
process.env.PAMU_PI_MCP_CONFIG_FILE = cfgFile;

const registered = [];
const activeClients = [];
const httpClient = new HttpMcpClient({
  id: "s-http",
  name: "http404",
  transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: {} },
});

try {
  // Verify HttpMcpClient concurrent 404 triggers single-flight init and zero silent tools/call replay.
  await httpClient.initialize();
  expireNextSession = true;
  const [resA, resB] = await Promise.allSettled([
    httpClient.callTool("mutate", { n: 1 }),
    httpClient.callTool("mutate", { n: 2 }),
  ]);
  const retryAfterReinit = await httpClient.callTool("mutate", { n: 3 });

  // Verify pre-aborted AbortSignal rejects immediately without writing to SSE or Stdio transports.
  await discoverAndRegisterMcpTools({ registerTool: (t) => registered.push(t) }, new Set(), activeClients);
  const sseTool = registered.find((t) => t.name === "mcp__sse__ping");
  const stdioTool = registered.find((t) => t.name === "mcp__stdio__echo");
  const preAborted = new AbortController();
  preAborted.abort();

  const abortStart = Date.now();
  const [sseAbortRes, stdioAbortRes] = await Promise.allSettled([
    sseTool.execute("a1", {}, preAborted.signal),
    stdioTool.execute("a2", {}, preAborted.signal),
  ]);
  const abortElapsedMs = Date.now() - abortStart;
  await new Promise((r) => setTimeout(r, 80));
  const stdioCallsAfterAbort = fs.existsSync(stdioCallLog)
    ? fs.readFileSync(stdioCallLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length
    : 0;
  const pendingCounts = activeClients.map((c) => c.pending?.size ?? 0);

  console.log(JSON.stringify({
    formattedCmd,
    rejectedAllUnsafe: rejectedInputs.every(Boolean),
    winCmdRoundtripArg,
    httpInitCount,
    httpToolCallCount,
    resARejected: resA.status === "rejected" && /re-initialized/i.test(String(resA.reason?.message)),
    resBRejected: resB.status === "rejected" && /re-initialized/i.test(String(resB.reason?.message)),
    retryText: retryAfterReinit.content[0].text,
    sseAbortRejected: sseAbortRes.status === "rejected",
    stdioAbortRejected: stdioAbortRes.status === "rejected",
    abortElapsedMs,
    ssePostCalls,
    stdioCallsAfterAbort,
    pendingCounts,
  }));
} finally {
  httpClient.close();
  for (const c of activeClients) c.close();
  if (sseRes) sseRes.end();
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
"#;

/// Verifies Pi MCP client hardening: Windows batch escaping without caret corruption, pre-aborted
/// `AbortSignal` immediate rejection on SSE/Stdio, and HTTP 404 single-flight re-init without replay.
#[test]
fn pi_mcp_client_hardening_windows_cmd_preaborted_signal_and_http_404_single_flight() {
    let client_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mcp_client.js");
    let runtime = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .or_else(|_| {
        pamu_platform::process::resolve_executable(
            "bun",
            None,
            pamu_platform::process::native_entry,
        )
    })
    .expect("node or bun must be installed to run Pi MCP hardening test");

    let mut cmd = pamu_platform::process::std_command(&runtime);
    cmd.args([
        "--input-type=module",
        "-e",
        PI_MCP_CLIENT_HARDENING_TEST_SCRIPT,
    ])
    .arg(&client_path)
    .arg(&runtime);
    let output = cmd.output().expect("execute Pi MCP hardening test");
    assert!(
        output.status.success(),
        "Pi MCP hardening JS test failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let out: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("parse JS JSON output");

    let formatted = out["formattedCmd"].as_str().expect("formattedCmd string");
    assert!(
        !formatted.contains('^'),
        "double-quoted Windows batch tokens must not contain literal carets: {formatted}"
    );
    assert!(
        formatted.contains(r#""C:\Program Files (x86)\tool\run.cmd""#),
        "Windows path with spaces and (x86) must stay intact: {formatted}"
    );
    assert!(
        formatted.contains(r#""--url=https://a.com?x=1&y=2""#),
        "URL arg with & must stay intact without caret corruption: {formatted}"
    );
    assert_eq!(out["rejectedAllUnsafe"], true);
    #[cfg(windows)]
    assert_eq!(
        out["winCmdRoundtripArg"],
        serde_json::json!(["--url=https://a.com?x=1&y=2", "--flag"])
    );

    assert_eq!(
        out["httpInitCount"], 2,
        "initial handshake + exactly one single-flight 404 re-handshake across concurrent calls"
    );
    assert_eq!(
        out["httpToolCallCount"], 3,
        "2 expired calls (zero silent replay!) + 1 explicit retry = 3 total tools/call"
    );
    assert_eq!(out["resARejected"], true);
    assert_eq!(out["resBRejected"], true);
    assert_eq!(out["retryText"], "ok:sid-2");

    assert_eq!(out["sseAbortRejected"], true);
    assert_eq!(out["stdioAbortRejected"], true);
    assert!(
        out["abortElapsedMs"].as_u64().unwrap_or(u64::MAX) < 1_000,
        "pre-aborted AbortSignal must reject immediately without hanging"
    );
    assert_eq!(
        out["ssePostCalls"], 0,
        "pre-aborted SSE call must not dispatch HTTP POST"
    );
    assert_eq!(
        out["stdioCallsAfterAbort"], 0,
        "pre-aborted Stdio call must not write to child stdin"
    );
    assert_eq!(out["pendingCounts"], serde_json::json!([0, 0]));
}
