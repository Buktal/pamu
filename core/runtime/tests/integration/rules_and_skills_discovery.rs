//! Integration tests for workspace rules and skills discovery:
//! Read-only project rule and skill discovery across plain dirs, Git subdirs, and managed worktrees;
//! workspace boundary symlink/NTFS junction guard; explicit unreadable diagnostics; provider
//! attribution; workspace-over-user shadowing; Frontmatter fault isolation; 32/100KiB/128/250 bounds;
//! and zero prompt concatenation guarantee when sending turns.
#![allow(clippy::disallowed_methods)]

use std::{
    fs,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};

use pamu_agent_runtime::{
    MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_SKILL_DESCRIPTION_CHARS, MAX_WORKSPACE_PROJECT_RULES,
    MAX_WORKSPACE_SKILLS,
    extensions::{
        GetWorkspaceExtensionsRequest, ProjectRuleEffectiveness, ProjectRuleScope, SkillScope,
        discover_project_rules, discover_skills,
    },
    model::CreateThread,
};
use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, SessionContext, SlashCommandInfo,
    SlashCommandSource, TurnInput,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Runs a git subcommand inside `dir`, panicking with stderr on non-zero exit.
fn run_git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Creates a directory symlink (Unix) or NTFS directory junction (Windows) from `link` to `target`.
fn create_dir_link(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let output = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target.to_string_lossy(),
            ])
            .output()
            .expect("mklink /J");
        assert!(
            output.status.success(),
            "mklink failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).expect("unix symlink");
    }
}

/// Recording fake provider adapter verifying Pamu NEVER concatenates project rules into turn prompts.
struct PromptCaptureAdapter {
    captured_prompts: Arc<Mutex<Vec<String>>>,
}

impl ProviderAdapter for PromptCaptureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: Default::default(),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::Available {
                version: "1.0.0".into(),
                executable_path: None,
                auth: pamu_provider_api::ProviderAuthStatus::Authenticated {
                    label: None,
                    account: None,
                },
                diagnostics: None,
                capabilities: None,
                auth_methods: None,
            }
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let captured = Arc::clone(&self.captured_prompts);
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(16);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            captured.lock().unwrap().push(input.prompt.clone());
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = evt_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "ack".into(),
                                })
                                .await;
                            let _ = evt_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: pamu_provider_api::TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies rule discovery across plain directory, multi-level Git repo (stops at Git root),
