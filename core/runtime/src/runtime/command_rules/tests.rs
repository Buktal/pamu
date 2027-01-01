//! Unit tests for strict shell parsing, rule precedence, ReadOnly override, and provider option selection.

use pamu_provider_api::{
    InteractionOption, InteractionOptionKind, InteractionReply, PermissionMode,
};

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
        kind: None,
    }
}

fn typed_opt(id: &str, label: &str, kind: InteractionOptionKind) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: None,
        kind: Some(kind),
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
        None,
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
        None,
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
        None,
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
        None,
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
        None,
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
                    None,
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
        None,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(wrapped, CommandRuleDecision::Deny { .. }));

    let env_prefixed = evaluate_approval_command_rules(
        "Command",
        "FOO=1 /bin/rm -rf /tmp/x",
        None,
        &claude_options(),
        PermissionMode::Ask,
        &rules,
    );
    assert!(matches!(env_prefixed, CommandRuleDecision::Deny { .. }));
}

#[test]
fn non_command_approvals_are_ignored() {
    assert_eq!(
        extract_approval_command(
            "Write",
            r#"{"file_path":"/tmp/a.txt","content":"hi"}"#,
            None
        ),
        None
    );
    assert_eq!(
        extract_approval_command("WebFetch", r#"{"url":"https://example.com"}"#, None),
        None
    );
    assert_eq!(
        extract_approval_command("Bash", r#"{"command":""}"#, None),
        None
    );
    assert_eq!(
        extract_approval_command("Bash", "reason line\nrm -rf /", None),
        None
    );
    assert_eq!(
        extract_approval_command("Custom tool", "prose", Some("git status")),
        Some("git status".to_string())
    );
}

#[test]
fn hardens_shell_bypasses_and_typed_option_selection() {
    let allow_rules = vec![
        rule("1", CommandRuleEffect::Allow, "echo"),
        rule("2", CommandRuleEffect::Allow, "rm"),
    ];
    for cmd in [
        r#"{"command":"echo $'\\x72m'"}"#,
        r#"{"command":"echo ${IFS}hi"}"#,
        r#"{"command":"FOO=1 eval \"echo hi\""}"#,
        r#"{"command":"echo hi # comment"}"#,
        r#"{"command":"echo {a,b}"}"#,
        r#"{"command":"powershell -Command echo hi"}"#,
        r#"{"command":"env FOO=1 echo hi"}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Bash",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &allow_rules,
                ),
                CommandRuleDecision::Ask
            ),
            "expected fail-closed Ask for {cmd}"
        );
    }

    let deny_rules = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        r#"{"command":"bash -ce 'rm -rf /tmp/x'"}"#,
        r#"{"command":"sh -c -- 'rm -rf /tmp/x'"}"#,
        r#"{"command":"C:\\Windows\\System32\\cmd.exe /c \"rm -rf /tmp/x\""}"#,
        r#"{"command":"env FOO=1 rm -rf /tmp/x"}"#,
        r#"{"command":"sudo -u root rm -rf /tmp/x"}"#,
        r#"{"command":"command -- rm -rf /tmp/x"}"#,
        r#"{"command":"timeout 5 rm -rf /tmp/x"}"#,
        r#"{"command":"powershell -Command \"rm -rf /tmp/x\""}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Bash",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rules,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    // Persistent untyped scopes must never match allow-once fallback; typed kind takes precedence.
    let persistent_only = vec![
        opt("allow_workspace", "Allow for workspace"),
        opt("trust_cmd", "Trust this command"),
        opt("allow_project", "允许此项目"),
    ];
    assert_eq!(select_allow_once_option_id(&persistent_only), None);

    let typed_localized = vec![
        typed_opt("custom_1", "始终放行", InteractionOptionKind::AllowOnce),
        typed_opt("custom_2", "Allow once", InteractionOptionKind::AllowAlways),
        typed_opt("custom_3", "OK", InteractionOptionKind::DenyOnce),
    ];
    assert_eq!(
        select_allow_once_option_id(&typed_localized).as_deref(),
        Some("custom_1")
    );
    assert_eq!(
        select_deny_option_id(&typed_localized).as_deref(),
        Some("custom_3")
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

#[test]
fn windows_drive_paths_quoted_wildcards_and_malformed_patterns() {
    let deny_unquoted = vec![rule("1", CommandRuleEffect::Deny, r"C:\tools\danger.exe")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r"C:\tools\danger.exe --force",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_unquoted,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let deny_quoted = vec![rule(
        "2",
        CommandRuleEffect::Deny,
        r"'C:\Windows\System32\cmd.exe' /c",
    )];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r"C:\Windows\System32\cmd.exe /c whoami",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_quoted,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let allow_wildcard = vec![rule("3", CommandRuleEffect::Allow, "git status *")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"git status --short"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_wildcard,
        ),
        CommandRuleDecision::Allow { .. }
    ));

    let malformed_deny = vec![rule("4", CommandRuleEffect::Deny, "git \"unclosed")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"git status"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &malformed_deny,
        ),
        CommandRuleDecision::Ask
    ));
}

