//! Shell wrapper, Windows command host, and launcher prefix classifiers for
//! fail-closed command rule unwrapping.

use super::matcher::executable_basename;

/// Shell language dialect of an unwrapped wrapper script payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ScriptDialect {
    Posix,
    WindowsCmd,
    WindowsPowerShell,
}

/// Explicit outer shell host identified from a command's executable token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ExplicitShellKind {
    None,
    Posix,
    WindowsCmd,
    WindowsPowerShell,
}

/// Classification of a shell wrapper or command launcher prefix.
pub(super) enum WrapperOutcome {
    None,
    Script {
        inner: String,
        extra_deny_scripts: Vec<String>,
        dialect: ScriptDialect,
        force_unsafe: bool,
    },
    DualScriptAndCommand {
        script: String,
        tokens: Vec<String>,
        dialect: ScriptDialect,
        force_unsafe: bool,
    },
    EnvSplit {
        payload: String,
        trailing: Vec<String>,
    },
    InnerCommand {
        inner: Vec<String>,
        force_unsafe: bool,
    },
    ShellPrefix {
        inner: Vec<String>,
    },
    OpaqueUnsafe,
}

/// Classifies POSIX shells, shell prefix keywords/builtins, Windows `cmd`/`powershell`, and launcher wrappers.
/// When `allow_top_level_safe_wrappers` is true (depth 0, sole clean segment), permits clean
/// top-level POSIX `-l` login flags and strict-allowlist `cmd /c` / PowerShell `-Command` unwrapping.
pub(super) fn classify_wrapper(
    segment: &[String],
    allow_top_level_safe_wrappers: bool,
) -> WrapperOutcome {
    let tokens = strip_leading_env_assignments(segment);
    let had_leading_env = tokens.len() != segment.len();
    let allow_clean_wrapper = allow_top_level_safe_wrappers && !had_leading_env;
    let Some(first) = tokens.first() else {
        return WrapperOutcome::None;
    };
    if let Some(outcome) = classify_shell_prefix(first, &tokens[1..]) {
        return outcome;
    }
    let Some(exe) = executable_basename(first) else {
        return WrapperOutcome::None;
    };
    let exe = exe.strip_suffix(".exe").unwrap_or(&exe);
    if exe == "time" {
        return classify_time_prefix(&tokens[1..]);
    }
    if matches!(exe, "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish") {
        return classify_posix_shell(&tokens[1..], had_leading_env, allow_clean_wrapper);
    }
    if exe == "cmd" {
        return classify_cmd_shell(&tokens[1..], allow_clean_wrapper);
    }
    if matches!(exe, "powershell" | "pwsh") {
        return classify_powershell(&tokens[1..], allow_clean_wrapper);
    }
    if exe == "eval" {
        let rest = if tokens.get(1).is_some_and(|tok| tok == "--") {
            &tokens[2..]
        } else {
            &tokens[1..]
        };
        return if rest.is_empty() {
            WrapperOutcome::OpaqueUnsafe
        } else {
            WrapperOutcome::Script {
                inner: rest.join(" "),
                extra_deny_scripts: Vec::new(),
                dialect: ScriptDialect::Posix,
                force_unsafe: true,
            }
        };
    }
    classify_launcher(exe, &tokens[1..])
}