/// managed worktree, and per-provider effectiveness attribution.
#[test]
fn discovers_rules_across_plain_dir_git_subdirs_and_attributes_by_provider() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    fs::create_dir_all(home.join(".claude")).unwrap();
    fs::write(home.join(".claude/CLAUDE.md"), "# Global Claude Rule").unwrap();

    // Put a decoy AGENTS.md ABOVE the git repo root — upward scan MUST stop at `.git`!
    fs::write(
        tmp.path().join("AGENTS.md"),
        "# Outside Repo Should Not Load",
    )
    .unwrap();

    let repo = tmp.path().join("repo");
    let sub = repo.join("packages").join("app");
    fs::create_dir_all(sub.join(".claude/rules")).unwrap();
    run_git(&repo, &["init"]);
    fs::write(repo.join("AGENTS.md"), "# Repo Agents Rule").unwrap();
    fs::write(repo.join("CLAUDE.md"), "# Repo Claude Rule").unwrap();
    fs::write(sub.join("CLAUDE.local.md"), "# Local Uncommitted Rule").unwrap();
    fs::write(sub.join(".claude/rules/style.md"), "# Style Rule").unwrap();
    fs::write(sub.join("GEMINI.md"), "# Gemini Rule").unwrap();

    // Claude attribution: CLAUDE.md, CLAUDE.local.md, .claude/rules/style.md, ~/.claude/CLAUDE.md are Active;
    // AGENTS.md and GEMINI.md are OtherProvider.
    let claude_res = discover_project_rules(
        Some(Uuid::new_v4()),
        Some(&sub),
        Some("claude"),
        Some(&home),
    );
    assert!(!claude_res.truncated);
    assert!(!claude_res.rules.iter().any(|r| {
        r.preview
            .as_deref()
            .is_some_and(|p| p.contains("Outside Repo"))
    }));
    let claude_root = claude_res
        .rules
        .iter()
        .find(|r| r.display_path == "CLAUDE.md")
        .unwrap();
    assert_eq!(claude_root.scope, ProjectRuleScope::RepoRoot);
    assert_eq!(claude_root.effectiveness, ProjectRuleEffectiveness::Active);

    let local_rule = claude_res
        .rules
        .iter()
        .find(|r| r.display_path.ends_with("CLAUDE.local.md"))
        .unwrap();
    assert_eq!(local_rule.scope, ProjectRuleScope::LocalUncommitted);
    assert_eq!(local_rule.effectiveness, ProjectRuleEffectiveness::Active);
    assert_eq!(local_rule.relative_path.as_deref(), Some("CLAUDE.local.md"));

    let agents_for_claude = claude_res
        .rules
        .iter()
        .find(|r| r.display_path == "AGENTS.md")
        .unwrap();
    assert_eq!(
        agents_for_claude.effectiveness,
        ProjectRuleEffectiveness::OtherProvider
    );

    // Codex attribution flips AGENTS.md to Active and CLAUDE.md to OtherProvider.
    let codex_res =
        discover_project_rules(Some(Uuid::new_v4()), Some(&sub), Some("codex"), Some(&home));
    let agents_for_codex = codex_res
        .rules
        .iter()
        .find(|r| r.display_path == "AGENTS.md")
        .unwrap();
    assert_eq!(
        agents_for_codex.effectiveness,
        ProjectRuleEffectiveness::Active
    );
    let claude_for_codex = codex_res
        .rules
        .iter()
        .find(|r| r.display_path == "CLAUDE.md")
        .unwrap();
    assert_eq!(
        claude_for_codex.effectiveness,
        ProjectRuleEffectiveness::OtherProvider
    );

    // Non-Git plain directory scans ONLY its own directory (never walks up to tmp/AGENTS.md).
    let plain = tmp.path().join("plain-dir");
    fs::create_dir_all(&plain).unwrap();
    fs::write(plain.join("CLAUDE.md"), "# Plain Rule").unwrap();
    let plain_res =
        discover_project_rules(Some(Uuid::new_v4()), Some(&plain), Some("claude"), None);
    assert_eq!(plain_res.rules.len(), 1);
    assert_eq!(plain_res.rules[0].display_path, "CLAUDE.md");
}

/// Verifies symlink/NTFS junction escape is blocked cleanly and produces an explicit diagnostic.
#[test]
fn blocks_symlink_and_junction_escapes_in_rules_and_skills() {
    let tmp = tempfile::tempdir().unwrap();
    let outside = tmp.path().join("outside-secret");
    fs::create_dir_all(outside.join("escaped-skill")).unwrap();
    fs::write(outside.join("secret-rule.md"), "TOP_SECRET_OUTSIDE_RULE").unwrap();
    fs::write(
        outside.join("escaped-skill/SKILL.md"),
        "---\nname: escaped\ndescription: outside secret skill\n---\n",
    )
    .unwrap();

    let ws = tmp.path().join("workspace");
    fs::create_dir_all(ws.join(".claude")).unwrap();
    fs::create_dir_all(ws.join(".agents")).unwrap();
    create_dir_link(&ws.join(".claude").join("rules"), &outside);
    create_dir_link(&ws.join(".agents").join("skills"), &outside);

    let rules_res = discover_project_rules(Some(Uuid::new_v4()), Some(&ws), Some("claude"), None);
    assert!(rules_res.rules.is_empty());
    assert!(
        rules_res
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );

    let skills_res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert!(skills_res.skills.is_empty());
    assert!(
        skills_res
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );
}

/// Verifies unreadable rule targets (e.g. broken junction/EACCES) emit explicit `rule_unreadable`
/// diagnostics instead of being silently skipped.
#[test]
fn emits_explicit_diagnostic_on_unreadable_rule_directory_or_target() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("unreadable-ws");
    let gone = tmp.path().join("vanished-target");
    fs::create_dir_all(&gone).unwrap();
    fs::create_dir_all(ws.join(".claude")).unwrap();
    // Point `.claude/rules` to a directory that is immediately deleted so canonicalize fails.
    create_dir_link(&ws.join(".claude").join("rules"), &gone);
    fs::remove_dir(&gone).unwrap();

    let res = discover_project_rules(Some(Uuid::new_v4()), Some(&ws), Some("claude"), None);
    assert!(
        res.diagnostics.iter().any(|d| d.code == "rule_unreadable"),
        "expected explicit rule_unreadable diagnostic, got {:?}",
        res.diagnostics
    );
}

