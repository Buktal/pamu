//! Per-workspace command allow/deny rule evaluation engine and live provider trait.
//! Enforces strict precedence (`ReadOnly` -> `deny` -> `ask` -> `allow`), strict shell
//! parsing, and typed allow-once / deny option selection with tightened fallbacks.
//! Note: `shlex` and POSIX-only AST crates are intentionally not reused here because they strip
//! `#` comments, drop quote provenance for literal wildcards, lack Windows `cmd`/`powershell`
//! and backslash semantics, and can fail open on partial parses; Pamu enforces a cross-platform
//! fail-closed policy classifier here as private domain logic.

mod matcher;
mod parser;
mod scanner;
mod wrappers;

#[cfg(test)]
mod tests;

use pamu_provider_api::{
    APPROVAL_COMMAND_JSON_KEYS, InteractionOption, InteractionOptionKind, InteractionReply,
    PermissionMode, ToolKind, classify_tool_kind,
};
use serde_json::Value;

use crate::host_contracts::{CommandRuleEffect, WorkspaceCommandRule};

use self::matcher::segment_matches_pattern;
use self::parser::{parse_argv_command_for_deny, parse_shell_command};

/// Explicit audit sentinel recorded when shell wrapper nesting exceeds `MAX_SHELL_UNWRAP_DEPTH`.
pub(crate) const DEPTH_LIMIT_DENY_REASON: &str = "max_shell_unwrap_depth_exceeded";

/// Candidate command payload inspected for workspace deny rules.
enum DenyCandidate {
    Shell(String),
    Argv(Vec<String>),
}

impl DenyCandidate {
    fn display_command(&self) -> String {
        match self {
            Self::Shell(cmd) => cmd.clone(),
            Self::Argv(tokens) => tokens.join(" "),
        }
    }
}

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