#[test]
fn deny_rule_survives_launcher_shell_wrappers_and_env_split_string() {
    let rules = vec![rule("1", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        r#"env bash -c "rm -rf /tmp/x""#,
        r#"sudo sh -c "rm -rf /tmp/x""#,
        r#"timeout 5 bash -c "rm -rf /tmp/x""#,
        r#"env -S "rm -rf /tmp/x""#,
        r#"env --split-string="rm -rf /tmp/x""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &rules,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
}

#[test]
fn deny_always_kind_never_matches_deny_once_selector() {
    let options = vec![
        typed_opt("allow", "Allow once", InteractionOptionKind::AllowOnce),
        typed_opt(
            "deny_always",
            "Always reject",
            InteractionOptionKind::DenyAlways,
        ),
        typed_opt("deny_once", "Reject once", InteractionOptionKind::DenyOnce),
    ];
    assert_eq!(
        select_deny_option_id(&options).as_deref(),
        Some("deny_once")
    );

    let only_always = vec![
        typed_opt("allow", "Allow once", InteractionOptionKind::AllowOnce),
        typed_opt(
            "deny_always",
            "Always reject",
            InteractionOptionKind::DenyAlways,
        ),
    ];
    assert_eq!(select_deny_option_id(&only_always), None);
}

#[test]
fn rule_tokenizer_preserves_hash_and_quoted_wildcards() {
    // `#` stays literal in allow and deny rules (no POSIX comment truncation).
    let allow_hash = vec![rule("1", CommandRuleEffect::Allow, "git commit -m #wip")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"git commit -m 'anything'"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_hash,
        ),
        CommandRuleDecision::Ask
    ));
    let deny_hash = vec![rule("2", CommandRuleEffect::Deny, "git commit -m #secret")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"git commit -m safe"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_hash,
        ),
        CommandRuleDecision::Ask
    ));

    // Quoted `"a*"` stays literal and never widens allow rules.
    let allow_literal_star = vec![rule("3", CommandRuleEffect::Allow, r#"echo "a*""#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"echo abc"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_literal_star,
        ),
        CommandRuleDecision::Ask
    ));

    // Multi-line details never auto-allow.
    let allow_echo = vec![rule("8", CommandRuleEffect::Allow, "echo")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            "echo ok\necho two",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_echo,
        ),
        CommandRuleDecision::Ask
    ));
}

