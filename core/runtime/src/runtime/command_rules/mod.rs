//! Per-workspace command allow/deny rule evaluation engine and live provider trait.
//! Enforces strict precedence (`ReadOnly` -> `deny` -> `ask` -> `allow`), strict shell
//! parsing, and provider-agnostic allow-once / deny option selection.

mod parser;

#[cfg(test)]
mod tests;

use pamu_provider_api::{InteractionOption, InteractionReply, PermissionMode};
use serde_json::Value;

use crate::host_contracts::{CommandRuleEffect, WorkspaceCommandRule};

use self::parser::{parse_shell_command, segment_matches_pattern};

/// Supplies persisted command allow/deny rules for a canonical repository root key.
/// Implementations must be fast and lock-free (e.g., reading from `ArcSwap<DesktopSettings>`).
pub trait WorkspaceCommandRulesProvider: Send + Sync {
    /// Returns the active command rules for `repo_root_key`, if any.
    fn command_rules_for_repo(&self, repo_root_key: &str) -> Vec<WorkspaceCommandRule>;
}

/// Default no-op provider returning no workspace command rules (used in tests and headless runtimes).
#[derive(Default)]
pub struct NoopWorkspaceCommandRulesProvider;

impl WorkspaceCommandRulesProvider for NoopWorkspaceCommandRulesProvider {
    fn command_rules_for_repo(&self, _repo_root_key: &str) -> Vec<WorkspaceCommandRule> {
        Vec::new()
    }
}

/// Evaluation decision produced for an incoming `Interaction::Approval` request.
#[derive(Clone, Debug)]
pub(crate) enum CommandRuleDecision {
    /// No workspace rule auto-resolved the request; surface the approval card to the user.
    Ask,
    /// Every parsed subcommand matched a workspace allow rule and no deny/unsafe/ReadOnly veto fired.
    Allow {
        matched_pattern: String,
        command: String,
        reply: InteractionReply,
    },
    /// At least one segment matched a workspace deny rule.
    Deny {
        matched_pattern: String,
        command: String,
        reply: InteractionReply,
    },
}

/// Extracts the shell command payload from an `Interaction::Approval`'s `title` and `detail`,
/// returning `None` for non-command approvals (file edits, network requests, MCP tools, etc.).
pub(crate) fn extract_approval_command(title: &str, detail: &str) -> Option<String> {
    let trimmed_detail = detail.trim();
    let parsed_json = parse_json_object(trimmed_detail);
    if !is_command_approval(title, parsed_json.as_ref()) {
        return None;
    }
    if let Some(obj) = parsed_json
        && let Some(cmd) = obj
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    {
        return Some(cmd.to_string());
    }
    if trimmed_detail.is_empty() {
        return None;
    }
    Some(trimmed_detail.to_string())
}

/// Evaluates an incoming `Interaction::Approval` against workspace command rules and permission mode.
/// Precedence: `ReadOnly` never auto-allows -> `deny` rules always win -> unsafe/unmatched falls back
/// to `Ask` -> `allow` only when every parsed subcommand matches an allow rule and a safe allow-once
/// provider option exists.
pub(crate) fn evaluate_approval_command_rules(
    title: &str,
    detail: &str,
    options: &[InteractionOption],
    permission_mode: PermissionMode,
    rules: &[WorkspaceCommandRule],
) -> CommandRuleDecision {
    if rules.is_empty() {
        return CommandRuleDecision::Ask;
    }
    let Some(command) = extract_approval_command(title, detail) else {
        return CommandRuleDecision::Ask;
    };
    let parsed = parse_shell_command(&command);

    // 1. Deny rules always win across every raw and unwrapped subcommand.
    for rule in rules
        .iter()
        .filter(|rule| rule.effect == CommandRuleEffect::Deny)
    {
        if parsed
            .deny_segments
            .iter()
            .any(|segment| segment_matches_pattern(segment, &rule.pattern, true))
        {
            let reply = select_deny_option_id(options)
                .map(|option_id| InteractionReply::Choose { option_id })
                .unwrap_or(InteractionReply::Dismiss);
            return CommandRuleDecision::Deny {
                matched_pattern: rule.pattern.clone(),
                command,
                reply,
            };
        }
    }

    // 2. ReadOnly mode strictly blocks auto-allowing commands even when an allow rule exists.
    if permission_mode == PermissionMode::ReadOnly {
        return CommandRuleDecision::Ask;
    }

    // 3. Unsafe shell constructs (redirections, subshells, substitutions, backgrounding, unclosed quotes)
    //    never auto-allow; fall back to interactive Ask.
    if parsed.has_unsafe_syntax || parsed.allow_segments.is_empty() {
        return CommandRuleDecision::Ask;
    }

    // 4. Every parsed subcommand must match at least one workspace allow rule.
    let allow_rules: Vec<&WorkspaceCommandRule> = rules
        .iter()
        .filter(|rule| rule.effect == CommandRuleEffect::Allow)
        .collect();
    if allow_rules.is_empty() {
        return CommandRuleDecision::Ask;
    }

    let mut matched_patterns = Vec::with_capacity(parsed.allow_segments.len());
    for segment in &parsed.allow_segments {
        let Some(matched) = allow_rules
            .iter()
            .find(|rule| segment_matches_pattern(segment, &rule.pattern, false))
        else {
            return CommandRuleDecision::Ask;
        };
        if !matched_patterns.iter().any(|p| p == &matched.pattern) {
            matched_patterns.push(matched.pattern.clone());
        }
    }

    let Some(allow_option_id) = select_allow_once_option_id(options) else {
        return CommandRuleDecision::Ask;
    };
    CommandRuleDecision::Allow {
        matched_pattern: matched_patterns.join(", "),
        command,
        reply: InteractionReply::Choose {
            option_id: allow_option_id,
        },
    }
}