/// Extracts the shell command payload from typed metadata or structured `detail`, failing closed
/// to `None` when a JSON object lacks a command field or when a plain-text detail is multi-line.
pub(crate) fn extract_approval_command(
    title: &str,
    detail: &str,
    explicit_command: Option<&str>,
) -> Option<String> {
    if let Some(cmd) = explicit_command.map(str::trim).filter(|v| !v.is_empty()) {
        return Some(cmd.to_string());
    }
    let trimmed_detail = detail.trim();
    if let Some(obj) = parse_json_object(trimmed_detail) {
        return APPROVAL_COMMAND_JSON_KEYS
            .iter()
            .find_map(|key| obj.get(*key).and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
    }
    if !is_command_approval(title) || trimmed_detail.is_empty() {
        return None;
    }
    if trimmed_detail.contains('\n') || trimmed_detail.contains('\r') {
        return None;
    }
    Some(trimmed_detail.to_string())
}

/// Appends a trimmed non-empty shell candidate if not already present.
fn push_unique_shell_candidate(candidates: &mut Vec<DenyCandidate>, raw: &str) {
    let trimmed = raw.trim();
    if !trimmed.is_empty()
        && !candidates
            .iter()
            .any(|item| matches!(item, DenyCandidate::Shell(existing) if existing == trimmed))
    {
        candidates.push(DenyCandidate::Shell(trimmed.to_string()));
    }
}

/// Appends an exact non-empty string-array argv candidate if not already present.
fn push_unique_argv_candidate(candidates: &mut Vec<DenyCandidate>, arr: &[Value]) {
    let tokens: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect();
    if tokens.len() != arr.len() || tokens.is_empty() {
        return;
    }
    if !candidates
        .iter()
        .any(|item| matches!(item, DenyCandidate::Argv(existing) if existing == &tokens))
    {
        candidates.push(DenyCandidate::Argv(tokens));
    }
}

/// Collects all distinct candidate command strings and exact argv arrays for `Deny` inspection,
/// covering explicit command metadata, JSON command/argv/resource fields, and plain-text details.
fn extract_approval_commands_for_deny(
    title: &str,
    detail: &str,
    explicit_command: Option<&str>,
) -> Vec<DenyCandidate> {
    let mut candidates: Vec<DenyCandidate> = Vec::new();
    if let Some(cmd) = explicit_command {
        push_unique_shell_candidate(&mut candidates, cmd);
    }
    let trimmed_detail = detail.trim();
    if let Some(obj) = parse_json_object(trimmed_detail) {
        for key in APPROVAL_COMMAND_JSON_KEYS {
            match obj.get(*key) {
                Some(Value::String(value)) => push_unique_shell_candidate(&mut candidates, value),
                Some(Value::Array(arr)) => push_unique_argv_candidate(&mut candidates, arr),
                _ => {}
            }
        }
        for key in ["resources", "commands"] {
            if let Some(arr) = obj.get(key).and_then(Value::as_array) {
                for item in arr {
                    match item {
                        Value::String(value) => push_unique_shell_candidate(&mut candidates, value),
                        Value::Array(nested) => push_unique_argv_candidate(&mut candidates, nested),
                        _ => {}
                    }
                }
            }
        }
    } else if is_command_approval(title) && !trimmed_detail.is_empty() {
        push_unique_shell_candidate(&mut candidates, trimmed_detail);
    }
    candidates
}

/// Builds a fail-closed `Deny` decision selecting deny-once option or dismissing when unavailable.
fn build_deny_decision(
    options: &[InteractionOption],
    matched_pattern: String,
    command: String,
) -> CommandRuleDecision {
    let reply = select_deny_option_id(options)
        .map(|option_id| InteractionReply::Choose { option_id })
        .unwrap_or(InteractionReply::Dismiss);
    CommandRuleDecision::Deny {
        matched_pattern,
        command,
        reply,
    }
}

/// Returns whether `text` contains Windows path or escape syntax needing the deny-only Windows parse.
fn needs_windows_deny_view(text: &str) -> bool {
    text.contains('\\') || text.contains('^') || text.contains('`')
}

/// Evaluates one deny candidate across primary POSIX and optional Windows/cmd.exe deny views.
fn evaluate_deny_candidate(
    candidate: &DenyCandidate,
    deny_rules: &[&WorkspaceCommandRule],
    options: &[InteractionOption],
) -> Option<CommandRuleDecision> {
    let mut views = Vec::with_capacity(3);
    match candidate {
        DenyCandidate::Shell(deny_cmd) => {
            views.push(parse_shell_command(deny_cmd));
            let win_needed = needs_windows_deny_view(deny_cmd);
            if win_needed {
                views.push(parser::parse_shell_command_windows_literal(deny_cmd));
            }
            if win_needed || deny_cmd.contains('\'') {
                views.push(parser::parse_shell_command_windows_cmd(deny_cmd));
            }
        }
        DenyCandidate::Argv(tokens) => {
            views.push(parse_argv_command_for_deny(tokens));
            let win_needed = tokens.iter().any(|tok| needs_windows_deny_view(tok));
            if win_needed {
                views.push(parser::parse_argv_command_for_deny_windows_literal(tokens));
            }
            if win_needed || tokens.iter().any(|tok| tok.contains('\'')) {
                views.push(parser::parse_argv_command_for_deny_windows_cmd(tokens));
            }
        }
    }
    if views.iter().any(|parsed| parsed.depth_exceeded) {
        return Some(build_deny_decision(
            options,
            DEPTH_LIMIT_DENY_REASON.to_string(),
            candidate.display_command(),
        ));
    }
    for rule in deny_rules {
        let matched = views.iter().any(|parsed| {
            parsed
                .deny_segments
                .iter()
                .any(|segment| segment_matches_pattern(segment, &rule.pattern, true))
        });
        if matched {
            return Some(build_deny_decision(
                options,
                rule.pattern.clone(),
                candidate.display_command(),
            ));
        }
    }
    None
}

/// Evaluates an incoming `Interaction::Approval` against workspace command rules, permission mode,
/// and thread origin.
/// Precedence: `deny` rules always win -> `ReadOnly` never auto-allows -> external MCP `ask`
/// bypasses `allow` auto-approval so every write/command requires desktop confirmation ->
/// unsafe/unmatched falls back to `Ask` -> `allow` only when every parsed subcommand matches.
pub(crate) fn evaluate_approval_command_rules_for_origin(
    title: &str,
    detail: &str,
    explicit_command: Option<&str>,
    options: &[InteractionOption],
    permission_mode: PermissionMode,
    thread_origin: crate::model::ThreadOrigin,
    rules: &[WorkspaceCommandRule],
) -> CommandRuleDecision {
    if rules.is_empty() {
        return CommandRuleDecision::Ask;
    }

    // 1. Deny rules always win across every raw, multi-line, and unwrapped subcommand.
    let deny_rules: Vec<&WorkspaceCommandRule> = rules
        .iter()
        .filter(|rule| rule.effect == CommandRuleEffect::Deny)
        .collect();
    if !deny_rules.is_empty() {
        for candidate in extract_approval_commands_for_deny(title, detail, explicit_command) {
            if let Some(decision) = evaluate_deny_candidate(&candidate, &deny_rules, options) {
                return decision;
            }
        }
    }

    // 2. ReadOnly mode and external MCP `ask` mode strictly block auto-allowing commands.
    if permission_mode == PermissionMode::ReadOnly
        || (thread_origin == crate::model::ThreadOrigin::McpExternal
            && permission_mode == PermissionMode::Ask)
    {
        return CommandRuleDecision::Ask;
    }

    let Some(command) = extract_approval_command(title, detail, explicit_command) else {
        return CommandRuleDecision::Ask;
    };
    let parsed = parse_shell_command(&command);

    // 3. Unsafe shell constructs never auto-allow; fall back to interactive Ask.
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

/// Selects the provider's safe allow-once option ID, preferring typed `InteractionOptionKind`.
pub(crate) fn select_allow_once_option_id(options: &[InteractionOption]) -> Option<String> {
    if let Some(option) = options
        .iter()
        .find(|opt| opt.kind == Some(InteractionOptionKind::AllowOnce))
    {
        return Some(option.id.clone());
    }
    if options.iter().any(|opt| opt.kind.is_some()) {
        return None;
    }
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
        .find(|opt| is_untyped_allow_once_option(&opt.id, &opt.label))
        .map(|opt| opt.id.clone())
}

/// Selects the provider's deny-once option ID, preferring typed `InteractionOptionKind`.
pub(crate) fn select_deny_option_id(options: &[InteractionOption]) -> Option<String> {
    if let Some(option) = options
        .iter()
        .find(|opt| opt.kind == Some(InteractionOptionKind::DenyOnce))
    {
        return Some(option.id.clone());
    }
    if options.iter().any(|opt| opt.kind.is_some()) {
        return None;
    }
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
        .find(|opt| is_untyped_deny_option(&opt.id, &opt.label))
        .map(|opt| opt.id.clone())
}

/// Splits an identifier/label into lowercase ASCII word tokens, honoring camelCase and acronym boundaries.
fn word_tokens(id: &str, label: &str) -> Vec<String> {
    let combined = format!("{id} {label}");
    let chars: Vec<char> = combined.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();
    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_alphanumeric() {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        let prev = idx.checked_sub(1).and_then(|p| chars.get(p)).copied();
        let next = chars.get(idx + 1).copied();
        let split_before = !current.is_empty()
            && ch.is_ascii_uppercase()
            && prev.is_some_and(|p| {
                p.is_ascii_lowercase()
                    || p.is_ascii_digit()
                    || (p.is_ascii_uppercase() && next.is_some_and(|n| n.is_ascii_lowercase()))
            });
        if split_before {
            tokens.push(std::mem::take(&mut current));
        }
        current.push(ch.to_ascii_lowercase());
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Returns whether an untyped option's identifier or label names a persistent approval scope.
fn has_persistent_scope_term(words: &[String], raw: &str) -> bool {
    words.iter().any(|w| {
        matches!(
            w.as_str(),
            "session"
                | "always"
                | "forever"
                | "permanent"
                | "workspace"
                | "project"
                | "thread"
                | "global"
                | "all"
                | "remember"
                | "persist"
                | "persistent"
                | "trust"
                | "auto"
                | "prefix"
                | "save"
        )
    }) || raw.contains("始终")
        || raw.contains("永久")
        || raw.contains("记住")
        || raw.contains("信任")
        || raw.contains("工作区")
        || raw.contains("项目")
        || raw.contains("全局")
        || raw.contains("本会话")
        || raw.contains("此项目")
        || raw.contains("全部")
}

/// Conservatively classifies an untyped option as single-invocation allow-once.
fn is_untyped_allow_once_option(id: &str, label: &str) -> bool {
    let words = word_tokens(id, label);
    let raw = format!("{id} {label}").to_ascii_lowercase();
    let has_positive = words
        .iter()
        .any(|w| matches!(w.as_str(), "allow" | "accept" | "approve" | "once"))
        || raw.contains("允许")
        || raw.contains("同意");
    let has_forbidden = has_persistent_scope_term(&words, &raw)
        || words
            .iter()
            .any(|w| matches!(w.as_str(), "deny" | "reject" | "decline" | "cancel"))
        || raw.contains("拒绝");
    has_positive && !has_forbidden
}

/// Conservatively classifies an untyped option as single-invocation deny/reject/decline/cancel.
fn is_untyped_deny_option(id: &str, label: &str) -> bool {
    let words = word_tokens(id, label);
    let raw = format!("{id} {label}").to_ascii_lowercase();
    let has_negative = words
        .iter()
        .any(|w| matches!(w.as_str(), "deny" | "reject" | "decline" | "cancel"))
        || raw.contains("拒绝")
        || raw.contains("取消");
    let has_positive = words
        .iter()
        .any(|w| matches!(w.as_str(), "allow" | "accept" | "approve"));
    has_negative && !has_positive && !has_persistent_scope_term(&words, &raw)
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

/// Returns whether an approval title denotes shell command execution.
fn is_command_approval(title: &str) -> bool {
    if classify_tool_kind(title) == ToolKind::Command {
        return true;
    }
    let lower = title.trim().to_ascii_lowercase();
    lower == "command"
        || lower == "command execution"
        || lower == "run command"
        || lower.contains("执行命令")
        || lower.contains("运行命令")
}
