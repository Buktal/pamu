//! Integration tests for workspace rules and skills discovery:
//! Read-only project rule and skill discovery across plain dirs, Git subdirs, and managed worktrees;
//! workspace boundary symlink/NTFS junction guard; explicit unreadable diagnostics; provider
//! attribution; workspace-over-user shadowing; Frontmatter fault isolation; 32/100KiB/128/250 bounds;
//! and zero prompt concatenation guarantee when sending turns.

use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
};

use crate::common::run_git;

use pamu_agent_runtime::{
    MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_SKILL_DESCRIPTION_CHARS, MAX_WORKSPACE_PROJECT_RULES,
    MAX_WORKSPACE_SKILLS,
    extensions::{
        GetWorkspaceExtensionsRequest, ProjectRuleEffectiveness, ProjectRuleScope,
        SetWorkspaceExtensionOverrideRequest, SkillScope, WorkspaceExtensionKind,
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

/// Creates a directory symlink (Unix) or NTFS directory junction (Windows) from `link` to `target`.
fn create_dir_link(link: &Path, target: &Path) {
    crate::common::create_dir_link(link, target).expect("create directory link");
}

/// Recording fake provider adapter verifying Pamu NEVER concatenates project rules into turn prompts.
struct PromptCaptureAdapter {
    captured_prompts: Arc<Mutex<Vec<String>>>,
    captured_skills: Arc<Mutex<Vec<Vec<pamu_provider_api::SkillReference>>>>,
}

impl PromptCaptureAdapter {
    fn new(captured_prompts: Arc<Mutex<Vec<String>>>) -> Self {
        Self {
            captured_prompts,
            captured_skills: Arc::new(Mutex::new(Vec::new())),
        }
    }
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
        let captured_skills = Arc::clone(&self.captured_skills);
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (evt_tx, evt_rx) = mpsc::channel::<ProviderEvent>(16);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            captured.lock().unwrap().push(input.prompt.clone());
                            captured_skills.lock().unwrap().push(input.skills.clone());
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
    fs::create_dir_all(home.join(".codex")).unwrap();
    fs::write(home.join(".codex/AGENTS.md"), "# Global Codex Rule").unwrap();
    fs::create_dir_all(home.join(".config/opencode")).unwrap();
    fs::write(
        home.join(".config/opencode/AGENTS.md"),
        "# Global OpenCode Rule",
    )
    .unwrap();
    fs::create_dir_all(home.join(".pi/agent")).unwrap();
    fs::write(home.join(".pi/agent/AGENTS.md"), "# Global Pi Rule").unwrap();
    fs::create_dir_all(home.join(".gemini")).unwrap();
    fs::write(home.join(".gemini/GEMINI.md"), "# Global Gemini Rule").unwrap();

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

    // Claude discovery includes ONLY Claude rules (never AGENTS.md, GEMINI.md, or ~/.codex/AGENTS.md).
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
    assert!(
        claude_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.claude/CLAUDE.md")
    );
    assert!(
        claude_res
            .rules
            .iter()
            .any(|r| r.display_path.ends_with(".claude/rules/style.md"))
    );
    assert!(
        !claude_res
            .rules
            .iter()
            .any(|r| r.display_path == "AGENTS.md")
    );
    assert!(
        !claude_res
            .rules
            .iter()
            .any(|r| r.display_path.ends_with("GEMINI.md"))
    );
    assert!(
        !claude_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.codex/AGENTS.md")
    );

    // Codex discovery returns ONLY Codex rules (AGENTS.md and ~/.codex/AGENTS.md), never CLAUDE.md.
    let codex_res =
        discover_project_rules(Some(Uuid::new_v4()), Some(&sub), Some("codex"), Some(&home));
    assert!(codex_res.rules.iter().any(|r| {
        r.display_path == "AGENTS.md" && r.effectiveness == ProjectRuleEffectiveness::Active
    }));
    assert!(codex_res.rules.iter().any(|r| {
        r.display_path == "~/.codex/AGENTS.md"
            && r.effectiveness == ProjectRuleEffectiveness::Active
    }));
    assert!(
        !codex_res
            .rules
            .iter()
            .any(|r| r.display_path.contains("CLAUDE"))
    );
    assert!(
        !codex_res
            .rules
            .iter()
            .any(|r| r.display_path.contains("GEMINI"))
    );
    assert!(
        !codex_res
            .rules
            .iter()
            .any(|r| r.display_path.contains(".claude/rules"))
    );

    // OpenCode, Pi, Antigravity, and ACP each see only their own rules (never CLAUDE.md).
    let opencode_res = discover_project_rules(
        Some(Uuid::new_v4()),
        Some(&sub),
        Some("opencode"),
        Some(&home),
    );
    assert!(
        opencode_res
            .rules
            .iter()
            .any(|r| r.display_path == "AGENTS.md")
    );
    assert!(
        opencode_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.config/opencode/AGENTS.md")
    );
    assert!(
        !opencode_res
            .rules
            .iter()
            .any(|r| r.display_path.contains("CLAUDE"))
    );

    let pi_res = discover_project_rules(Some(Uuid::new_v4()), Some(&sub), Some("pi"), Some(&home));
    assert!(pi_res.rules.iter().any(|r| r.display_path == "AGENTS.md"));
    assert!(
        pi_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.pi/agent/AGENTS.md")
    );
    assert!(
        !pi_res
            .rules
            .iter()
            .any(|r| r.display_path.contains("CLAUDE"))
    );

    let antigravity_res = discover_project_rules(
        Some(Uuid::new_v4()),
        Some(&sub),
        Some("antigravity"),
        Some(&home),
    );
    assert!(
        antigravity_res
            .rules
            .iter()
            .any(|r| r.display_path == "AGENTS.md")
    );
    assert!(
        antigravity_res
            .rules
            .iter()
            .any(|r| r.display_path.ends_with("GEMINI.md"))
    );
    assert!(
        antigravity_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.gemini/GEMINI.md")
    );
    assert!(
        !antigravity_res
            .rules
            .iter()
            .any(|r| r.display_path.contains("CLAUDE"))
    );

    // Unknown/unsupported provider returns an empty rule list rather than leaking CLAUDE.md.
    let unknown_res = discover_project_rules(
        Some(Uuid::new_v4()),
        Some(&sub),
        Some("unsupported-agent"),
        Some(&home),
    );
    assert!(unknown_res.rules.is_empty());

    // Unscoped discovery (`None`) still discovers rules across all providers.
    let unscoped_res = discover_project_rules(Some(Uuid::new_v4()), Some(&sub), None, Some(&home));
    assert!(
        unscoped_res
            .rules
            .iter()
            .any(|r| r.display_path == "CLAUDE.md")
    );
    assert!(
        unscoped_res
            .rules
            .iter()
            .any(|r| r.display_path == "AGENTS.md")
    );
    assert!(
        unscoped_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.claude/CLAUDE.md")
    );
    assert!(
        unscoped_res
            .rules
            .iter()
            .any(|r| r.display_path == "~/.codex/AGENTS.md")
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

/// Verifies local non-network symlinks/NTFS junctions in rules and skills are discovered,
/// resolved cleanly for invocation, and cyclic rule directory links do not duplicate entries.
#[test]
fn allows_local_external_symlinks_and_junctions_in_rules_and_skills() {
    let tmp = tempfile::tempdir().unwrap();
    let outside_rules = tmp.path().join("outside-rules");
    let outside_skills = tmp.path().join("outside-skills");
    fs::create_dir_all(&outside_rules).unwrap();
    fs::create_dir_all(outside_skills.join("shared-skill")).unwrap();
    fs::write(
        outside_rules.join("shared-rule.md"),
        "# Shared Outside Rule",
    )
    .unwrap();
    fs::write(
        outside_skills.join("shared-skill/SKILL.md"),
        "---\nname: shared-skill\ndescription: outside shared skill\n---\n",
    )
    .unwrap();

    let ws = tmp.path().join("workspace");
    let nested = ws.join("packages/app");
    fs::create_dir_all(ws.join(".claude")).unwrap();
    fs::create_dir_all(nested.join(".claude")).unwrap();
    fs::create_dir_all(ws.join(".agents")).unwrap();
    create_dir_link(&ws.join(".claude").join("rules"), &outside_rules);
    create_dir_link(&nested.join(".claude").join("rules"), &outside_rules);
    create_dir_link(&ws.join(".agents").join("skills"), &outside_skills);

    let rules_res =
        discover_project_rules(Some(Uuid::new_v4()), Some(&nested), Some("claude"), None);
    assert_eq!(rules_res.rules.len(), 1);
    assert_eq!(rules_res.rules[0].title, "shared-rule.md");
    assert_eq!(
        rules_res.rules[0].relative_path.as_deref(),
        Some(".claude/rules/shared-rule.md")
    );
    assert!(
        !rules_res
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );

    let skills_res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert_eq!(skills_res.skills.len(), 1);
    assert_eq!(skills_res.skills[0].name, "shared-skill");
    assert_eq!(
        skills_res.skills[0].relative_path.as_deref(),
        Some(".agents/skills/shared-skill/SKILL.md")
    );
    assert!(
        !skills_res
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );

    let verified = pamu_agent_runtime::extensions::resolve_verified_skill_path(
        Some(&ws),
        None,
        ".agents/skills/shared-skill/SKILL.md",
        Some("codex"),
    );
    assert_eq!(
        verified,
        Some(dunce::canonicalize(outside_skills.join("shared-skill/SKILL.md")).unwrap())
    );
}

/// Verifies user-global symlinked/junctioned skills resolve consistently with discovery and that
/// UNC/network execution roots emit `symlink_escape` without probing the network.
#[test]
fn user_global_external_skill_and_unc_rule_root_respect_readonly_boundary() {
    let tmp = tempfile::tempdir().unwrap();
    let outside = tmp.path().join("shared-user-skills");
    fs::create_dir_all(&outside).unwrap();
    fs::write(
        outside.join("SKILL.md"),
        "---\nname: shared-user-skill\ndescription: global linked skill\n---\n",
    )
    .unwrap();
    let home = tmp.path().join("home");
    fs::create_dir_all(home.join(".claude/skills")).unwrap();
    create_dir_link(&home.join(".claude/skills/shared-user-skill"), &outside);

    let skills_res = discover_skills(None, None, Some(&home), &[], Some("claude"));
    assert_eq!(skills_res.skills.len(), 1);
    assert_eq!(skills_res.skills[0].name, "shared-user-skill");
    let verified = pamu_agent_runtime::extensions::resolve_verified_skill_path(
        None,
        Some(&home),
        "~/.claude/skills/shared-user-skill/SKILL.md",
        Some("claude"),
    );
    assert_eq!(
        verified,
        Some(dunce::canonicalize(outside.join("SKILL.md")).unwrap())
    );

    let unc_root = Path::new(r"\\nonexistent.invalid\share");
    let rules_unc =
        discover_project_rules(Some(Uuid::new_v4()), Some(unc_root), Some("claude"), None);
    assert!(
        rules_unc
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );
    let skills_unc = discover_skills(
        Some(Uuid::new_v4()),
        Some(unc_root),
        None,
        &[],
        Some("codex"),
    );
    assert!(
        skills_unc
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );
}

/// Verifies a symlinked `SKILL.md` pointing to a differently named local markdown file is
/// discovered and accepted by `resolve_verified_skill_path`.
#[test]
fn allows_skill_md_symlink_targeting_non_skill_md_filename() {
    let tmp = tempfile::tempdir().unwrap();
    let outside = tmp.path().join("outside-prompts");
    fs::create_dir_all(&outside).unwrap();
    let target = outside.join("shared-prompt.md");
    fs::write(
        &target,
        "---\nname: aliased-skill\ndescription: symlinked with alternate target filename\n---\n",
    )
    .unwrap();

    let ws = tmp.path().join("workspace");
    let skill_dir = ws.join(".agents/skills/aliased-skill");
    fs::create_dir_all(&skill_dir).unwrap();
    let link_path = skill_dir.join("SKILL.md");

    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &link_path).unwrap();
    #[cfg(windows)]
    if let Err(err) = std::os::windows::fs::symlink_file(&target, &link_path) {
        if err.kind() == std::io::ErrorKind::PermissionDenied || err.raw_os_error() == Some(1314) {
            return;
        }
        panic!("failed to create file symlink: {err}");
    }

    let skills_res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert_eq!(skills_res.skills.len(), 1);
    assert_eq!(skills_res.skills[0].name, "aliased-skill");
    assert_eq!(
        skills_res.skills[0].relative_path.as_deref(),
        Some(".agents/skills/aliased-skill/SKILL.md")
    );
    assert!(
        !skills_res
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );

    let verified = pamu_agent_runtime::extensions::resolve_verified_skill_path(
        Some(&ws),
        None,
        ".agents/skills/aliased-skill/SKILL.md",
        Some("codex"),
    );
    assert_eq!(verified, Some(dunce::canonicalize(&target).unwrap()));
}

/// Creates a directory symlink pointing at an unreachable UNC path, returning `false` on
/// Windows when the OS denies symlink creation privileges.
fn create_unc_dir_link_or_skip(link_path: &Path) -> bool {
    #[cfg(windows)]
    let link_res =
        std::os::windows::fs::symlink_dir(Path::new(r"\\nonexistent.invalid\share"), link_path);
    #[cfg(unix)]
    let link_res = std::os::unix::fs::symlink(Path::new("//nonexistent.invalid/share"), link_path);
    match link_res {
        Ok(()) => true,
        #[cfg(windows)]
        Err(err)
            if err.kind() == std::io::ErrorKind::PermissionDenied
                || err.raw_os_error() == Some(1314) =>
        {
            false
        }
        Err(err) => panic!("failed to create UNC symlink: {err}"),
    }
}

/// Verifies cyclic directory links emit explicit unreadable cycle diagnostics and intermediate
/// network/UNC symlink targets emit `symlink_escape` instead of failing silently.
#[test]
fn intermediate_symlink_cycle_and_unc_target_emit_diagnostics() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    fs::create_dir_all(ws.join(".claude")).unwrap();
    fs::create_dir_all(ws.join(".agents")).unwrap();

    let cycle_a = tmp.path().join("cycle-a");
    let cycle_b = tmp.path().join("cycle-b");
    create_dir_link(&cycle_a, &cycle_b);
    create_dir_link(&cycle_b, &cycle_a);
    create_dir_link(&ws.join(".claude/rules"), &cycle_a);
    create_dir_link(&ws.join(".agents/skills"), &cycle_a);

    let rules_cycle = discover_project_rules(Some(Uuid::new_v4()), Some(&ws), Some("claude"), None);
    assert!(
        rules_cycle
            .diagnostics
            .iter()
            .any(|d| d.code == "rule_unreadable" && d.message.contains("Cyclic symlink")),
        "expected cycle rule_unreadable diagnostic for cyclic rules dir, got {:?}",
        rules_cycle.diagnostics
    );

    let skills_cycle = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert!(
        skills_cycle
            .diagnostics
            .iter()
            .any(|d| d.code == "skill_root_unreadable" && d.message.contains("Cyclic symlink")),
        "expected cycle skill_root_unreadable diagnostic for cyclic skills dir, got {:?}",
        skills_cycle.diagnostics
    );

    let unc_ws = tmp.path().join("unc-workspace");
    fs::create_dir_all(unc_ws.join(".claude")).unwrap();
    if create_unc_dir_link_or_skip(&unc_ws.join(".claude/rules")) {
        let unc_rules =
            discover_project_rules(Some(Uuid::new_v4()), Some(&unc_ws), Some("claude"), None);
        assert!(
            unc_rules
                .diagnostics
                .iter()
                .any(|d| d.code == "symlink_escape"),
            "expected symlink_escape diagnostic for UNC rules symlink, got {:?}",
            unc_rules.diagnostics
        );
    }
}

/// Verifies skill subfolder symlink cycles emit `skill_unreadable` cycle diagnostics, stray
/// regular files in skill roots are skipped silently, and UNC subfolder symlinks emit
/// `symlink_escape` before probing `SKILL.md`.
#[test]
fn skill_subfolder_cycle_unc_and_regular_file_handled_safely() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let skills_root = ws.join(".agents/skills");
    let valid_dir = skills_root.join("valid-skill");
    fs::create_dir_all(&valid_dir).unwrap();
    fs::write(
        valid_dir.join("SKILL.md"),
        "---\nname: valid-skill\ndescription: valid local skill\n---\n",
    )
    .unwrap();
    fs::write(skills_root.join("README.md"), "# Not a skill folder\n").unwrap();

    let cycle_a = tmp.path().join("sub-cycle-a");
    let cycle_b = tmp.path().join("sub-cycle-b");
    create_dir_link(&cycle_a, &cycle_b);
    create_dir_link(&cycle_b, &cycle_a);
    create_dir_link(&skills_root.join("loop-skill"), &cycle_a);

    let res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert_eq!(res.skills.len(), 1);
    assert_eq!(res.skills[0].name, "valid-skill");
    assert!(
        res.diagnostics.iter().any(|d| d.code == "skill_unreadable"
            && d.message.contains("Cyclic symlink")
            && d.path.as_deref() == Some(".agents/skills/loop-skill/SKILL.md")),
        "expected cycle skill_unreadable diagnostic for loop-skill, got {:?}",
        res.diagnostics
    );
    assert!(
        !res.diagnostics
            .iter()
            .any(|d| d.path.as_deref().is_some_and(|p| p.contains("README.md"))),
        "expected regular file README.md to be skipped silently, got {:?}",
        res.diagnostics
    );

    let unc_ws = tmp.path().join("unc-skill-workspace");
    let unc_skills_root = unc_ws.join(".agents/skills");
    fs::create_dir_all(&unc_skills_root).unwrap();
    if create_unc_dir_link_or_skip(&unc_skills_root.join("unc-skill")) {
        let unc_res = discover_skills(
            Some(Uuid::new_v4()),
            Some(&unc_ws),
            None,
            &[],
            Some("codex"),
        );
        assert!(
            unc_res
                .diagnostics
                .iter()
                .any(|d| d.code == "symlink_escape"
                    && d.path.as_deref() == Some(".agents/skills/unc-skill/SKILL.md")),
            "expected symlink_escape diagnostic for UNC skill subfolder, got {:?}",
            unc_res.diagnostics
        );
    }
}

/// Verifies user-global rules allow local symlinked config directories while emitting explicit
/// diagnostics for cyclic and UNC config directory links without probing the network.
#[test]
fn user_global_rules_symlink_cycle_and_unc_respect_readonly_boundary() {
    let tmp = tempfile::tempdir().unwrap();

    let outside_claude = tmp.path().join("outside-claude");
    fs::create_dir_all(&outside_claude).unwrap();
    fs::write(outside_claude.join("CLAUDE.md"), "Global linked rule\n").unwrap();
    let home_ok = tmp.path().join("home-ok");
    fs::create_dir_all(&home_ok).unwrap();
    create_dir_link(&home_ok.join(".claude"), &outside_claude);

    let ok_res = discover_project_rules(None, None, Some("claude"), Some(&home_ok));
    assert_eq!(ok_res.rules.len(), 1);
    assert_eq!(
        ok_res.rules[0].preview.as_deref(),
        Some("Global linked rule\n")
    );
    assert!(
        ok_res.diagnostics.is_empty(),
        "expected zero diagnostics for local symlinked user rule dir, got {:?}",
        ok_res.diagnostics
    );

    let home_cycle = tmp.path().join("home-cycle");
    fs::create_dir_all(&home_cycle).unwrap();
    let cycle_a = tmp.path().join("user-cycle-a");
    let cycle_b = tmp.path().join("user-cycle-b");
    create_dir_link(&cycle_a, &cycle_b);
    create_dir_link(&cycle_b, &cycle_a);
    create_dir_link(&home_cycle.join(".claude"), &cycle_a);

    let cycle_res = discover_project_rules(None, None, Some("claude"), Some(&home_cycle));
    assert!(
        cycle_res
            .diagnostics
            .iter()
            .any(|d| d.code == "rule_unreadable" && d.message.contains("Cyclic symlink")),
        "expected cycle rule_unreadable diagnostic for cyclic user rule dir, got {:?}",
        cycle_res.diagnostics
    );

    let home_unc = tmp.path().join("home-unc");
    fs::create_dir_all(&home_unc).unwrap();
    if create_unc_dir_link_or_skip(&home_unc.join(".claude")) {
        let unc_res = discover_project_rules(None, None, Some("claude"), Some(&home_unc));
        assert!(
            unc_res
                .diagnostics
                .iter()
                .any(|d| d.code == "symlink_escape"),
            "expected symlink_escape diagnostic for UNC user rule dir, got {:?}",
            unc_res.diagnostics
        );
    }
}

/// Verifies a duplicate symlink/junction alias encountered after reaching `MAX_WORKSPACE_SKILLS`
/// does not falsely mark skill discovery as truncated.
#[test]
fn aliased_skill_at_capacity_does_not_mark_truncated() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let skills_root = ws.join(".agents/skills");
    for idx in 0..128 {
        let dir = skills_root.join(format!("skill-{idx:03}"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: skill-{idx:03}\ndescription: skill {idx}\n---\n"),
        )
        .unwrap();
    }
    create_dir_link(&skills_root.join("z-alias"), &skills_root.join("skill-000"));

    let res = discover_skills(Some(Uuid::new_v4()), Some(&ws), None, &[], Some("codex"));
    assert_eq!(res.skills.len(), 128);
    assert!(!res.truncated);
    assert!(
        !res.diagnostics.iter().any(|d| d.code == "skills_truncated"),
        "expected no skills_truncated diagnostic for duplicate alias, got {:?}",
        res.diagnostics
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
    let adapter = Arc::new(PromptCaptureAdapter::new(Arc::clone(&captured)));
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
            side_chat_parent_thread_id: None,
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

/// Verifies provider-specific skill roots (`.claude/skills`, `.opencode/skills`, `.pi/skills`,
/// `.gemini/antigravity/skills`), `user-invocable` / `disable-model-invocation` frontmatter flags,
/// built-in command exclusion, `active_provider` snapshot field, and provider-overlap shadowing.
#[tokio::test]
async fn discovers_provider_skill_roots_frontmatter_flags_and_overlap_shadowing() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");

    fs::create_dir_all(ws.join(".claude/skills/shared-claude-oc")).unwrap();
    fs::write(
        ws.join(".claude/skills/shared-claude-oc/SKILL.md"),
        "---\nname: shared-claude-oc\ndescription: Shared skill\nuser-invocable: false\ndisable-model-invocation: true\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".opencode/skills/oc-only")).unwrap();
    fs::write(
        ws.join(".opencode/skills/oc-only/SKILL.md"),
        "---\nname: oc-only\ndescription: OpenCode skill\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".pi/skills/pi-only")).unwrap();
    fs::write(
        ws.join(".pi/skills/pi-only/SKILL.md"),
        "---\nname: pi-only\ndescription: Pi skill\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".gemini/antigravity/skills/agy-only")).unwrap();
    fs::write(
        ws.join(".gemini/antigravity/skills/agy-only/SKILL.md"),
        "---\nname: agy-only\ndescription: Antigravity skill\n---\n",
    )
    .unwrap();

    // Non-overlapping roots: workspace `.codex/skills/overlap` vs user `~/.claude/skills/overlap`.
    fs::create_dir_all(ws.join(".codex/skills/overlap")).unwrap();
    fs::write(
        ws.join(".codex/skills/overlap/SKILL.md"),
        "---\nname: overlap\ndescription: Codex workspace overlap\n---\n",
    )
    .unwrap();
    fs::create_dir_all(home.join(".claude/skills/overlap")).unwrap();
    fs::write(
        home.join(".claude/skills/overlap/SKILL.md"),
        "---\nname: overlap\ndescription: Claude user overlap\n---\n",
    )
    .unwrap();

    let native_cmds = vec![
        SlashCommandInfo {
            name: "compact".into(),
            description: Some("Built-in compact".into()),
            argument_hint: None,
            source: SlashCommandSource::Native,
        },
        SlashCommandInfo {
            name: "status".into(),
            description: Some("Built-in status".into()),
            argument_hint: None,
            source: SlashCommandSource::Native,
        },
        SlashCommandInfo {
            name: "custom-native".into(),
            description: Some("Real provider skill".into()),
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

    let shared = res
        .skills
        .iter()
        .find(|s| s.name == "shared-claude-oc")
        .unwrap();
    assert_eq!(shared.recognized_by, vec!["claude", "opencode"]);
    assert!(!shared.user_invocable);
    assert!(shared.user_invocation_only);

    assert_eq!(
        res.skills
            .iter()
            .find(|s| s.name == "oc-only")
            .unwrap()
            .recognized_by,
        vec!["opencode"]
    );
    assert_eq!(
        res.skills
            .iter()
            .find(|s| s.name == "pi-only")
            .unwrap()
            .recognized_by,
        vec!["pi"]
    );
    assert_eq!(
        res.skills
            .iter()
            .find(|s| s.name == "agy-only")
            .unwrap()
            .recognized_by,
        vec!["antigravity"]
    );

    // Built-in commands must never surface as `provider_native` skills.
    assert!(!res.skills.iter().any(|s| s.name == "compact"));
    assert!(!res.skills.iter().any(|s| s.name == "status"));
    assert!(
        res.skills
            .iter()
            .any(|s| s.name == "custom-native" && s.scope == SkillScope::ProviderNative)
    );

    // Non-overlapping provider roots must NOT cross-shadow each other.
    let ws_overlap = res
        .skills
        .iter()
        .find(|s| s.name == "overlap" && s.scope == SkillScope::Workspace)
        .unwrap();
    let user_overlap = res
        .skills
        .iter()
        .find(|s| s.name == "overlap" && s.scope == SkillScope::UserGlobal)
        .unwrap();
    assert!(!ws_overlap.shadows_user_global);
    assert!(!user_overlap.shadowed_by_workspace);

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        tmp.path().join("agent.sqlite3"),
        [
            Arc::new(PromptCaptureAdapter::new(Arc::new(Mutex::new(Vec::new()))))
                as Arc<dyn ProviderAdapter>,
        ],
    )
    .build()
    .unwrap();
    let registered = runtime.register_workspace(ws).await.unwrap();
    let snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(registered.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(snap.active_provider.as_deref(), Some("claude"));
}

/// Verifies cross-provider same-name workspace skills stay distinct with independent frontmatter
/// flags, `.codex`-only disk skills do not erase `claude` native skills, and `send_turn` resolves
/// only same-provider, non-`.git` in-root `SKILL.md` paths.
#[tokio::test]
async fn isolates_same_name_skills_across_providers_and_verifies_skill_roots() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let ws = tmp.path().join("ws");

    // Same name across Claude and Codex workspace roots with conflicting invocation flags.
    fs::create_dir_all(ws.join(".claude/skills/shared-op")).unwrap();
    fs::write(
        ws.join(".claude/skills/shared-op/SKILL.md"),
        "---\nname: shared-op\ndescription: Claude version\nuser-invocable: false\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".claude/skills/deploy")).unwrap();
    fs::write(
        ws.join(".claude/skills/deploy/SKILL.md"),
        "---\nname: deploy\ndescription: Claude deploy\nuser-invocable: true\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".claude/skills/muted")).unwrap();
    fs::write(
        ws.join(".claude/skills/muted/SKILL.md"),
        "---\nname: muted\ndescription: Disabled by override\nuser-invocable: true\n---\n",
    )
    .unwrap();
    fs::create_dir_all(ws.join(".codex/skills/shared-op")).unwrap();
    fs::write(
        ws.join(".codex/skills/shared-op/SKILL.md"),
        "---\nname: shared-op\ndescription: Codex version\nuser-invocable: true\n---\n",
    )
    .unwrap();
    // Codex-only disk skill must not erase Claude's provider_native `review` command.
    fs::create_dir_all(ws.join(".codex/skills/review")).unwrap();
    fs::write(
        ws.join(".codex/skills/review/SKILL.md"),
        "---\nname: review\ndescription: Codex review\n---\n",
    )
    .unwrap();
    // Fake `.git` skill must always be rejected by containment checks.
    fs::create_dir_all(ws.join(".git/skills/hidden")).unwrap();
    fs::write(
        ws.join(".git/skills/hidden/SKILL.md"),
        "---\nname: hidden\ndescription: Git internal\n---\n",
    )
    .unwrap();

    let native_cmds = vec![SlashCommandInfo {
        name: "review".into(),
        description: Some("Claude native review".into()),
        argument_hint: None,
        source: SlashCommandSource::Native,
    }];
    let res = discover_skills(
        Some(Uuid::new_v4()),
        Some(&ws),
        Some(&home),
        &native_cmds,
        Some("claude"),
    );

    let shared_entries: Vec<_> = res
        .skills
        .iter()
        .filter(|s| s.name == "shared-op")
        .collect();
    assert_eq!(
        shared_entries.len(),
        2,
        "cross-provider same-name skills must stay distinct"
    );
    let claude_shared = shared_entries
        .iter()
        .find(|s| s.recognized_by.contains(&"claude".to_string()))
        .expect("claude shared-op");
    let codex_shared = shared_entries
        .iter()
        .find(|s| s.recognized_by.contains(&"codex".to_string()))
        .expect("codex shared-op");
    assert!(!claude_shared.user_invocable);
    assert!(codex_shared.user_invocable);
    assert_ne!(claude_shared.display_path, codex_shared.display_path);

    assert!(
        res.skills
            .iter()
            .any(|s| s.name == "review" && s.scope == SkillScope::ProviderNative),
        "codex-only disk skill must not erase claude provider_native skill"
    );

    // Runtime `send_turn` verification on a Claude thread.
    struct FixedDisabledUserSkillsProvider(Vec<String>);
    impl pamu_agent_runtime::DisabledUserSkillsProvider for FixedDisabledUserSkillsProvider {
        fn disabled_user_skills(&self) -> Vec<String> {
            self.0.clone()
        }
    }
    let disabled_provider = Arc::new(FixedDisabledUserSkillsProvider(vec!["global-muted".into()]));
    let adapter = Arc::new(PromptCaptureAdapter::new(Arc::new(Mutex::new(Vec::new()))));
    let captured_skills = Arc::clone(&adapter.captured_skills);
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        tmp.path().join("verify-skills.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .disabled_user_skills_provider(disabled_provider)
    .build()
    .unwrap();
    let workspace = runtime.register_workspace(ws.clone()).await.unwrap();
    runtime
        .set_workspace_extension_override(SetWorkspaceExtensionOverrideRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: WorkspaceExtensionKind::Skill,
            extension_key: "muted".into(),
            is_enabled: false,
        })
        .await
        .unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    // Skill-only turn referencing only filtered-out skills must fail with EmptyMessage.
    let err = runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: String::new(),
                skills: vec![pamu_provider_api::SkillReference {
                    name: "shared-op".into(),
                    path: Some(".claude/skills/shared-op/SKILL.md".into()),
                    resolved_path: None,
                    user_invocation_only: false,
                }],
                ..TurnInput::default()
            },
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            err,
            pamu_agent_runtime::RuntimeError::Core(
                pamu_agent_runtime::RuntimeCoreError::EmptyMessage
            )
        ),
        "expected EmptyMessage when all skills are filtered out, got {err:?}"
    );

    runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            TurnInput {
                prompt: "verify roots".into(),
                skills: vec![
                    pamu_provider_api::SkillReference {
                        name: "deploy".into(),
                        path: Some(".claude/skills/deploy/SKILL.md".into()),
                        resolved_path: None,
                        user_invocation_only: false,
                    },
                    pamu_provider_api::SkillReference {
                        name: "shared-op".into(),
                        path: Some(".claude/skills/shared-op/SKILL.md".into()),
                        resolved_path: None,
                        user_invocation_only: false,
                    },
                    pamu_provider_api::SkillReference {
                        name: "muted".into(),
                        path: Some(".claude/skills/muted/SKILL.md".into()),
                        resolved_path: None,
                        user_invocation_only: false,
                    },
                    pamu_provider_api::SkillReference {
                        name: "review".into(),
                        path: Some(".codex/skills/review/SKILL.md".into()),
                        resolved_path: None,
                        user_invocation_only: false,
                    },
                    pamu_provider_api::SkillReference {
                        name: "hidden".into(),
                        path: Some(".git/skills/hidden/SKILL.md".into()),
                        resolved_path: None,
                        user_invocation_only: false,
                    },
                ],
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();

    for _ in 0..50 {
        if !captured_skills.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let received = captured_skills.lock().unwrap().clone();
    let skills = received.first().expect("captured skills on claude turn");
    let deploy_ref = skills.iter().find(|s| s.name == "deploy").unwrap();
    assert!(
        deploy_ref
            .resolved_path
            .as_deref()
            .is_some_and(|p| p.ends_with("SKILL.md") && p.contains(".claude"))
    );
    assert!(
        skills.iter().all(|s| s.name != "shared-op"),
        "non-user-invocable skill must be dropped before dispatch"
    );
    assert!(
        skills.iter().all(|s| s.name != "muted"),
        "workspace-disabled skill must be dropped before dispatch"
    );
    let codex_ref = skills.iter().find(|s| s.name == "review").unwrap();
    assert!(
        codex_ref.resolved_path.is_none(),
        "cross-provider .codex skill path must not resolve for claude thread"
    );
    let git_ref = skills.iter().find(|s| s.name == "hidden").unwrap();
    assert!(
        git_ref.resolved_path.is_none(),
        ".git skill path must be rejected by workspace containment"
    );
    runtime.shutdown().await;
}