#[test]
fn deny_rules_handle_windows_paths_and_sudo_env_flags() {
    // Boolean sudo flags, combined `env -iS`, double-quoted cmd.exe, UNC, mid-token drive paths, and trailing `\"`.
    let deny_rm = vec![rule("4", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        "sudo -n rm -rf /tmp/x",
        "sudo -k rm -rf /tmp/x",
        "sudo -s rm -rf /tmp/x",
        r#"env -iS "rm -rf /tmp/x""#,
        r#""C:\Windows\System32\cmd.exe" /c "rm -rf /tmp/x""#,
        "echo ok\nrm -rf /tmp/x",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    let deny_mid = vec![rule(
        "5",
        CommandRuleEffect::Deny,
        r"runner --bin=C:\tools\danger.exe",
    )];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"runner '--bin=C:\tools\danger.exe'"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_mid,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let deny_unc = vec![rule(
        "6",
        CommandRuleEffect::Deny,
        r"\\server\share\danger.exe",
    )];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r"\\server\share\danger.exe",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_unc,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let deny_trailing = vec![rule("7", CommandRuleEffect::Deny, r#"ls "C:\tools\""#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"ls 'C:\tools\'"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_trailing,
        ),
        CommandRuleDecision::Deny { .. }
    ));
}

#[test]
fn round4_windows_paths_quoted_cmd_and_launcher_flags_match_deny_rules() {
    let deny_danger = vec![
        rule("d1", CommandRuleEffect::Deny, r"tools\danger.exe"),
        rule("d2", CommandRuleEffect::Deny, r".\danger.exe"),
        rule("d3", CommandRuleEffect::Deny, r"..\bin\rm.exe"),
        rule("d4", CommandRuleEffect::Deny, "rm -rf /"),
        rule("d5", CommandRuleEffect::Deny, "rm -rf /tmp/x"),
        rule("d6", CommandRuleEffect::Deny, "whoami"),
    ];
    for cmd in [
        r"tools\danger.exe",
        r#""tools\danger.exe""#,
        r".\danger.exe",
        r"..\bin\rm.exe",
        r"r\m -rf /",
        r#"cmd.exe /c"rm -rf /tmp/x""#,
        "cmd /cwhoami",
        r#"ls "C:\tools\";rm -rf /"#,
        r#"ls "C:\tools\"&&rm -rf /"#,
        "env --chdir /tmp rm -rf /",
        "env --unset PATH rm -rf /",
        "sudo -nu root rm -rf /",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_danger,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
}

#[test]
fn round5_utf8_cmd_getopt_wrappers_and_shell_env_flags() {
    let deny_rules = vec![
        rule("d1", CommandRuleEffect::Deny, "rm -rf /"),
        rule("d2", CommandRuleEffect::Deny, "中文"),
    ];
    for cmd in [
        "cmd.exe /c中文",
        "sudo -uroot rm -rf /",
        "nice -n10 rm -rf /",
        "env -uS rm -rf /",
        r#"env -S "rm -rf" /"#,
        r#"env -S "sh -c" "rm -rf /""#,
        "bash --rcfile /tmp/rc -c 'rm -rf /'",
        "bash -O extglob -c 'rm -rf /'",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rules,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    // Non-flag UTF-8 cmd argument must not panic.
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            "cmd.exe 中文",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_rules,
        ),
        CommandRuleDecision::Ask
    ));

    // Leading env assignments or non-basic shell flags must never auto-allow.
    let allow_rules = vec![rule("a1", CommandRuleEffect::Allow, "cargo test")];
    for cmd in [
        r#"BASH_ENV=/tmp/e.sh bash -c "cargo test""#,
        r#"bash --rcfile /tmp/rc -c "cargo test""#,
        r#"bash -O extglob -c "cargo test""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &allow_rules,
                ),
                CommandRuleDecision::Ask
            ),
            "expected Ask for {cmd}"
        );
    }
}

#[test]
fn round6_escaped_wildcards_subshell_splits_and_posix_option_clusters() {
    // Backslash-escaped `*` stays literal and never becomes a fail-open wildcard allow rule.
    let escaped_allow = vec![
        rule("e1", CommandRuleEffect::Allow, r"echo a\*"),
        rule("e2", CommandRuleEffect::Allow, r"echo \*"),
    ];
    for cmd in [
        r#"{"command":"echo anything"}"#,
        r#"{"command":"echo secret"}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Bash",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &escaped_allow,
                ),
                CommandRuleDecision::Ask
            ),
            "expected Ask for {cmd}"
        );
    }
    let mixed_wildcard = vec![rule("e3", CommandRuleEffect::Allow, r#"echo "foo"*"#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"echo foobar"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &mixed_wildcard,
        ),
        CommandRuleDecision::Allow { .. }
    ));

    // Subshell/backtick command substitutions split segments for deny matching, and POSIX -o/-O clusters unwrap.
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf /")];
    for cmd in [
        "echo $(rm -rf /)",
        "echo `rm -rf /`",
        "bash -eo pipefail -c 'rm -rf /'",
        "bash -eO extglob -c 'rm -rf /'",
        "bash -co pipefail 'rm -rf /'",
        "bash +eo pipefail -c 'rm -rf /'",
        "sh -onoclobber -c 'rm -rf /'",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
}

