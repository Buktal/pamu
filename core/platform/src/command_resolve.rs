//! Cross-platform command lookup, Windows `.cmd`/`.bat` variable-tracking shim resolution,
//! and Windows-safe CLI argument tokenization.

use std::{
    collections::HashMap,
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use crate::process::{
    cmd_shim_entry, is_node_script, is_windows_apps_dir, native_entry, node_script_entry,
};

/// Returns whether a Windows reparse/shim line sets a variable (`SET "VAR=VAL"` or `SET VAR=VAL`).
fn parse_batch_set(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    let rest = trimmed
        .strip_prefix("SET ")
        .or_else(|| trimmed.strip_prefix("set "))
        .or_else(|| trimmed.strip_prefix("Set "))?;
    let body = rest.trim();
    let inner = body
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(body);
    let (key, value) = inner.split_once('=')?;
    let key = key.trim();
    if key.is_empty() || key.contains(' ') {
        return None;
    }
    Some((key.to_ascii_uppercase(), value.trim().to_string()))
}

/// Expands `%dp0%`, `%~dp0`, and previously captured batch `SET` variables inside one shim token.
fn expand_batch_token(raw: &str, base: &Path, vars: &HashMap<String, String>) -> String {
    let base_str = base.to_string_lossy();
    let base_with_sep = if base_str.ends_with(['\\', '/']) {
        base_str.into_owned()
    } else {
        format!("{base_str}{}", std::path::MAIN_SEPARATOR)
    };
    let mut out = raw
        .replace("%dp0%\\", &base_with_sep)
        .replace("%~dp0\\", &base_with_sep)
        .replace("%dp0%/", &base_with_sep)
        .replace("%~dp0/", &base_with_sep)
        .replace("%dp0%", &base_with_sep)
        .replace("%~dp0", &base_with_sep);
    // Perform up to 4 expansion passes to resolve chained SET variables (e.g. npx.cmd).
    for _ in 0..4 {
        let mut changed = false;
        let mut expanded = String::with_capacity(out.len());
        let mut cursor = out.as_str();
        while let Some(start) = cursor.find('%') {
            expanded.push_str(&cursor[..start]);
            let after_start = &cursor[start + 1..];
            if let Some(end) = after_start.find('%') {
                let name = &after_start[..end];
                if let Some(val) = vars.get(&name.to_ascii_uppercase()) {
                    expanded.push_str(val);
                    changed = true;
                    cursor = &after_start[end + 1..];
                    continue;
                }
            }
            expanded.push('%');
            cursor = after_start;
        }
        expanded.push_str(cursor);
        out = expanded;
        if !changed {
            break;
        }
    }
    out
}

/// Returns whether a candidate filename names a wrapper interpreter rather than the target tool.
fn is_shim_wrapper_name(target: &Path) -> bool {
    target
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            ["node", "node.exe", "cmd", "cmd.exe"]
                .iter()
                .any(|wrapper| name.eq_ignore_ascii_case(wrapper))
        })
}

/// Extracts candidate target paths from a Windows `.cmd`/`.bat` shim, tracking `SET` variables
/// (such as `npx.cmd`'s `SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js"`).
pub(crate) fn extract_cmd_shim_candidates_with_vars(text: &str, shim: &Path) -> Vec<PathBuf> {
    let Some(base) = shim.parent() else {
        return Vec::new();
    };
    let mut vars: HashMap<String, String> = HashMap::new();
    let mut candidates = Vec::new();

    for line in text.lines() {
        if let Some((key, raw_val)) = parse_batch_set(line) {
            let expanded = expand_batch_token(&raw_val, base, &vars);
            if !expanded.contains('%') {
                vars.insert(key, expanded);
            }
            continue;
        }
        let mut rest = line;
        while let Some(start) = rest.find('"') {
            rest = &rest[start + 1..];
            let Some(end) = rest.find('"') else { break };
            let raw_token = rest[..end].trim();
            rest = &rest[end + 1..];
            let expanded = expand_batch_token(raw_token, base, &vars);
            if expanded.is_empty() || expanded.contains('%') {
                continue;
            }
            let path = PathBuf::from(&expanded);
            let is_target_like = (path.is_absolute() || path.has_root())
                && (expanded.to_ascii_lowercase().ends_with(".exe")
                    || is_node_script(&path)
                    || raw_token.contains("%dp0%")
                    || raw_token.contains("%~dp0")
                    || raw_token.contains('%'));
            if is_target_like && !is_shim_wrapper_name(&path) {
                candidates.push(path);
            }
        }
    }
    candidates
}

/// Resolves a command name or explicit path using `custom_path_env` (falling back to process `PATH`)
/// while filtering Windows `Microsoft\WindowsApps` stubs and unwrapping `.cmd`/`.bat` shims to
/// native `.exe` or Node script entry points when statically resolvable.
///
/// Non-Node `.cmd`/`.bat` files that cannot be statically unwrapped are returned directly so the
/// caller spawns them through Rust stdlib's BatBadBut-hardened batch handling instead of manual
/// `cmd.exe /c` string escaping.
pub fn resolve_command_for_spawn(
    command: &str,
    custom_path_env: Option<&OsStr>,
) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_candidate = Path::new(trimmed);
    let has_separator = trimmed.contains(['/', '\\']);
    let found = if path_candidate.is_absolute() || has_separator {
        if path_candidate.is_file() {
            std::path::absolute(path_candidate).ok()
        } else {
            None
        }
    } else {
        let raw_path = custom_path_env
            .map(std::ffi::OsString::from)
            .or_else(crate::login_shell_env::effective_path_env)
            .unwrap_or_default();
        let filtered: Vec<PathBuf> = env::split_paths(&raw_path)
            .filter(|dir| !dir.as_os_str().is_empty() && !is_windows_apps_dir(dir))
            .collect();
        let joined = env::join_paths(&filtered).ok()?;
        which::which_in_global(trimmed, Some(&joined)).ok()?.next()
    }?;

    if cfg!(windows) {
        if let Some(unwrapped) = cmd_shim_entry(&found) {
            return Some(unwrapped);
        }
        return native_entry(&found)
            .or_else(|| node_script_entry(&found))
            .or_else(|| found.is_file().then_some(found));
    }
    native_entry(&found).or_else(|| node_script_entry(&found))
}

/// Tokenizes CLI arguments across Unix and Windows while preserving Windows path backslashes.
/// Inside or outside quotes, `\` only escapes quotes, whitespace, or a doubled backslash.
pub fn tokenize_cli_args(raw: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = raw.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                if ch == '\\'
                    && let Some(&next) = chars.peek()
                    && (next == q || next == '\\')
                {
                    current.push(chars.next().unwrap_or(next));
                } else if ch == q {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch.is_whitespace() {
                    if in_token {
                        args.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                } else if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    in_token = true;
                } else if ch == '\\'
                    && let Some(&next) = chars.peek()
                    && (next.is_whitespace() || next == '"' || next == '\'')
                {
                    current.push(chars.next().unwrap_or(next));
                    in_token = true;
                } else {
                    current.push(ch);
                    in_token = true;
                }
            }
        }
    }

    if quote.is_some() {
        return Err("Unclosed quote in CLI arguments".to_string());
    }
    if in_token {
        args.push(current);
    }
    Ok(args)
}