/// Detects `-c` (including combined clusters like `-ce`, `-lc`, `-cu`) and skips option args
/// both before and after `-c` so trailing flags cannot hide the executed script payload.
fn classify_posix_shell(
    args: &[String],
    had_leading_env: bool,
    allow_login_flag: bool,
) -> WrapperOutcome {
    let mut has_non_basic_flag = false;
    let mut found_c = false;
    let mut saw_option_after_c = false;
    let mut had_attached_o_opt = false;
    let mut idx = 0;
    while idx < args.len() {
        let flag = args[idx].as_str();
        if flag == "--" {
            if found_c {
                saw_option_after_c = true;
            }
            idx += 1;
            break;
        }
        if matches!(flag, "-o" | "+o" | "-O" | "+O" | "--rcfile" | "--init-file") {
            has_non_basic_flag = true;
            if found_c {
                saw_option_after_c = true;
            }
            idx += 2;
            continue;
        }
        if flag.starts_with("--") {
            has_non_basic_flag = true;
            if found_c {
                saw_option_after_c = true;
            }
            idx += 1;
            continue;
        }
        if flag.starts_with('+') && flag.len() > 1 {
            has_non_basic_flag = true;
            if found_c {
                saw_option_after_c = true;
            }
            let takes_next = flag.ends_with(['o', 'O'])
                && args
                    .get(idx + 1)
                    .is_some_and(|next| !next.starts_with('-') && !next.starts_with('+'));
            idx += if takes_next { 2 } else { 1 };
            continue;
        }
        if let Some(short) = flag.strip_prefix('-')
            && !short.is_empty()
            && short.chars().all(|c| c.is_ascii_alphabetic())
        {
            if found_c {
                saw_option_after_c = true;
            }
            let (flag_c, attached_o, non_basic, extra_slots) =
                scan_posix_short_flags(short, allow_login_flag);
            found_c |= flag_c;
            had_attached_o_opt |= attached_o;
            has_non_basic_flag |= non_basic;
            idx += 1 + extra_slots;
            continue;
        }
        break;
    }
    if !found_c {
        return WrapperOutcome::None;
    }
    let script_idx = idx;
    let mut extra_deny_scripts = Vec::new();
    if had_attached_o_opt {
        let alt_start = script_idx + 1;
        let alt_idx = if args.get(alt_start).is_some_and(|next| next == "--") {
            alt_start + 1
        } else {
            alt_start
        };
        if let Some(alt_script) = args.get(alt_idx) {
            extra_deny_scripts.push(alt_script.clone());
        }
    }
    let extra_args = args.len() > script_idx + 1;
    match args.get(script_idx) {
        Some(script) => WrapperOutcome::Script {
            inner: script.clone(),
            extra_deny_scripts,
            dialect: ScriptDialect::Posix,
            force_unsafe: had_leading_env
                || has_non_basic_flag
                || had_attached_o_opt
                || saw_option_after_c
                || extra_args,
        },
        None => WrapperOutcome::OpaqueUnsafe,
    }
}

/// Scans one short POSIX option cluster (e.g. `-lc`, `-onoclobber`) without parsing attached option names.
fn scan_posix_short_flags(short: &str, allow_login_flag: bool) -> (bool, bool, bool, usize) {
    let mut found_c = false;
    let mut had_attached_o_opt = false;
    let mut has_non_basic_flag = false;
    let mut extra_arg_slots = 0usize;
    for (offset, ch) in short.char_indices() {
        if ch == 'o' || ch == 'O' {
            has_non_basic_flag = true;
            let rest = &short[offset + ch.len_utf8()..];
            if rest.is_empty() {
                extra_arg_slots += 1;
                continue;
            }
            // Never scan attached option-name characters (e.g. `c` in `-onoclobber`) as flags.
            had_attached_o_opt = true;
            break;
        }
        if ch == 'c' {
            found_c = true;
            continue;
        }
        if ch == 'l' && allow_login_flag {
            continue;
        }
        // Treat nested `-l` and flags like `-x`/`-i` as unsafe.
        if !matches!(ch, 'e' | 'u') {
            has_non_basic_flag = true;
        }
    }
    (
        found_c,
        had_attached_o_opt,
        has_non_basic_flag,
        extra_arg_slots,
    )
}

/// Extracts the attached command suffix after `/c`, `/r`, or `/k` inside a single or chained
/// `cmd.exe` switch token (e.g. `/c`, `/d/c`, `/q/s/c"rm -rf /"`).
fn extract_cmd_exec_switch_attached(flag: &str) -> Option<&str> {
    if !flag.starts_with('/') {
        return None;
    }
    let bytes = flag.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() && bytes[pos] == b'/' {
        let switch = bytes.get(pos + 1).copied()?;
        if matches!(switch, b'c' | b'C' | b'r' | b'R' | b'k' | b'K') {
            return Some(&flag[pos + 2..]);
        }
        if !switch.is_ascii_alphabetic() {
            return None;
        }
        let next_slash = flag[pos + 2..]
            .find('/')
            .map(|offset| pos + 2 + offset)
            .unwrap_or(bytes.len());
        let seg = &flag[pos + 1..next_slash];
        // Allow single-letter flags (`/d`, `/q`, `/s`) and colon-valued flags (`/e:on`, `/t:0a`).
        let valid_leading_switch = seg.len() == 1 || seg.as_bytes().get(1) == Some(&b':');
        if !valid_leading_switch {
            return None;
        }
        pos = next_slash;
    }
    None
}