#[test]
fn round7_dangling_flags_substitutions_ansic_and_windows_wrappers() {
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];

    // Round 7: dangling launcher value flags never panic out of bounds.
    for dangling in [
        "sudo -u",
        "sudo -iu",
        "env -u",
        "env -iu",
        "nice -n",
        "timeout -k",
        "xargs -I",
    ] {
        assert!(matches!(
            evaluate_approval_command_rules(
                "Command",
                dangling,
                None,
                &claude_options(),
                PermissionMode::Ask,
                &deny_rm,
            ),
            CommandRuleDecision::Ask
        ));
    }

    // Round 7: double-quoted substitutions, ANSI-C quoting, and quoted cmd/powershell payloads trigger Deny.
    for bypass_attempt in [
        r#"echo "$(rm -rf /)""#,
        "echo \"`rm -rf /`\"",
        r"echo $'\''; rm -rf /",
        r"echo $'\\'; rm -rf /",
        r#"cmd.exe /c bash -c "rm -rf /""#,
        r#"powershell -Command bash -c "rm -rf /""#,
        r#"pwsh -Comm "rm -rf /""#,
        r#"powershell -Com "rm -rf /""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    bypass_attempt,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {bypass_attempt}"
        );
    }
}

#[test]
fn round8_backtick_escaped_quotes_exec_a_posix_o_clusters_and_win_depth() {
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];

    for cmd in [
        r#"echo "`bash -c \"rm -rf /\"`""#,
        r#"echo "`sh -c \"rm -rf /\"`""#,
        "exec -a fake rm -rf /",
        r#"sh -coerrexit "rm -rf /""#,
        r"tools\cmd.exe /c tools\cmd.exe /c tools\cmd.exe /c tools\cmd.exe /c tools\cmd.exe /c echo ok",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    for ask_cmd in ["exec -a", "sh -onoclobber"] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    ask_cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Ask
            ),
            "expected Ask for {ask_cmd}"
        );
    }
}

#[test]
fn round9_trailing_posix_flags_eval_and_deny_detail_extraction() {
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];

    for cmd in [
        r#"bash -c -e "rm -rf /""#,
        r#"sh -c -x "rm -rf /""#,
        r#"bash -c -o pipefail "rm -rf /""#,
        r#"bash -c -e -- "rm -rf /""#,
        r#"eval "rm -rf /""#,
        r#"eval -- "rm -rf /""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    // Explicit safe command must not mask a denied command carried inside JSON detail/resources.
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"{"command":"ls","resources":["rm -rf /tmp/foo"]}"#,
            Some("ls"),
            &claude_options(),
            PermissionMode::Ask,
            &deny_rm,
        ),
        CommandRuleDecision::Deny { .. }
    ));
}

#[test]
fn round10_posix_short_l_and_x_flags_fail_closed_under_allow_rule() {
    let allow_echo = vec![rule("a1", CommandRuleEffect::Allow, "echo")];
    for cmd in [r#"bash -lc "echo hi""#, r#"sh -xc "echo hi""#] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &allow_echo,
                ),
                CommandRuleDecision::Ask
            ),
            "expected Ask for {cmd}"
        );
    }
}

#[test]
fn round10_json_argv_array_triggers_deny_rule() {
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];
    for detail in [
        r#"{"command":["rm","-rf","/"]}"#,
        r#"{"command":["bash","-c","rm -rf /"]}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    detail,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { matched_pattern, .. } if matched_pattern == "rm -rf"
            ),
            "expected Deny for {detail}"
        );
    }
}

#[test]
fn round10_depth_limit_deny_uses_sentinel_not_unrelated_rule_pattern() {
    let deny_unrelated = vec![rule("d1", CommandRuleEffect::Deny, "git push")];
    let nested = r#"sh -c "sh -c \"sh -c \\\"sh -c \\\\\\\"sh -c \\\\\\\\\\\\\\\"echo hi\\\\\\\\\\\\\\\"\\\\\\\"\\\"\"" "#;
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            nested,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_unrelated,
        ),
        CommandRuleDecision::Deny { matched_pattern, .. }
            if matched_pattern == super::DEPTH_LIMIT_DENY_REASON
    ));
}