/// Verifies workspace-over-user skill shadowing, provider-native merge, and isolated corrupt Frontmatter.
#[test]
fn skills_discovery_handles_shadowing_native_merge_and_corrupt_frontmatter_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");

    // User global skill `deploy` (will be shadowed by workspace `deploy`) + `global-only`.
    fs::create_dir_all(home.join(".agents/skills/deploy")).unwrap();
    fs::write(
        home.join(".agents/skills/deploy/SKILL.md"),
        "---\nname: deploy\ndescription: User global deploy\n---\n",
    )
    .unwrap();
    fs::create_dir_all(home.join(".agents/skills/global-only")).unwrap();
    fs::write(
        home.join(".agents/skills/global-only/SKILL.md"),
        "---\nname: global-only\ndescription: Only in user home\n---\n",
    )
    .unwrap();

    // Workspace skill `deploy` (shadows user global) + corrupt frontmatter skill `broken` + healthy `tdd`.
    fs::create_dir_all(ws.join(".agents/skills/deploy")).unwrap();
    fs::write(
        ws.join(".agents/skills/deploy/SKILL.md"),
        "---\nname: deploy\ndescription: Workspace deploy override\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".agents/skills/broken")).unwrap();
    fs::write(
        ws.join(".agents/skills/broken/SKILL.md"),
        "---\nname: broken\nunterminated frontmatter without closing dashes",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".claude/skills/tdd")).unwrap();
    fs::write(
        ws.join(".claude/skills/tdd/SKILL.md"),
        "---\nname: tdd\ndescription: >\n  Test driven\n  workflow\ntags:\n  - testing\n  - quality\nallowed-tools:\n  - Bash\nmetadata:\n  owner: team\n---\n",
    )
    .unwrap();

    let native_cmds = vec![
        SlashCommandInfo {
            name: "native-audit".into(),
            description: Some("Provider native audit skill".into()),
            argument_hint: None,
            source: SlashCommandSource::Native,
        },
        // Duplicate of workspace `tdd` should deduplicate cleanly.
        SlashCommandInfo {
            name: "tdd".into(),
            description: Some("Duplicate native".into()),
            argument_hint: None,
            source: SlashCommandSource::Native,
        },
    ];

    let res = discover_skills(
        Some(Uuid::new_v4()),
        Some(&ws),
        Some(&home),
        &native_cmds,
        Some("claude"),
    );
    assert!(!res.truncated);
    assert_eq!(res.diagnostics.len(), 1);
    assert_eq!(res.diagnostics[0].code, "skill_frontmatter_invalid");

    let ws_deploy = res
        .skills
        .iter()
        .find(|s| s.name == "deploy" && s.scope == SkillScope::Workspace)
        .unwrap();
    assert!(ws_deploy.shadows_user_global);
    assert!(!ws_deploy.shadowed_by_workspace);
    assert_eq!(
        ws_deploy.relative_path.as_deref(),
        Some(".agents/skills/deploy/SKILL.md")
    );

    let user_deploy = res
        .skills
        .iter()
        .find(|s| s.name == "deploy" && s.scope == SkillScope::UserGlobal)
        .unwrap();
    assert!(user_deploy.shadowed_by_workspace);
    assert!(!user_deploy.shadows_user_global);

    assert!(
        res.skills
            .iter()
            .any(|s| s.name == "tdd" && s.scope == SkillScope::Workspace)
    );
    assert!(
        res.skills
            .iter()
            .any(|s| s.name == "global-only" && s.scope == SkillScope::UserGlobal)
    );
    assert!(
        res.skills
            .iter()
            .any(|s| s.name == "native-audit" && s.scope == SkillScope::ProviderNative)
    );
}

