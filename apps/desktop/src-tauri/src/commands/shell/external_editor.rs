//! External IDE/editor CLI discovery, line-jump argument mapping, Windows batch shim
//! resolution, macOS `.app` bundle handling, and allowlisted user rule/skill path resolution.

use std::path::{Path, PathBuf};

/// VS Code / Electron IDE stems accepting `--goto <file>:<line>`.
const VSCODE_GOTO_STEMS: &[&str] = &[
    "code",
    "code-insiders",
    "code - insiders",
    "visual studio code",
    "visual studio code - insiders",
    "cursor",
    "windsurf",
    "codium",
    "vscodium",
    "trae",
];

/// Editors accepting `<file>:<line>` positional handoff arguments.
const LINE_SUFFIX_STEMS: &[&str] = &["zed", "subl", "sublime_text", "sublime text"];

/// JetBrains IDE stems accepting `--line <line> <file>`.
const JETBRAINS_LINE_STEMS: &[&str] = &[
    "idea",
    "idea64",
    "intellij idea",
    "webstorm",
    "webstorm64",
    "rustrover",
    "rustrover64",
    "pycharm",
    "pycharm64",
    "goland",
    "goland64",
    "clion",
    "clion64",
    "rider",
    "rider64",
];

/// Builds editor-specific CLI arguments for opening `target` with optional 1-based `line` jump.
pub(in crate::commands) fn build_external_editor_args(
    editor_name_or_path: &str,
    target: &Path,
    line: Option<u32>,
) -> Vec<String> {
    let target_str = target.to_string_lossy().into_owned();
    let file_name = editor_name_or_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(editor_name_or_path);
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name)
        .to_ascii_lowercase();
    let Some(line_num) = line.filter(|n| *n > 0) else {
        return vec![target_str];
    };
    let s = stem.as_str();
    if VSCODE_GOTO_STEMS.contains(&s) {
        vec!["--goto".to_string(), format!("{target_str}:{line_num}")]
    } else if LINE_SUFFIX_STEMS.contains(&s) {
        vec![format!("{target_str}:{line_num}")]
    } else if JETBRAINS_LINE_STEMS.contains(&s) {
        vec!["--line".to_string(), line_num.to_string(), target_str]
    } else {
        vec![target_str]
    }
}

/// Returns whether `path` has a Windows `.cmd` or `.bat` batch shim extension.
#[cfg(windows)]
fn is_windows_batch_script(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

/// Accepts native executables plus `.cmd`/`.bat` CLI shims on Windows (e.g. VS Code `code.cmd`).
pub(in crate::commands) fn external_editor_entry(path: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(native) = pamu_adapter_support::process::native_entry(path) {
            return Some(native);
        }
        if is_windows_batch_script(path) && path.is_file() {
            return std::path::absolute(path).ok();
        }
        None
    }
    #[cfg(not(windows))]
    {
        pamu_adapter_support::process::native_entry(path)
    }
}

/// Returns whether `path` points to a macOS `.app` application bundle directory.
#[cfg(any(target_os = "macos", test))]
pub(in crate::commands) fn is_macos_app_bundle(path: &Path) -> bool {
    path.is_dir()
        && path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("app"))
}

