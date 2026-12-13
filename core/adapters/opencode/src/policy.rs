//! Four-tier `PermissionMode` mapping for OpenCode 2.x sessions:
//! 1. Builds OpenCode 2.x native session `permissions` rule arrays (`POST /api/session` & `PATCH /api/session/{id}`).
//! 2. Enforces client-side defense-in-depth on incoming `permission.asked` SSE events with symlink-aware
//!    workspace boundary checks for `AutoEdit`.

use std::{
    collections::VecDeque,
    ffi::OsString,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use serde_json::{Value, json};

use pamu_provider_api::{PermissionMode, util::is_within_canonical_root};

/// Maximum symlink resolution hops tolerated before failing closed on a potential cycle.
const MAX_SYMLINK_HOPS: usize = 40;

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

/// Checks whether a remote path stays inside `workspace` without lexical traversal (`..`) or wildcards.
fn is_safe_remote_relative_path(workspace: &Path, candidate: &str) -> bool {
    if candidate.contains('*') || candidate.contains('?') {
        return false;
    }
    let normalized_ws = workspace.to_string_lossy().replace('\\', "/");
    let ws_prefix = normalized_ws.trim_end_matches('/');
    let normalized = candidate.replace('\\', "/");

    let relative = if let Some(rest) = normalized.strip_prefix(ws_prefix) {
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

/// Owned path component used during iterative symlink-aware containment resolution.
enum PathStep {
    Prefix(OsString),
    RootDir,
    CurDir,
    ParentDir,
    Normal(OsString),
}

/// Converts a `Path` into owned `PathStep` components for iterative resolution.
fn path_to_steps(path: &Path) -> Vec<PathStep> {
    path.components()
        .map(|component| match component {
            Component::Prefix(prefix) => PathStep::Prefix(prefix.as_os_str().to_os_string()),
            Component::RootDir => PathStep::RootDir,
            Component::CurDir => PathStep::CurDir,
            Component::ParentDir => PathStep::ParentDir,
            Component::Normal(part) => PathStep::Normal(part.to_os_string()),
        })
        .collect()
}

/// Resolves `candidate` component-by-component with `symlink_metadata` / `read_link` so symlinks,
/// dangling symlinks, junctions, and `..` cannot escape `canonical_root`.
fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    let mut queue: VecDeque<PathStep> = path_to_steps(&joined).into();
    let mut resolved = PathBuf::new();
    let mut symlink_hops = 0usize;

    while let Some(step) = queue.pop_front() {
        match step {
            PathStep::Prefix(prefix) => resolved.push(prefix),
            PathStep::RootDir => resolved.push(Path::new(std::path::MAIN_SEPARATOR_STR)),
            PathStep::CurDir => {}
            PathStep::ParentDir => {
                if !resolved.pop() {
                    return false;
                }
            }
            PathStep::Normal(part) => {
                let next = resolved.join(&part);
                if let Ok(target) = fs::read_link(&next) {
                    symlink_hops += 1;
                    if symlink_hops > MAX_SYMLINK_HOPS {
                        return false;
                    }
                    let simplified_target = dunce::simplified(&target);
                    let expanded = if simplified_target.is_absolute() {
                        simplified_target.to_path_buf()
                    } else {
                        resolved.join(simplified_target)
                    };
                    let mut replacement: VecDeque<PathStep> = path_to_steps(&expanded).into();
                    replacement.append(&mut queue);
                    queue = replacement;
                    resolved.clear();
                    continue;
                }
                match fs::symlink_metadata(&next) {
                    Ok(meta) if meta.file_type().is_symlink() => return false,
                    Ok(_) => {
                        let Ok(canon) = dunce::canonicalize(&next) else {
                            return false;
                        };
                        resolved = canon;
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => {
                        resolved = next;
                    }
                    Err(_) => return false,
                }
            }
        }
    }
    let final_path = match dunce::canonicalize(&resolved) {
        Ok(canon) => canon,
        Err(err) if err.kind() == ErrorKind::NotFound => dunce::simplified(&resolved).to_path_buf(),
        Err(_) => return false,
    };
    is_within_canonical_root(canonical_root, &final_path)
}