/// Selects the provider's safe allow-once option ID, never choosing session/always/permanent options.
pub(crate) fn select_allow_once_option_id(options: &[InteractionOption]) -> Option<String> {
    const EXACT_ALLOW_ONCE_IDS: &[&str] = &[
        "allow",
        "accept",
        "once",
        "turn",
        "allow_once",
        "allow-once",
        "approve_once",
        "approve-once",
        "yes",
    ];
    for candidate in EXACT_ALLOW_ONCE_IDS {
        if let Some(option) = options
            .iter()
            .find(|opt| opt.id.trim().eq_ignore_ascii_case(candidate))
        {
            return Some(option.id.clone());
        }
    }
    options
        .iter()
        .find(|opt| {
            let token = format!("{} {}", opt.id, opt.label).to_ascii_lowercase();
            let is_positive = token.contains("allow")
                || token.contains("accept")
                || token.contains("approve")
                || token.contains("once")
                || token.contains("允许")
                || token.contains("同意");
            let is_persistent_or_negative = token.contains("session")
                || token.contains("always")
                || token.contains("forever")
                || token.contains("permanent")
                || token.contains("deny")
                || token.contains("reject")
                || token.contains("decline")
                || token.contains("cancel")
                || token.contains("始终")
                || token.contains("永久")
                || token.contains("拒绝");
            is_positive && !is_persistent_or_negative
        })
        .map(|opt| opt.id.clone())
}

/// Selects the provider's deny/reject/decline/cancel option ID, returning `None` for `Dismiss` fallback.
pub(crate) fn select_deny_option_id(options: &[InteractionOption]) -> Option<String> {
    const EXACT_DENY_IDS: &[&str] = &[
        "deny",
        "decline",
        "reject",
        "reject_once",
        "reject-once",
        "cancel",
        "no",
    ];
    for candidate in EXACT_DENY_IDS {
        if let Some(option) = options
            .iter()
            .find(|opt| opt.id.trim().eq_ignore_ascii_case(candidate))
        {
            return Some(option.id.clone());
        }
    }
    options
        .iter()
        .find(|opt| {
            let token = format!("{} {}", opt.id, opt.label).to_ascii_lowercase();
            let is_negative = token.contains("deny")
                || token.contains("reject")
                || token.contains("decline")
                || token.contains("cancel")
                || token.contains("拒绝")
                || token.contains("取消");
            let is_positive =
                token.contains("allow") || token.contains("accept") || token.contains("approve");
            is_negative && !is_positive
        })
        .map(|opt| opt.id.clone())
}

/// Attempts to parse `detail` as a JSON object payload.
fn parse_json_object(detail: &str) -> Option<serde_json::Map<String, Value>> {
    if !detail.starts_with('{') || !detail.ends_with('}') {
        return None;
    }
    serde_json::from_str::<Value>(detail)
        .ok()
        .and_then(|value| value.as_object().cloned())
}

/// Returns whether an approval request represents shell command execution.
fn is_command_approval(title: &str, parsed: Option<&serde_json::Map<String, Value>>) -> bool {
    let lower = title.trim().to_ascii_lowercase();
    lower == "bash"
        || lower == "shell"
        || lower == "execute"
        || lower.contains("command")
        || lower.contains("命令")
        || parsed.is_some_and(|obj| obj.get("command").and_then(Value::as_str).is_some())
}
