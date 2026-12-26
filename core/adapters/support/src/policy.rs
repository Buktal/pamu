//! Unified four-tier client-side `PermissionGate` shared across Rust adapters.
//! Evaluates tool permission requests against `PermissionMode` and symlink-aware local or
//! lexically bounded remote workspace containment rules.

use std::path::{Path, PathBuf};

use pamu_platform::paths::{canonicalize_future_path, is_within_canonical_root};
use pamu_provider_api::PermissionMode;
use serde_json::Value;

/// Resolves `candidate` relative to `canonical_root` component-by-component via
/// `pamu_platform::paths::canonicalize_future_path` so symlinks, dangling symlinks, NTFS junctions,
/// and `..` traversals cannot escape. Fails closed whenever any segment cannot be proven strictly
/// inside `canonical_root`.
pub fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    let Ok(resolved) = canonicalize_future_path(&joined) else {
        return false;
    };
    is_within_canonical_root(canonical_root, &resolved)
}

/// Broad side-effect classification of an incoming tool permission request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolAccessKind {
    /// Strictly read-only inspection, search, or internal reasoning.
    ReadOnly,
    /// File edit, creation, deletion, move, or patch mutation.
    FileMutation,
    /// Shell execution, network access, or unclassified potentially mutating action.
    Other,
}

/// Workspace boundary representation used to validate `AutoEdit` target paths.
#[derive(Clone, Copy, Debug)]
pub enum WorkspaceScope<'a> {
    /// Local filesystem workspace verified via canonical `realpath` containment.
    Local(&'a Path),
    /// Remote server workspace verified via lexical containment without traversal or wildcards.
    Remote(&'a Path),
}

/// Deterministic decision produced by [`PermissionGate::evaluate`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionDecision {
    /// Automatically approve without opening an interactive prompt.
    AutoAllow,
    /// Deterministically deny with a concise human-readable reason.
    HardReject(&'static str),
    /// Forward to the user as an interactive approval request.
    PromptUser,
}

/// Client-side defense-in-depth permission gate enforcing Pamu's four `PermissionMode` tiers.
#[derive(Clone, Copy, Debug)]
pub struct PermissionGate<'a> {
    mode: PermissionMode,
    scope: WorkspaceScope<'a>,
}

impl<'a> PermissionGate<'a> {
    /// Creates a permission gate bound to `mode` and workspace boundary `scope`.
    pub fn new(mode: PermissionMode, scope: WorkspaceScope<'a>) -> Self {
        Self { mode, scope }
    }

    /// Evaluates one tool permission request given its `access_kind` and declared `target_paths`.
    pub fn evaluate(
        &self,
        access_kind: ToolAccessKind,
        target_paths: &[PathBuf],
    ) -> PermissionDecision {
        if access_kind == ToolAccessKind::ReadOnly {
            return PermissionDecision::AutoAllow;
        }
        match self.mode {
            PermissionMode::ReadOnly => PermissionDecision::HardReject(
                "Blocked in Read-Only mode; ask the user to switch permission mode to allow file edits or command execution",
            ),
            PermissionMode::Ask => PermissionDecision::PromptUser,
            PermissionMode::AutoEdit => {
                if access_kind == ToolAccessKind::FileMutation
                    && all_paths_within_workspace(self.scope, target_paths)
                {
                    PermissionDecision::AutoAllow
                } else {
                    PermissionDecision::PromptUser
                }
            }
            PermissionMode::FullAccess => PermissionDecision::AutoAllow,
        }
    }
}

/// Verifies that at least one target path is declared and every target stays inside `scope`
/// without escaping through `..`, symlinks, dangling links, wildcards, or control characters.
pub fn all_paths_within_workspace(scope: WorkspaceScope<'_>, target_paths: &[PathBuf]) -> bool {
    if target_paths.is_empty() {
        return false;
    }
    match scope {
        WorkspaceScope::Local(workspace) => {
            let Ok(canonical_root) = dunce::canonicalize(workspace) else {
                return false;
            };
            target_paths.iter().all(|target| {
                !target.as_os_str().is_empty()
                    && is_path_within_canonical_root(&canonical_root, target)
            })
        }
        WorkspaceScope::Remote(workspace) => target_paths.iter().all(|target| {
            let Some(raw) = target.to_str().map(str::trim) else {
                return false;
            };
            !raw.is_empty() && is_safe_remote_relative_path(workspace, raw)
        }),
    }
}

/// Checks whether a remote path stays inside `workspace` without lexical traversal (`..`),
/// control characters, or glob wildcards.
pub fn is_safe_remote_relative_path(workspace: &Path, candidate: &str) -> bool {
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

/// Extracts common file-path keys from a structured JSON tool input payload.
pub fn collect_input_paths(input: &Value, out: &mut Vec<PathBuf>) {
    const SINGLE_PATH_KEYS: &[&str] = &[
        "file_path",
        "filePath",
        "path",
        "target_path",
        "targetPath",
        "old_path",
        "oldPath",
        "new_path",
        "newPath",
        "source",
        "destination",
        "TargetFile",
        "AbsolutePath",
    ];
    const MULTI_PATH_KEYS: &[&str] = &["paths", "files", "file_paths", "filePaths"];

    let Some(map) = input.as_object() else {
        return;
    };
    for key in SINGLE_PATH_KEYS {
        if let Some(raw) = map.get(*key).and_then(Value::as_str) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                out.push(PathBuf::from(trimmed));
            }
        }
    }
    for key in MULTI_PATH_KEYS {
        if let Some(items) = map.get(*key).and_then(Value::as_array) {
            for item in items {
                if let Some(raw) = item.as_str() {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        out.push(PathBuf::from(trimmed));
                    }
                }
            }
        }
    }
}