/// Returns whether `flag` is an allowlisted benign standalone `cmd.exe` pre-flag before `/c`.
fn is_safe_cmd_pre_flag(flag: &str) -> bool {
    flag.eq_ignore_ascii_case("/d")
        || flag.eq_ignore_ascii_case("/q")
        || flag.eq_ignore_ascii_case("/s")
}

/// Detects Windows `cmd.exe /c`, `/r` (synonym for `/c`), and `/k` (including chained `/d/c` and
/// attached `/c"..."`). Only standalone `/c` with allowlisted pre-flags (`/d`, `/q`, `/s`) and a
/// single script argument at top level may route into the safe Allow splitter.
fn classify_cmd_shell(args: &[String], allow_safe_unwrap: bool) -> WrapperOutcome {
    let mut all_pre_flags_safe = true;
    for (idx, flag) in args.iter().enumerate() {
        if flag.eq_ignore_ascii_case("/c") {
            let tail = &args[idx + 1..];
            if tail.is_empty() {
                return WrapperOutcome::OpaqueUnsafe;
            }
            if tail.len() == 1 {
                return WrapperOutcome::Script {
                    inner: tail[0].clone(),
                    extra_deny_scripts: Vec::new(),
                    dialect: ScriptDialect::WindowsCmd,
                    force_unsafe: !(allow_safe_unwrap && all_pre_flags_safe),
                };
            }
            return WrapperOutcome::DualScriptAndCommand {
                script: tail.join(" "),
                tokens: tail.to_vec(),
                dialect: ScriptDialect::WindowsCmd,
                force_unsafe: true,
            };
        }
        if let Some(attached) = extract_cmd_exec_switch_attached(flag) {
            let tail = &args[idx + 1..];
            if !attached.is_empty() {
                let inner = if tail.is_empty() {
                    attached.to_string()
                } else {
                    format!("{attached} {}", tail.join(" "))
                };
                return WrapperOutcome::Script {
                    inner,
                    extra_deny_scripts: Vec::new(),
                    dialect: ScriptDialect::WindowsCmd,
                    force_unsafe: true,
                };
            }
            if tail.is_empty() {
                return WrapperOutcome::OpaqueUnsafe;
            }
            if tail.len() == 1 {
                return WrapperOutcome::Script {
                    inner: tail[0].clone(),
                    extra_deny_scripts: Vec::new(),
                    dialect: ScriptDialect::WindowsCmd,
                    force_unsafe: true,
                };
            }
            return WrapperOutcome::DualScriptAndCommand {
                script: tail.join(" "),
                tokens: tail.to_vec(),
                dialect: ScriptDialect::WindowsCmd,
                force_unsafe: true,
            };
        }
        if !is_safe_cmd_pre_flag(flag) {
            all_pre_flags_safe = false;
        }
    }
    WrapperOutcome::None
}

/// Returns whether `flag` is an allowlisted benign PowerShell flag before `-Command`/`-c`.
fn is_safe_powershell_pre_flag(flag: &str) -> bool {
    let Some(name) = flag.strip_prefix('-') else {
        return false;
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "noprofile" | "nop" | "noninteractive" | "noni" | "nologo" | "nol"
    )
}