/// Resolves known CLI helper binaries bundled inside a macOS `.app` application directory.
#[cfg(any(target_os = "macos", test))]
pub(in crate::commands) fn resolve_macos_app_bundle_cli(bundle: &Path) -> Option<PathBuf> {
    if !is_macos_app_bundle(bundle) {
        return None;
    }
    const APP_BIN_CLIS: &[&str] = &[
        "code",
        "code-insiders",
        "cursor",
        "windsurf",
        "codium",
        "trae",
    ];
    const MACOS_BIN_CLIS: &[&str] = &[
        "zed",
        "subl",
        "idea",
        "webstorm",
        "rustrover",
        "pycharm",
        "goland",
        "clion",
        "rider",
    ];
    let search_dirs = [
        (
            bundle
                .join("Contents")
                .join("Resources")
                .join("app")
                .join("bin"),
            APP_BIN_CLIS,
        ),
        (bundle.join("Contents").join("MacOS"), MACOS_BIN_CLIS),
    ];
    for (dir, names) in search_dirs {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Returns whether an explicitly configured candidate path can be executed directly as an external editor.
fn is_direct_editor_target(candidate: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        candidate.is_file() || is_macos_app_bundle(candidate)
    }
    #[cfg(not(target_os = "macos"))]
    {
        candidate.is_file()
    }
}

/// Resolves the user's explicitly configured external editor, returning an error when configured but invalid.
/// When unconfigured (`None` / blank), probes mainstream desktop IDE CLIs on `PATH`.
pub(in crate::commands) fn resolve_external_editor(
    preferred: Option<&str>,
) -> Result<Option<PathBuf>, &'static str> {
    use pamu_adapter_support::process::resolve_executable;
    if let Some(configured) = preferred.map(str::trim).filter(|v| !v.is_empty()) {
        let candidate = Path::new(configured);
        if is_direct_editor_target(candidate) {
            return Ok(Some(candidate.to_path_buf()));
        }
        return resolve_executable(configured, None, external_editor_entry)
            .map(Some)
            .map_err(|_| "找不到已配置的外部编辑器，请检查设置中的编辑器路径");
    }
    for cli in ["code", "cursor", "zed", "windsurf"] {
        if let Ok(found) = resolve_executable(cli, None, external_editor_entry) {
            return Ok(Some(found));
        }
    }
    Ok(None)
}