#[test]
fn round11_relative_windows_backslash_deny_rule_matches_quoted_argv_and_abs_without_false_positive()
{
    let only_tools_danger = vec![rule("d1", CommandRuleEffect::Deny, r"tools\danger.exe")];
    for cmd in [
        r"tools\danger.exe",
        r#""tools\danger.exe""#,
        r#"{"command":["tools\\danger.exe"]}"#,
        r"C:\repo\tools\danger.exe",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &only_tools_danger,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            "toolsdanger.exe",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &only_tools_danger,
        ),
        CommandRuleDecision::Ask
    ));

    let only_py_wipe = vec![rule(
        "d2",
        CommandRuleEffect::Deny,
        r"python scripts\wipe.py",
    )];
    for cmd in [
        r#"python "scripts\wipe.py""#,
        r"python 'scripts\wipe.py'",
        r"python scripts\wipe.py",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &only_py_wipe,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
}

#[test]
fn round11_untyped_allow_once_rejects_camelcase_persistent_ids() {
    for id in [
        "allowAlways",
        "allowSession",
        "allowForever",
        "allowWorkspace",
    ] {
        assert_eq!(
            select_allow_once_option_id(&[opt(id, "Allow")]),
            None,
            "camelCase persistent option {id} must not classify as allow-once"
        );
    }
}

#[test]
fn round12_exe_wrappers_path_prefixed_wildcards_and_tool_kind_classification() {
    let deny_rm = vec![rule("d1", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        r#"bash.exe -c "rm -rf /tmp/x""#,
        r#"sh.exe -c "rm -rf /tmp/x""#,
        r#"env.exe -S "rm -rf /tmp/x""#,
        r#"busybox.exe sh -c "rm -rf /tmp/x""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for .exe wrapper {cmd}"
        );
    }

    let deny_prefix = vec![rule("d2", CommandRuleEffect::Deny, r"C:\Tools\wipe*")];
    for matched in [r"c:\tools\wipe.exe", r"c:/tools/wipe-all.exe"] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    matched,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_prefix,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for path-prefixed wildcard {matched}"
        );
    }
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r"C:\Other\wipe.exe",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_prefix,
        ),
        CommandRuleDecision::Ask
    ));

    for title in ["run_shell_command", "pwsh"] {
        assert_eq!(
            extract_approval_command(title, "echo ok", None),
            Some("echo ok".to_string()),
            "expected {title} to classify as command approval via classify_tool_kind"
        );
    }

    assert_eq!(select_deny_option_id(&[opt("denyAlways", "Deny")]), None);
    assert_eq!(
        select_deny_option_id(&[opt("reject_always", "Always reject")]),
        None
    );
}

#[test]
fn round13_argv_windows_backslash_case_in_sub_and_positional_powershell_deny() {
    let deny_tools = vec![rule("d1", CommandRuleEffect::Deny, r"tools\danger.exe")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"{"command":["cmd.exe","/c","tools\\danger.exe -f"]}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_tools,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let deny_wipe = vec![rule("d2", CommandRuleEffect::Deny, r"scripts\wipe.py")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"{"command":["powershell","-Command","scripts\\wipe.py --yes"]}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_wipe,
        ),
        CommandRuleDecision::Deny { .. }
    ));

    let deny_rm = vec![rule("d3", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        r#"echo "$(case x in a) rm -rf / ;; esac)""#,
        r#"echo "$(case x in (a) echo ok ;; esac)" ; rm -rf /"#,
        "echo \"$(echo hi # (\n)\" ; rm -rf /",
        r#"echo "$(unbalanced (" ; rm -rf /"#,
        r#"pwsh -NoProfile "rm -rf /""#,
        r#"powershell "rm -rf /""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }
}

#[test]
fn leading_redirections_and_shell_prefixes_match_deny_rules() {
    let deny_echo = vec![rule("d1", CommandRuleEffect::Deny, "echo")];
    for cmd in [
        ">/dev/null echo hello",
        "> /dev/null echo hello",
        "2>/dev/null echo hello",
        "&>/dev/null echo hello",
        "&>>/dev/null echo hello",
        "</dev/null echo hello",
        "1>&2 echo hello",
        "2>&1 echo hello",
        ">|/dev/null echo hello",
        ">>/dev/null echo hello",
        "<>/dev/null echo hello",
        "<&0 echo hello",
        r#"<<<"input" echo hello"#,
        r#"> "/dev/null" 2>&1 echo hello"#,
        "> '/dev/null' echo hello",
        r"> $'/dev/null' echo hello",
        "! echo hello",
        "time echo hello",
        "time -p echo hello",
        "time -- echo hello",
        "/usr/bin/time -p echo hello",
        "if true; then echo hello; fi",
        "if echo hello; then true; fi",
        "else echo hello",
        "elif echo hello",
        "while echo hello; do true; done",
        "until echo hello; do true; done",
        "do echo hello",
        "builtin echo hello",
        "builtin -- echo hello",
        "coproc echo hello",
        "coproc myproc { echo hello; }",
        "coproc myproc (echo hello)",
        "coproc myproc if echo hello; then true; fi",
        "! 2>/dev/null time builtin echo hello",
        "! time >/dev/null builtin echo hello",
        "bash -c 'if true; then ! 2>/dev/null time builtin echo hello; fi'",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_echo,
                ),
                CommandRuleDecision::Deny { matched_pattern, .. } if matched_pattern == "echo"
            ),
            "expected Deny matching 'echo' for {cmd}"
        );
    }
}