/// Detects PowerShell `-Command` (including unambiguous prefixes `-co`..`-command` and `/c`),
/// `-EncodedCommand`, `-File`, or implicit positional script arguments. Only clean top-level
/// `-Command`/`-c` with allowlisted non-profile flags and `tail.len() == 1` may route into the
/// safe PowerShell Allow splitter.
fn classify_powershell(args: &[String], allow_safe_unwrap: bool) -> WrapperOutcome {
    let mut first_positional: Option<usize> = None;
    let mut all_pre_flags_safe = true;
    let mut idx = 0;
    while idx < args.len() {
        let flag = &args[idx];
        let Some(stripped) = flag.strip_prefix('-').or_else(|| flag.strip_prefix('/')) else {
            if first_positional.is_none() {
                first_positional = Some(idx);
            }
            all_pre_flags_safe = false;
            idx += 1;
            continue;
        };
        let (raw_name, attached) = stripped.split_once(':').unwrap_or((stripped, ""));
        let lower = raw_name.to_ascii_lowercase();
        if lower == "c" || (lower.len() >= 2 && "command".starts_with(&lower)) {
            let tail = &args[idx + 1..];
            if !attached.is_empty() {
                let inner = if tail.is_empty() {
                    attached.to_string()
                } else {
                    format!("{attached} {}", tail.join(" "))
                };
                return WrapperOutcome::Script {
                    inner,
                    extra_deny_scripts: Vec::new(),
                    dialect: ScriptDialect::WindowsPowerShell,
                    force_unsafe: true,
                };
            }
            let clean_switch = flag.starts_with('-') && (lower == "c" || lower == "command");
            return unwrap_powershell_script_tail(
                tail,
                allow_safe_unwrap && all_pre_flags_safe && clean_switch,
            );
        }
        if !is_safe_powershell_pre_flag(flag) {
            all_pre_flags_safe = false;
        }
        if matches!(
            lower.as_str(),
            "e" | "ec" | "enc" | "encodedcommand" | "f" | "file"
        ) {
            return WrapperOutcome::OpaqueUnsafe;
        }
        if attached.is_empty()
            && matches!(
                lower.as_str(),
                "executionpolicy"
                    | "ep"
                    | "windowstyle"
                    | "w"
                    | "workingdirectory"
                    | "wd"
                    | "inputformat"
                    | "if"
                    | "outputformat"
                    | "of"
                    | "configurationname"
                    | "custompipename"
                    | "settingsfile"
                    | "version"
            )
        {
            idx += 2;
            continue;
        }
        idx += 1;
    }
    if let Some(pos_idx) = first_positional {
        return unwrap_powershell_script_tail(&args[pos_idx..], false);
    }
    WrapperOutcome::OpaqueUnsafe
}

/// Wraps a PowerShell command tail as a script or dual script+argv outcome.
fn unwrap_powershell_script_tail(tail: &[String], allow_safe_unwrap: bool) -> WrapperOutcome {
    if tail.is_empty() {
        return WrapperOutcome::OpaqueUnsafe;
    }
    if tail.len() == 1 {
        return WrapperOutcome::Script {
            inner: tail[0].clone(),
            extra_deny_scripts: Vec::new(),
            dialect: ScriptDialect::WindowsPowerShell,
            force_unsafe: !allow_safe_unwrap,
        };
    }
    WrapperOutcome::DualScriptAndCommand {
        script: tail.join(" "),
        tokens: tail.to_vec(),
        dialect: ScriptDialect::WindowsPowerShell,
        force_unsafe: true,
    }
}

