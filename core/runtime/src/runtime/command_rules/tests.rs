//! Unit tests for strict shell parsing, rule precedence, ReadOnly override, and provider option selection.

use pamu_provider_api::{InteractionOption, InteractionReply, PermissionMode};

use crate::host_contracts::{CommandRuleEffect, WorkspaceCommandRule};

use super::{
    CommandRuleDecision, evaluate_approval_command_rules, extract_approval_command,
    select_allow_once_option_id, select_deny_option_id,
};

fn rule(id: &str, effect: CommandRuleEffect, pattern: &str) -> WorkspaceCommandRule {
    WorkspaceCommandRule {
        id: id.into(),
        effect,
        pattern: pattern.into(),
        created_at: 1_700_000_000_000,
    }
}

fn opt(id: &str, label: &str) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: None,
    }
}

fn claude_options() -> Vec<InteractionOption> {
    vec![
        opt("allow", "Allow once"),
        opt("allow_session", "Allow for session"),
        opt("deny", "Deny"),
    ]
}

#[test]
fn simple_allow_rule_matches_prefix_and_selects_allow_once() {
    let rules = vec![rule("1", CommandRuleEffect::Allow, "git status")];
    let decision = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"git status --short"}"#,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(
        decision,
        CommandRuleDecision::Allow {
            matched_pattern,
            command,
            reply: InteractionReply::Choose { option_id },
        } if matched_pattern == "git status"
            && command == "git status --short"
            && option_id == "allow"
    ));
}

#[test]
fn deny_rule_takes_precedence_over_allow_rule() {
    let rules = vec![
        rule("1", CommandRuleEffect::Allow, "git"),
        rule("2", CommandRuleEffect::Deny, "git push"),
    ];
    let decision = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"git push origin main"}"#,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(
        decision,
        CommandRuleDecision::Deny {
            matched_pattern,
            command,
            reply: InteractionReply::Choose { option_id },
        } if matched_pattern == "git push"
            && command == "git push origin main"
            && option_id == "deny"
    ));
}

#[test]
fn readonly_mode_blocks_auto_allow_even_when_allow_rule_matches() {
    let rules = vec![rule("1", CommandRuleEffect::Allow, "cargo test")];
    let decision = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"cargo test"}"#,
        &claude_options(),
        PermissionMode::ReadOnly,
        &rules,
    );
    assert!(matches!(decision, CommandRuleDecision::Ask));
}

#[test]
fn chained_commands_require_every_subcommand_to_match_allow() {
    let rules = vec![rule("1", CommandRuleEffect::Allow, "git status")];
    let decision = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"git status && rm -rf /tmp/foo"}"#,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(decision, CommandRuleDecision::Ask));

    let rules_both = vec![
        rule("1", CommandRuleEffect::Allow, "git status"),
        rule("2", CommandRuleEffect::Allow, "cargo test"),
    ];
    let decision_both = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"git status && cargo test --lib"}"#,
        &claude_options(),
        PermissionMode::Ask,
        &rules_both,
    );
    assert!(matches!(decision_both, CommandRuleDecision::Allow { .. }));
}

#[test]
fn pipes_redirections_and_subshells_never_bypass_allow_rules() {
    let rules = vec![
        rule("1", CommandRuleEffect::Allow, "echo"),
        rule("2", CommandRuleEffect::Allow, "git status"),
    ];

    for cmd in [
        r#"{"command":"echo hi | sh"}"#,
        r#"{"command":"echo pwn > /etc/hosts"}"#,
        r#"{"command":"echo $(whoami)"}"#,
        r#"{"command":"echo \"`id`\""}"#,
        r#"{"command":"(git status)"}"#,
        r#"{"command":"git status &"}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Bash",
                    cmd,
                    &claude_options(),
                    PermissionMode::Ask,
                    &rules,
                ),
                CommandRuleDecision::Ask
            ),
            "expected Ask for {cmd}"
        );
    }
}

#[test]
fn deny_rule_catches_shell_wrappers_and_env_prefixed_commands() {
    let rules = vec![rule("1", CommandRuleEffect::Deny, "rm -rf")];

    let wrapped = evaluate_approval_command_rules(
        "Bash",
        r#"{"command":"bash -c 'echo ok && rm -rf /tmp/x'"}"#,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(wrapped, CommandRuleDecision::Deny { .. }));

    let env_prefixed = evaluate_approval_command_rules(
        "Command",
        "FOO=1 /bin/rm -rf /tmp/x",
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(env_prefixed, CommandRuleDecision::Deny { .. }));
}

#[test]
fn non_command_approvals_are_ignored() {
    assert_eq!(
        extract_approval_command("Write", r#"{"file_path":"/tmp/a.txt","content":"hi"}"#),
        None
    );
    assert_eq!(
        extract_approval_command("WebFetch", r#"{"url":"https://example.com"}"#),
        None
    );
}

#[test]
fn provider_option_selection_covers_all_five_adapters() {
    // Claude
    let claude = claude_options();
    assert_eq!(
        select_allow_once_option_id(&claude).as_deref(),
        Some("allow")
    );
    assert_eq!(select_deny_option_id(&claude).as_deref(), Some("deny"));

    // Codex command execution
    let codex_cmd = vec![
        opt("accept", "Allow once"),
        opt("acceptForSession", "Allow for session"),
        opt("decline", "Decline"),
        opt("cancel", "Cancel"),
    ];
    assert_eq!(
        select_allow_once_option_id(&codex_cmd).as_deref(),
        Some("accept")
    );
    assert_eq!(
        select_deny_option_id(&codex_cmd).as_deref(),
        Some("decline")
    );

    // Codex permissions approval
    let codex_perm = vec![
        opt("turn", "Allow once"),
        opt("session", "Allow for session"),
        opt("decline", "Decline"),
    ];
    assert_eq!(
        select_allow_once_option_id(&codex_perm).as_deref(),
        Some("turn")
    );
    assert_eq!(
        select_deny_option_id(&codex_perm).as_deref(),
        Some("decline")
    );

    // OpenCode
    let opencode = vec![
        opt("once", "Allow once"),
        opt("always", "Always allow"),
        opt("reject", "Reject"),
    ];
    assert_eq!(
        select_allow_once_option_id(&opencode).as_deref(),
        Some("once")
    );
    assert_eq!(select_deny_option_id(&opencode).as_deref(), Some("reject"));

    // Pi
    let pi = vec![opt("allow", "Allow"), opt("deny", "Deny")];
    assert_eq!(select_allow_once_option_id(&pi).as_deref(), Some("allow"));
    assert_eq!(select_deny_option_id(&pi).as_deref(), Some("deny"));

    // ACP
    let acp = vec![
        opt("allow_once", "Allow once"),
        opt("allow_always", "Allow always"),
        opt("reject_once", "Reject once"),
    ];
    assert_eq!(
        select_allow_once_option_id(&acp).as_deref(),
        Some("allow_once")
    );
    assert_eq!(select_deny_option_id(&acp).as_deref(), Some("reject_once"));
}