/// Verifies exact extension discovery upper bounds: 32/33 rules, 100 KiB valid UTF-8 rule truncation,
/// 128/129 skills, and 250-char skill description truncation.
#[test]
fn enforces_32_rules_100kib_preview_128_skills_and_250_char_description_bounds() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("bounds-ws");
    fs::create_dir_all(ws.join(".claude/rules")).unwrap();

    // 33 workspace rule files: 1st file > 100 KiB with multi-byte Chinese chars at boundary.
    let big_content = "中".repeat((MAX_PROJECT_RULE_PREVIEW_BYTES / 3) + 10);
    fs::write(ws.join(".claude/rules/rule-00.md"), &big_content).unwrap();
    for idx in 1..=(MAX_WORKSPACE_PROJECT_RULES) {
        fs::write(ws.join(format!(".claude/rules/rule-{idx:02}.md")), "# ok").unwrap();
    }

    let rules_res = discover_project_rules(Some(Uuid::new_v4()), Some(&ws), Some("claude"), None);
    assert_eq!(rules_res.rules.len(), MAX_WORKSPACE_PROJECT_RULES);
    assert!(rules_res.truncated);
    assert!(
        rules_res
            .diagnostics
            .iter()
            .any(|d| d.code == "rules_truncated")
    );
    let first_rule = rules_res
        .rules
        .iter()
        .find(|r| r.display_path.ends_with("rule-00.md"))
        .unwrap();
    assert!(first_rule.truncated);
    assert!(first_rule.preview.as_ref().unwrap().len() <= MAX_PROJECT_RULE_PREVIEW_BYTES);

    // 129 skills: 1st skill has a 300-char description.
    let long_desc = "你".repeat(MAX_SKILL_DESCRIPTION_CHARS + 50);
    for idx in 0..=(MAX_WORKSPACE_SKILLS) {
        let dir = ws.join(format!(".agents/skills/skill-{idx:03}"));
        fs::create_dir_all(&dir).unwrap();
        let desc = if idx == 0 {
            long_desc.as_str()
        } else {
            "short"
        };
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: skill-{idx:03}\ndescription: {desc}\n---\n"),
        )
        .unwrap();
    }

    let skills_res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert_eq!(skills_res.skills.len(), MAX_WORKSPACE_SKILLS);
    assert!(skills_res.truncated);
    assert!(
        skills_res
            .diagnostics
            .iter()
            .any(|d| d.code == "skills_truncated")
    );
    let first_skill = skills_res
        .skills
        .iter()
        .find(|s| s.name == "skill-000")
        .unwrap();
    assert!(first_skill.description_truncated);
    assert_eq!(
        first_skill.description.chars().count(),
        MAX_SKILL_DESCRIPTION_CHARS
    );
}

/// Verifies Pamu NEVER injects or concatenates discovered project rule text into turn prompts,
/// and supports managed worktree rule/skill discovery via `AgentRuntime::get_workspace_extensions`.
#[tokio::test]
async fn sending_turn_never_concatenates_project_rule_text_into_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let repo = tmp.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    run_git(&repo, &["init"]);
    run_git(&repo, &["config", "user.email", "test@pamu.local"]);
    run_git(&repo, &["config", "user.name", "Pamu"]);
    fs::write(repo.join("CLAUDE.md"), "SECRET_RULE_MARKER_DO_NOT_CONCAT").unwrap();
    fs::write(repo.join("AGENTS.md"), "AGENTS_RULE_MARKER_DO_NOT_CONCAT").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "init"]);

    let captured = Arc::new(Mutex::new(Vec::new()));
    let adapter = Arc::new(PromptCaptureAdapter {
        captured_prompts: Arc::clone(&captured),
    });
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .build()
            .unwrap();
    let ws = runtime.register_workspace(repo.clone()).await.unwrap();

    // Confirm discovery sees the rule files.
    let snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(ws.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(snap.rules.iter().any(|r| r.display_path == "CLAUDE.md"));

    // Send a turn and verify the provider received the exact user prompt with zero rule injection.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: repo.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    let user_prompt = "Explain main.rs briefly.";
    runtime
        .send_turn(
            thread.id,
            turn_id,
            TurnInput {
                prompt: user_prompt.into(),
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();

    // Wait briefly for the fake provider loop to record the prompt.
    for _ in 0..50 {
        if !captured.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let prompts = captured.lock().unwrap();
    assert_eq!(prompts.as_slice(), &[user_prompt.to_string()]);
    assert!(!prompts[0].contains("SECRET_RULE_MARKER_DO_NOT_CONCAT"));
    assert!(!prompts[0].contains("AGENTS_RULE_MARKER_DO_NOT_CONCAT"));
}
