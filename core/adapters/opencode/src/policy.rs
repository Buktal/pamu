//! Four-tier `PermissionMode` mapping for OpenCode 2.x sessions:
//! 1. Builds OpenCode 2.x native session `permissions` rule arrays (`POST /api/session` & `PATCH /api/session/{id}`).
//! 2. Enforces client-side defense-in-depth on incoming `permission.asked` SSE events with symlink-aware
//!    workspace boundary checks for `AutoEdit`.

use std::path::Path;

use pamu_adapter_support::path::is_path_within_canonical_root;
use pamu_provider_api::PermissionMode;
use serde_json::{Value, json};

/// Client-side decision for an incoming OpenCode 2.x `permission.asked` SSE event.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PermissionDecision {
    AutoAllow,
    HardReject(&'static str),
    PromptUser,
}

/// Builds OpenCode 2.x session `permissions` rule entries corresponding to `mode`.
pub(crate) fn session_permission_rules(mode: PermissionMode) -> Value {
    match mode {
        PermissionMode::ReadOnly => json!([
            { "action": "edit", "resource": "*", "effect": "deny" },
            { "action": "write", "resource": "*", "effect": "deny" },
            { "action": "patch", "resource": "*", "effect": "deny" },
            { "action": "shell", "resource": "*", "effect": "deny" },
            { "action": "bash", "resource": "*", "effect": "deny" },
            { "action": "external_directory", "resource": "*", "effect": "deny" }
        ]),
        PermissionMode::Ask => json!([
            { "action": "shell", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "ask" },
            { "action": "external_directory", "resource": "*", "effect": "ask" }
        ]),
        PermissionMode::AutoEdit => json!([
            { "action": "shell", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "allow" },
            { "action": "external_directory", "resource": "*", "effect": "ask" }
        ]),
        PermissionMode::FullAccess => json!([
            { "action": "*", "resource": "*", "effect": "allow" }
        ]),
    }
}

/// Evaluates an incoming `permission.asked` event against the active `PermissionMode` and workspace.
pub(crate) fn evaluate_permission_asked(
    mode: PermissionMode,
    workspace: &Path,
    is_remote: bool,
    action: &str,
    resources: &[String],
) -> PermissionDecision {
    let lower = action.trim().to_ascii_lowercase();
    if is_read_only_action(&lower) {
        return PermissionDecision::AutoAllow;
    }
    match mode {
        PermissionMode::ReadOnly => PermissionDecision::HardReject("Blocked in Read-Only mode"),
        PermissionMode::Ask => PermissionDecision::PromptUser,
        PermissionMode::AutoEdit => {
            if is_file_edit_action(&lower)
                && !resources.is_empty()
                && all_resources_within_workspace(workspace, is_remote, resources)
            {
                PermissionDecision::AutoAllow
            } else {
                PermissionDecision::PromptUser
            }
        }
        PermissionMode::FullAccess => PermissionDecision::AutoAllow,
    }
}

/// Returns whether an OpenCode permission action is strictly read-only.
fn is_read_only_action(lower_action: &str) -> bool {
    matches!(
        lower_action,
        "read" | "view" | "read_file" | "glob" | "grep" | "search" | "list" | "ls" | "find"
    )
}

/// Returns whether an OpenCode permission action represents a workspace file edit.
fn is_file_edit_action(lower_action: &str) -> bool {
    matches!(
        lower_action,
        "edit" | "write" | "patch" | "apply_patch" | "edit_file" | "write_file" | "file_change"
    )
}

/// Verifies every declared target path stays strictly inside `workspace` without escaping via `..` or symlinks.
fn all_resources_within_workspace(workspace: &Path, is_remote: bool, resources: &[String]) -> bool {
    if is_remote {
        return resources.iter().all(|resource| {
            let trimmed = resource.trim();
            !trimmed.is_empty() && is_safe_remote_relative_path(workspace, trimmed)
        });
    }
    let Ok(canonical_root) = dunce::canonicalize(workspace) else {
        return false;
    };
    resources.iter().all(|resource| {
        let trimmed = resource.trim();
        !trimmed.is_empty() && is_path_within_canonical_root(&canonical_root, Path::new(trimmed))
    })
}

/// Checks whether a remote path stays inside `workspace` without lexical traversal (`..`), control chars, or wildcards.
pub(crate) fn is_safe_remote_relative_path(workspace: &Path, candidate: &str) -> bool {
    if candidate.contains('*') || candidate.contains('?') || candidate.chars().any(char::is_control)
    {
        return false;
    }
    let normalized_ws = workspace.to_string_lossy().replace('\\', "/");
    let ws_prefix = normalized_ws.trim_end_matches('/');
    let normalized = candidate.replace('\\', "/");

    let relative = if !ws_prefix.is_empty()
        && let Some(rest) = normalized.strip_prefix(ws_prefix)
    {
        if rest.is_empty() {
            return true;
        }
        let Some(after_slash) = rest.strip_prefix('/') else {
            return false;
        };
        after_slash
    } else if !normalized.starts_with('/')
        && !normalized
            .as_bytes()
            .get(1)
            .is_some_and(|byte| *byte == b':')
    {
        normalized.as_str()
    } else {
        return false;
    };

    !relative.split('/').any(|segment| segment == "..")
}