#[test]
fn redirection_edge_cases_preserve_non_fd_tokens_quotes_and_embedded_substitutions() {
    // Non-numeric token attached to `>` stays at index 0; redirection target is not a command.
    let deny_foo = vec![rule("d1", CommandRuleEffect::Deny, "foo")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            "foo>bar",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_foo,
        ),
        CommandRuleDecision::Deny { .. }
    ));
    let deny_bar = vec![rule("d2", CommandRuleEffect::Deny, "bar")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            "foo>bar",
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_bar,
        ),
        CommandRuleDecision::Ask
    ));

    // Embedded substitutions inside redirection targets and process substitutions still trigger Deny.
    let deny_rm = vec![rule("d3", CommandRuleEffect::Deny, "rm -rf")];
    for cmd in [
        ">/tmp/$(rm -rf /) echo hello",
        r#">"/tmp/$(rm -rf /)" echo hello"#,
        ">/tmp/`rm -rf /` echo hello",
        "echo >$(rm -rf /) hi",
        "cat <(rm -rf /)",
        "echo hi >(rm -rf /)",
        "echo hi >; rm -rf /",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rm,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for {cmd}"
        );
    }

    // Quoted `>` is a literal argument, not a redirection, so Allow still succeeds.
    let allow_echo = vec![rule("a1", CommandRuleEffect::Allow, "echo")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"echo \">\" hello"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_echo,
        ),
        CommandRuleDecision::Allow { .. }
    ));

    // Redirections and unwrapped shell prefixes always remain fail-closed (`Ask`) under Allow rules.
    for cmd in [
        ">/dev/null echo hello",
        "2>/dev/null echo hello",
        "&>/dev/null echo hello",
        "! echo hello",
        "time echo hello",
        "time -p echo hello",
        "time -o",
        "if true; then echo hello; fi",
        "builtin echo hello",
        "coproc echo hello",
        "! 2>/dev/null time builtin echo hello",
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &allow_echo,
                ),
                CommandRuleDecision::Ask
            ),
            "expected fail-closed Ask for {cmd}"
        );
    }
}

#[test]
fn windows_path_quote_escapes_cannot_desync_posix_deny_or_allow() {
    let rules = vec![
        rule("a1", CommandRuleEffect::Allow, "git status"),
        rule("d1", CommandRuleEffect::Deny, "rm -rf"),
    ];

    for cmd in [
        r#"git status ".\" "; rm -rf / # ""#,
        r#"git status .\a\"; rm -rf / #""#,
        r#"git status "C:\repo\" && rm -rf / ""#,
        r#"git status "C:\repo\"; rm -rf /"#,
        r#"echo "C:\dir\"x&&rm -rf /"#,
        r#"echo x >"C:\dir\" & rm -rf /"#,
        r#"echo x >C:\nonexistent\;rm -rf /"#,
        r#"echo "a`"&rm -rf /"#,
        r#"echo > "a`"&rm -rf /"#,
        r#"echo "C:\foo\" ^;rm -rf /"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &rules,
                ),
                CommandRuleDecision::Deny { matched_pattern, .. } if matched_pattern == "rm -rf"
            ),
            "expected Deny for quote-desync payload: {cmd}"
        );
    }

    // Even without a Deny rule, cross-shell ambiguous `\"` or `\'` never auto-allows.
    let allow_only = vec![rule("a1", CommandRuleEffect::Allow, "git status")];
    for cmd in [
        r#"git status ".\" "; echo hi # ""#,
        r#"git status .\a\"; echo hi #""#,
        r#"git status "C:\repo\" && echo hi ""#,
        r#"git status .\a\' && echo hi"#,
        r"git status \; rm -rf /",
        r"git status \& del /f /q *",
        r#"git status "\$(rm -rf /)""#,
        r#"git status "\`rm -rf /\`""#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &allow_only,
                ),
                CommandRuleDecision::Ask
            ),
            "expected fail-closed Ask for cross-shell quote escape: {cmd}"
        );
    }
}