/// Resolves a Windows `.cmd`/`.bat` IDE shim (such as `bin\code.cmd`) to its native `.exe` binary
/// without invoking `cmd.exe`, preventing BatBadBut argument injection and double-quoted path failures.
#[cfg(windows)]
pub(in crate::commands) fn resolve_windows_batch_shim_target(shim_path: &Path) -> Option<PathBuf> {
    let shim_dir = shim_path.parent()?;
    let stem = shim_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    // 1. Check standard VS Code / Electron IDE parent-directory native `.exe` layout (`<root>\bin\<cli>.cmd` -> `<root>\<App>.exe`).
    let electron_exe = match stem.as_str() {
        "code" => Some("Code.exe"),
        "code-insiders" => Some("Code - Insiders.exe"),
        "cursor" => Some("Cursor.exe"),
        "windsurf" => Some("Windsurf.exe"),
        "codium" => Some("VSCodium.exe"),
        "trae" => Some("Trae.exe"),
        _ => None,
    };
    if let Some(exe_name) = electron_exe
        && let Some(parent_root) = shim_dir.parent()
    {
        let candidate = parent_root.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    // 2. Check standard JetBrains same-directory / parent-directory `64.exe` launchers.
    let jetbrains_exe = match stem.as_str() {
        "idea" => Some("idea64.exe"),
        "webstorm" => Some("webstorm64.exe"),
        "rustrover" => Some("rustrover64.exe"),
        "pycharm" => Some("pycharm64.exe"),
        "goland" => Some("goland64.exe"),
        "clion" => Some("clion64.exe"),
        "rider" => Some("rider64.exe"),
        _ => None,
    };
    if let Some(exe_name) = jetbrains_exe {
        for base in [Some(shim_dir), shim_dir.parent()].into_iter().flatten() {
            let candidate = base.join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 3. Parse a static `.exe` target referenced inside the batch shim (e.g. `"%~dp0\..\MyEditor.exe"`).
    let content = std::fs::read(shim_path).ok()?;
    let text = String::from_utf8_lossy(&content[..content.len().min(8 * 1024)]);
    let shim_dir_with_sep = format!(
        "{}\\",
        shim_dir.to_string_lossy().trim_end_matches(['\\', '/'])
    );
    for segment in text.split('"') {
        let trimmed = segment.trim();
        if !trimmed.to_ascii_lowercase().ends_with(".exe") {
            continue;
        }
        let expanded = trimmed
            .replace("%~dp0\\", &shim_dir_with_sep)
            .replace("%~dp0/", &shim_dir_with_sep)
            .replace("%~dp0", &shim_dir_with_sep);
        if expanded.contains('%') {
            continue;
        }
        let candidate = PathBuf::from(expanded);
        if candidate.is_file() {
            return dunce::canonicalize(&candidate).ok().or(Some(candidate));
        }
    }
    None
}

/// Builds a detached OS command for launching `editor_path` directly without invoking `cmd.exe`.
pub(in crate::commands) fn build_external_editor_command(
    editor_path: &Path,
    args: &[String],
) -> Result<std::process::Command, &'static str> {
    #[cfg(target_os = "macos")]
    if is_macos_app_bundle(editor_path) {
        let mut cmd = if let Some(cli) = resolve_macos_app_bundle_cli(editor_path) {
            let mut direct = pamu_adapter_support::process::std_command(&cli);
            direct.args(args);
            direct
        } else {
            let mut open_cmd =
                pamu_adapter_support::process::std_command(Path::new("/usr/bin/open"));
            open_cmd.arg("-a").arg(editor_path);
            if !args.is_empty() {
                open_cmd.arg("--args").args(args);
            }
            open_cmd
        };
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        return Ok(cmd);
    }
    #[cfg(windows)]
    let resolved_path = if is_windows_batch_script(editor_path) {
        resolve_windows_batch_shim_target(editor_path)
            .ok_or("外部编辑器脚本无法解析到原生可执行程序，请在设置中直接选择 .exe 路径")?
    } else {
        editor_path.to_path_buf()
    };
    #[cfg(not(windows))]
    let resolved_path = editor_path.to_path_buf();

    let mut cmd = pamu_adapter_support::process::std_command(&resolved_path);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    Ok(cmd)
}

/// Validates and canonicalizes a `~/...` user-global rule or `SKILL.md` file strictly within
/// the allowlisted roots exported by `pamu_agent_runtime::extensions`, rejecting symlinks and escapes.
pub(in crate::commands) fn resolve_allowlisted_user_extension_path(
    home_dir: &Path,
    display_path: &str,
) -> Result<PathBuf, &'static str> {
    let trimmed = display_path.trim();
    let Some(rel) = trimmed.strip_prefix("~/") else {
        return Err("仅允许打开已白名单授权的用户全局规则或技能文件");
    };
    if rel.is_empty()
        || rel.contains('\0')
        || rel.contains('\\')
        || rel
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("无效的用户全局扩展文件路径");
    }

    let expected_file_name = Path::new(rel)
        .file_name()
        .ok_or("无效的用户全局扩展文件路径")?;
    let allowed_root =
        if pamu_agent_runtime::extensions::USER_GLOBAL_RULE_RELATIVE_PATHS.contains(&rel) {
            let mut parent = home_dir.to_path_buf();
            if let Some(dir) = Path::new(rel).parent() {
                parent.push(dir);
            }
            parent
        } else if let Some(root_prefix) =
            pamu_agent_runtime::extensions::USER_GLOBAL_SKILL_ROOT_RELATIVE_PATHS
                .iter()
                .find(|prefix| {
                    rel.strip_prefix(**prefix)
                        .is_some_and(|rest| rest.starts_with('/'))
                })
        {
            if expected_file_name != std::ffi::OsStr::new("SKILL.md") {
                return Err("仅允许打开技能目录下的 SKILL.md 文件");
            }
            home_dir.join(root_prefix)
        } else {
            return Err("仅允许打开已白名单授权的用户全局规则或技能文件");
        };

    let candidate = home_dir.join(rel);
    let candidate_meta =
        std::fs::symlink_metadata(&candidate).map_err(|_| "目标规则或技能文件不存在或不可访问")?;
    if candidate_meta.file_type().is_symlink() || !candidate_meta.file_type().is_file() {
        return Err("已阻止符号链接或无效的用户全局扩展文件路径");
    }
    let canonical_root =
        dunce::canonicalize(&allowed_root).map_err(|_| "用户全局扩展目录不存在或不可访问")?;
    let canonical_target =
        dunce::canonicalize(&candidate).map_err(|_| "目标规则或技能文件不存在或不可访问")?;
    if !canonical_target.starts_with(&canonical_root)
        || canonical_target.file_name() != Some(expected_file_name)
    {
        return Err("已阻止越界或无效的用户全局扩展文件路径");
    }
    Ok(canonical_target)
}