/// Advances past leading launcher flags using left-to-right POSIX `getopt` scanning and `--`.
/// Returns `None` when a value-taking flag appears without its required operand.
fn skip_launcher_flags(args: &[String], value_flags: &[&str], skip_env: bool) -> Option<usize> {
    let mut i = 0;
    while i < args.len() {
        let tok = args[i].as_str();
        if tok == "--" {
            return Some(i + 1);
        }
        if value_flags.contains(&tok) {
            if i + 1 >= args.len() {
                return None;
            }
            i += 2;
            continue;
        }
        if let Some(short) = tok.strip_prefix('-')
            && !short.starts_with('-')
            && !short.is_empty()
        {
            let mut consumes_next = false;
            for (offset, ch) in short.char_indices() {
                let takes_value = value_flags
                    .iter()
                    .any(|f| f.len() == 2 && f.starts_with('-') && f.ends_with(ch));
                if takes_value {
                    consumes_next = short[offset + ch.len_utf8()..].is_empty();
                    break;
                }
            }
            if consumes_next {
                if i + 1 >= args.len() {
                    return None;
                }
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if tok.starts_with('-') || (skip_env && is_env_assignment(tok)) {
            i += 1;
            continue;
        }
        break;
    }
    Some(i)
}

/// Parses `env` flags left-to-right, unwrapping `-S`/`--split-string` with trailing args preserved.
fn classify_env_launcher(args: &[String]) -> WrapperOutcome {
    let mut i = 0;
    while i < args.len() {
        let tok = args[i].as_str();
        if tok == "--" {
            i += 1;
            break;
        }
        if tok == "-S" || tok == "--split-string" {
            return match args.get(i + 1) {
                Some(payload) => WrapperOutcome::EnvSplit {
                    payload: payload.clone(),
                    trailing: args.get(i + 2..).unwrap_or_default().to_vec(),
                },
                None => WrapperOutcome::OpaqueUnsafe,
            };
        }
        if let Some(payload) = tok.strip_prefix("--split-string=") {
            return if payload.is_empty() {
                WrapperOutcome::OpaqueUnsafe
            } else {
                WrapperOutcome::EnvSplit {
                    payload: payload.to_string(),
                    trailing: args.get(i + 1..).unwrap_or_default().to_vec(),
                }
            };
        }
        if matches!(tok, "-u" | "-C" | "--unset" | "--chdir") {
            if i + 1 >= args.len() {
                return WrapperOutcome::OpaqueUnsafe;
            }
            i += 2;
            continue;
        }
        if let Some(short) = tok.strip_prefix('-')
            && !short.starts_with('-')
            && !short.is_empty()
        {
            let mut consumes_next = false;
            for (offset, ch) in short.char_indices() {
                if ch == 'S' {
                    let rest = &short[offset + ch.len_utf8()..];
                    return if !rest.is_empty() {
                        WrapperOutcome::EnvSplit {
                            payload: rest.to_string(),
                            trailing: args.get(i + 1..).unwrap_or_default().to_vec(),
                        }
                    } else {
                        match args.get(i + 1) {
                            Some(payload) => WrapperOutcome::EnvSplit {
                                payload: payload.clone(),
                                trailing: args.get(i + 2..).unwrap_or_default().to_vec(),
                            },
                            None => WrapperOutcome::OpaqueUnsafe,
                        }
                    };
                }
                if ch == 'u' || ch == 'C' {
                    consumes_next = short[offset + ch.len_utf8()..].is_empty();
                    break;
                }
            }
            if consumes_next {
                if i + 1 >= args.len() {
                    return WrapperOutcome::OpaqueUnsafe;
                }
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if tok.starts_with('-') || is_env_assignment(tok) {
            i += 1;
            continue;
        }
        break;
    }
    WrapperOutcome::InnerCommand {
        inner: args.get(i..).unwrap_or_default().to_vec(),
        force_unsafe: true,
    }
}

const EXEC_VALUE_FLAGS: &[&str] = &["-a"];
const SUDO_VALUE_FLAGS: &[&str] = &[
    "-u",
    "-g",
    "-C",
    "-p",
    "-r",
    "-t",
    "-h",
    "-U",
    "-T",
    "-R",
    "-D",
    "--user",
    "--group",
    "--close-from",
    "--prompt",
    "--role",
    "--type",
    "--host",
    "--other-user",
    "--command-timeout",
    "--chroot",
    "--chdir",
];
const NICE_VALUE_FLAGS: &[&str] = &["-n", "--adjustment"];
const TIMEOUT_VALUE_FLAGS: &[&str] = &["-k", "--kill-after", "-s", "--signal"];
const XARGS_VALUE_FLAGS: &[&str] = &[
    "-I",
    "-L",
    "-n",
    "-P",
    "-d",
    "-E",
    "-s",
    "-a",
    "-R",
    "--max-args",
    "--max-lines",
    "--max-procs",
    "--delimiter",
    "--eof",
    "--max-chars",
    "--arg-file",
];

/// Unwraps command launcher utilities (`env`, `command`, `exec`, `sudo`, `nohup`, `nice`,
/// `timeout`, `xargs`, `busybox`) for deny inspection while keeping allow evaluation fail-closed.
fn classify_launcher(exe: &str, args: &[String]) -> WrapperOutcome {
    let inner = match exe {
        "env" => return classify_env_launcher(args),
        "command" => {
            let Some(i) = skip_launcher_flags(args, &[], false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            if args
                .get(..i)
                .unwrap_or_default()
                .iter()
                .any(|flag| flag == "-v" || flag == "-V")
            {
                return WrapperOutcome::None;
            }
            args.get(i..).unwrap_or_default().to_vec()
        }
        "exec" => {
            let Some(i) = skip_launcher_flags(args, EXEC_VALUE_FLAGS, false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            args.get(i..).unwrap_or_default().to_vec()
        }
        "nohup" => {
            let Some(i) = skip_launcher_flags(args, &[], false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            args.get(i..).unwrap_or_default().to_vec()
        }
        "sudo" => {
            let Some(i) = skip_launcher_flags(args, SUDO_VALUE_FLAGS, false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            args.get(i..).unwrap_or_default().to_vec()
        }
        "nice" => {
            let Some(i) = skip_launcher_flags(args, NICE_VALUE_FLAGS, false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            args.get(i..).unwrap_or_default().to_vec()
        }
        "timeout" => {
            let Some(mut i) = skip_launcher_flags(args, TIMEOUT_VALUE_FLAGS, false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            // `timeout` places duration immediately before the command executable.
            if i < args.len() {
                i += 1;
            }
            args.get(i..).unwrap_or_default().to_vec()
        }
        "xargs" => {
            let Some(i) = skip_launcher_flags(args, XARGS_VALUE_FLAGS, false) else {
                return WrapperOutcome::OpaqueUnsafe;
            };
            args.get(i..).unwrap_or_default().to_vec()
        }
        "busybox" => args.to_vec(),
        _ => return WrapperOutcome::None,
    };
    WrapperOutcome::InnerCommand {
        inner,
        force_unsafe: true,
    }
}

/// Flags shell meta-builtins (`eval`, `source`, `.`) even after leading env assignments.
pub(super) fn is_unsafe_builtin(segment: &[String]) -> bool {
    let tokens = strip_leading_env_assignments(segment);
    let Some(first) = tokens.first() else {
        return false;
    };
    matches!(first.as_str(), "eval" | "source" | ".")
}

/// Strips leading `KEY=VALUE` environment variable assignments for fail-closed inspection.
pub(super) fn strip_leading_env_assignments(segment: &[String]) -> &[String] {
    let mut start = 0;
    while start < segment.len() && is_env_assignment(&segment[start]) {
        start += 1;
    }
    if start < segment.len() {
        &segment[start..]
    } else {
        segment
    }
}

const TIME_VALUE_FLAGS: &[&str] = &["-f", "--format", "-o", "--output"];

/// Unwraps POSIX shell reserved words and prefix builtins (`!`, `if`, `then`, `else`, `elif`,
/// `while`, `until`, `do`, `builtin`, `coproc`) while forcing `has_unsafe_syntax = true`.
fn classify_shell_prefix(first: &str, args: &[String]) -> Option<WrapperOutcome> {
    match first {
        "!" | "if" | "then" | "else" | "elif" | "while" | "until" | "do" => {
            Some(WrapperOutcome::ShellPrefix {
                inner: args.to_vec(),
            })
        }
        "builtin" => {
            let Some(i) = skip_launcher_flags(args, &[], false) else {
                return Some(WrapperOutcome::OpaqueUnsafe);
            };
            Some(WrapperOutcome::ShellPrefix {
                inner: args.get(i..).unwrap_or_default().to_vec(),
            })
        }
        "coproc" => {
            let has_name_before_compound = args.len() >= 2
                && is_shell_identifier(&args[0])
                && matches!(
                    args[1].as_str(),
                    "if" | "while" | "until" | "for" | "select" | "case" | "[["
                );
            let inner = if has_name_before_compound {
                args[1..].to_vec()
            } else {
                args.to_vec()
            };
            Some(WrapperOutcome::ShellPrefix { inner })
        }
        _ => None,
    }
}

/// Unwraps POSIX `time` (with optional `-p`) and external `time` utilities while keeping allow fail-closed.
fn classify_time_prefix(args: &[String]) -> WrapperOutcome {
    let Some(i) = skip_launcher_flags(args, TIME_VALUE_FLAGS, false) else {
        return WrapperOutcome::OpaqueUnsafe;
    };
    WrapperOutcome::ShellPrefix {
        inner: args.get(i..).unwrap_or_default().to_vec(),
    }
}

/// Returns whether a token is a valid POSIX shell identifier (`[A-Za-z_][A-Za-z0-9_]*`).
fn is_shell_identifier(token: &str) -> bool {
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Returns whether a token has the form `VALID_IDENT=...`.
pub(super) fn is_env_assignment(token: &str) -> bool {
    let Some((key, _)) = token.split_once('=') else {
        return false;
    };
    is_shell_identifier(key)
}