#[test]
fn windows_cmd_caret_and_powershell_backtick_obfuscation_still_match_deny() {
    let deny_rules = vec![
        rule("d1", CommandRuleEffect::Deny, "rm -rf"),
        rule("d2", CommandRuleEffect::Deny, "git push"),
    ];

    for cmd in [
        r"r^m -rf /",
        r#"cmd.exe /c "r^m -rf /""#,
        r#"cmd /r "rm -rf /""#,
        r#"cmd /d/c "rm -rf /""#,
        r#"cmd /q/s/c"rm -rf /""#,
        r#"cmd /e:on/r "rm -rf /""#,
        r#"cmd /c "echo ' & rm -rf /""#,
        r#"echo hi > ' & rm -rf /"#,
        r"rm.exe -rf /",
        r"C:\Git\cmd\git.exe push --force",
        r#""C:\Program Files\Git\cmd\git.exe" push --force"#,
        r"{fd}>/dev/null rm -rf /",
        r"cmd /c g^i^t p^u^s^h origin main",
        r#"powershell -Command "r`m -rf /""#,
        r#"pwsh -c 'r`m -rf /'"#,
        r#"pwsh -c "g`it p`ush origin main""#,
        r#"{"command":["cmd","/c","r^m -rf /"]}"#,
        r#"{"command":["pwsh","-c","r`m -rf /"]}"#,
    ] {
        assert!(
            matches!(
                evaluate_approval_command_rules(
                    "Command",
                    cmd,
                    None,
                    &claude_options(),
                    PermissionMode::Ask,
                    &deny_rules,
                ),
                CommandRuleDecision::Deny { .. }
            ),
            "expected Deny for obfuscated Windows command: {cmd}"
        );
    }
}

#[test]
fn double_quote_driver_preserves_trailing_wildcard_before_empty_quotes_and_rejects_eof_backslash() {
    // Closing an empty double-quoted segment (`foo*""`) preserves the preceding unquoted wildcard.
    let allow_empty_quote_after_wildcard =
        vec![rule("w1", CommandRuleEffect::Allow, r#"echo foo*"""#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"echo foobar"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_empty_quote_after_wildcard,
        ),
        CommandRuleDecision::Allow { .. }
    ));

    // Pushing a character inside double quotes after `*` clears `trailing_wildcard`.
    let allow_nonempty_quote_after_wildcard =
        vec![rule("w2", CommandRuleEffect::Allow, r#"echo foo*"a""#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"echo foobar"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_nonempty_quote_after_wildcard,
        ),
        CommandRuleDecision::Ask
    ));

    // A rule pattern ending with a dangling EOF backslash inside double quotes is rejected.
    let malformed_eof_backslash_deny = vec![rule("d1", CommandRuleEffect::Deny, r#"git "status\"#)];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Bash",
            r#"{"command":"git status"}"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &malformed_eof_backslash_deny,
        ),
        CommandRuleDecision::Ask
    ));

    // A command ending with a dangling EOF backslash inside double quotes fails closed under Allow
    // while still matching Deny rules on the parsed prefix.
    let allow_echo = vec![rule("a1", CommandRuleEffect::Allow, "echo")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"echo "hello\"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &allow_echo,
        ),
        CommandRuleDecision::Ask
    ));
    let deny_echo = vec![rule("d2", CommandRuleEffect::Deny, "echo")];
    assert!(matches!(
        evaluate_approval_command_rules(
            "Command",
            r#"echo "hello\"#,
            None,
            &claude_options(),
            PermissionMode::Ask,
            &deny_echo,
        ),
        CommandRuleDecision::Deny { .. }
    ));
}
