//! Recursive shell wrapper and launcher unwrapper for per-workspace command allow/deny
//! rule evaluation, pairing strict POSIX/Windows deny views with safe top-level allow unwrapping.

use super::HostPlatform;
use super::tokenizer::{ParseConfig, ParseMode, tokenize_and_split};
use super::windows_safe::{parse_safe_cmd_allow_script, parse_safe_powershell_allow_script};
use super::wrappers::{ScriptDialect, WrapperOutcome, classify_wrapper, is_unsafe_builtin};

/// Maximum recursive unwrapping depth for shell wrappers (`sh -c`, `bash -c`, etc.).
const MAX_SHELL_UNWRAP_DEPTH: usize = 4;

/// Parsed representation of a shell command string split into executable segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedShellCommand {
    /// Segments evaluated for allow matching (transparent wrappers unwrapped).
    pub allow_segments: Vec<Vec<String>>,
    /// All raw and unwrapped segments evaluated for deny matching (fail-closed).
    pub deny_segments: Vec<Vec<String>>,
    /// True when unsafe syntax, dynamic expansion, or unmodeled wrappers require interactive `Ask`.
    pub has_unsafe_syntax: bool,
    /// True when nested shell wrapping exceeded `MAX_SHELL_UNWRAP_DEPTH`.
    pub depth_exceeded: bool,
    /// True when the entire top-level input unwrapped cleanly as a single POSIX shell wrapper.
    pub unwrapped_single_posix_wrapper: bool,
}

/// Parses a raw shell command string under strict POSIX rules (primary Deny view).
pub(crate) fn parse_shell_command(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseConfig::strict(ParseMode::Posix))
}

/// Parses a raw shell command string for platform-aware Allow evaluation.
pub(crate) fn parse_shell_command_for_allow(
    command: &str,
    platform: HostPlatform,
) -> ParsedShellCommand {
    let config = match platform {
        HostPlatform::Posix => ParseConfig::allow_posix(),
        HostPlatform::Windows => ParseConfig::allow_windows(),
    };
    parse_shell_command_depth(command, 0, config)
}

/// Parses a command treating unquoted backslashes as literal path separators (deny-only Windows view).
pub(crate) fn parse_shell_command_windows_literal(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseConfig::strict(ParseMode::Windows))
}

/// Parses a command using `cmd.exe` deny-only rules (literal `\` and literal `'`).
pub(crate) fn parse_shell_command_windows_cmd(command: &str) -> ParsedShellCommand {
    parse_shell_command_depth(command, 0, ParseConfig::strict(ParseMode::WindowsCmd))
}

/// Unwraps a pre-tokenized argv segment directly for Allow evaluation without lossy re-quoting.
pub(crate) fn parse_argv_command_for_allow(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_inner(argv, ParseConfig::allow_posix(), true)
}

/// Unwraps a pre-tokenized argv segment directly for deny evaluation without lossy re-quoting.
pub(crate) fn parse_argv_command_for_deny(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_inner(argv, ParseConfig::strict(ParseMode::Posix), false)
}

/// Unwraps a pre-tokenized argv segment treating unquoted backslashes as literal Windows separators.
pub(crate) fn parse_argv_command_for_deny_windows_literal(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_inner(argv, ParseConfig::strict(ParseMode::Windows), false)
}

/// Unwraps a pre-tokenized argv segment using `cmd.exe` deny-only rules (literal `\` and literal `'`).
pub(crate) fn parse_argv_command_for_deny_windows_cmd(argv: &[String]) -> ParsedShellCommand {
    parse_argv_command_inner(argv, ParseConfig::strict(ParseMode::WindowsCmd), false)
}

fn parse_argv_command_inner(
    argv: &[String],
    config: ParseConfig,
    allow_top_level_safe_wrappers: bool,
) -> ParsedShellCommand {
    let mut allow_segments = Vec::new();
    let mut deny_segments = Vec::new();
    let mut has_unsafe_syntax = false;
    let mut depth_exceeded = false;
    let mut unwrapped_single_posix_wrapper = false;
    let mut accum = UnwrapAccum {
        allow_segments: &mut allow_segments,
        deny_segments: &mut deny_segments,
        has_unsafe_syntax: &mut has_unsafe_syntax,
        depth_exceeded: &mut depth_exceeded,
    };
    unwrap_segment(
        argv.to_vec(),
        0,
        config,
        allow_top_level_safe_wrappers,
        &mut accum,
        Some(&mut unwrapped_single_posix_wrapper),
    );
    ParsedShellCommand {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
        depth_exceeded,
        unwrapped_single_posix_wrapper,
    }
}

/// Recursively unwraps shell and launcher wrappers with bounded nesting depth.
fn parse_shell_command_depth(
    command: &str,
    depth: usize,
    config: ParseConfig,
) -> ParsedShellCommand {
    let (raw_segments, embedded_subs, mut has_unsafe_syntax) = tokenize_and_split(command, config);
    let mut allow_segments = Vec::with_capacity(raw_segments.len());
    let mut deny_segments = Vec::with_capacity(raw_segments.len());
    let mut depth_exceeded = false;
    let mut unwrapped_single_posix_wrapper = false;
    let single_top_segment = depth == 0 && raw_segments.len() == 1 && embedded_subs.is_empty();
    let allow_top_level_safe_wrappers = single_top_segment && !has_unsafe_syntax;

    {
        let mut accum = UnwrapAccum {
            allow_segments: &mut allow_segments,
            deny_segments: &mut deny_segments,
            has_unsafe_syntax: &mut has_unsafe_syntax,
            depth_exceeded: &mut depth_exceeded,
        };
        for segment in raw_segments {
            let mut posix_flag = false;
            unwrap_segment(
                segment,
                depth,
                config,
                allow_top_level_safe_wrappers,
                &mut accum,
                single_top_segment.then_some(&mut posix_flag),
            );
            unwrapped_single_posix_wrapper |= posix_flag;
        }
    }
    for sub in embedded_subs {
        if depth >= MAX_SHELL_UNWRAP_DEPTH {
            has_unsafe_syntax = true;
            depth_exceeded = true;
            deny_segments.push(vec![sub]);
        } else {
            let nested = parse_shell_command_depth(&sub, depth + 1, config);
            has_unsafe_syntax |= nested.has_unsafe_syntax;
            depth_exceeded |= nested.depth_exceeded;
            deny_segments.extend(nested.deny_segments);
        }
    }

    ParsedShellCommand {
        allow_segments,
        deny_segments,
        has_unsafe_syntax,
        depth_exceeded,
        unwrapped_single_posix_wrapper,
    }
}

/// Mutable segment/flag accumulators threaded through unwrap helpers.
struct UnwrapAccum<'a> {
    allow_segments: &'a mut Vec<Vec<String>>,
    deny_segments: &'a mut Vec<Vec<String>>,
    has_unsafe_syntax: &'a mut bool,
    depth_exceeded: &'a mut bool,
}

/// Unwraps one command segment (including launcher chains) into allow/deny segment lists.
fn unwrap_segment(
    mut current: Vec<String>,
    mut depth: usize,
    config: ParseConfig,
    mut allow_top_level_safe_wrappers: bool,
    accum: &mut UnwrapAccum<'_>,
    mut single_posix_flag: Option<&mut bool>,
) {
    loop {
        accum.deny_segments.push(current.clone());
        match classify_wrapper(&current, depth == 0 && allow_top_level_safe_wrappers) {
            WrapperOutcome::None => {
                if is_unsafe_builtin(&current) {
                    *accum.has_unsafe_syntax = true;
                }
                accum.allow_segments.push(current);
                return;
            }
            WrapperOutcome::Script {
                inner,
                extra_deny_scripts,
                dialect,
                force_unsafe,
            } => {
                if depth == 0
                    && dialect == ScriptDialect::Posix
                    && !force_unsafe
                    && !*accum.has_unsafe_syntax
                    && let Some(flag) = single_posix_flag.take()
                {
                    *flag = true;
                }
                unwrap_script_outcome(
                    current,
                    inner,
                    extra_deny_scripts,
                    dialect,
                    force_unsafe,
                    depth,
                    config,
                    accum,
                );
                return;
            }
            WrapperOutcome::DualScriptAndCommand {
                script,
                tokens,
                dialect,
                force_unsafe,
            } => {
                *accum.has_unsafe_syntax |= force_unsafe;
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *accum.has_unsafe_syntax = true;
                    *accum.depth_exceeded = true;
                    accum.deny_segments.push(vec![script]);
                    accum.deny_segments.push(tokens);
                    accum.allow_segments.push(current);
                    return;
                }
                let nested = parse_shell_command_depth(&script, depth + 1, config);
                *accum.depth_exceeded |= nested.depth_exceeded;
                accum.deny_segments.extend(nested.deny_segments);
                parse_dialect_deny_views(&script, dialect, depth + 1, config.mode, accum);
                current = tokens;
                depth += 1;
                allow_top_level_safe_wrappers = false;
            }
            WrapperOutcome::EnvSplit { payload, trailing } => {
                unwrap_env_split(current, payload, trailing, depth, config, accum);
                return;
            }
            WrapperOutcome::InnerCommand {
                inner,
                force_unsafe,
            } => {
                *accum.has_unsafe_syntax |= force_unsafe;
                if inner.is_empty() {
                    *accum.has_unsafe_syntax = true;
                    accum.allow_segments.push(current);
                    return;
                }
                if depth >= MAX_SHELL_UNWRAP_DEPTH {
                    *accum.has_unsafe_syntax = true;
                    *accum.depth_exceeded = true;
                    accum.deny_segments.push(inner);
                    accum.allow_segments.push(current);
                    return;
                }
                current = inner;
                depth += 1;
                allow_top_level_safe_wrappers = false;
            }
            WrapperOutcome::ShellPrefix { inner } => {
                // POSIX prefix keywords/builtins strictly shrink `current`, so unwrapping chains
                // always terminates without consuming recursive shell-script unwrap depth.
                *accum.has_unsafe_syntax = true;
                allow_top_level_safe_wrappers = false;
                if inner.is_empty() {
                    accum.allow_segments.push(current);
                    return;
                }
                current = inner;
            }
            WrapperOutcome::OpaqueUnsafe => {
                *accum.has_unsafe_syntax = true;
                accum.allow_segments.push(current);
                return;
            }
        }
    }
}

/// Appends dialect-specific deny segments for unwrapped Windows `cmd` or PowerShell scripts.
fn parse_dialect_deny_views(
    script: &str,
    dialect: ScriptDialect,
    next_depth: usize,
    primary_mode: ParseMode,
    accum: &mut UnwrapAccum<'_>,
) {
    let target_mode = match dialect {
        ScriptDialect::Posix => return,
        ScriptDialect::WindowsCmd => ParseMode::WindowsCmd,
        ScriptDialect::WindowsPowerShell => ParseMode::Windows,
    };
    if target_mode != primary_mode {
        let extra = parse_shell_command_depth(script, next_depth, ParseConfig::strict(target_mode));
        *accum.depth_exceeded |= extra.depth_exceeded;
        accum.deny_segments.extend(extra.deny_segments);
    }
}

/// Unwraps one shell script payload and any alternate deny-only script candidates.
/// Windows `cmd` and PowerShell scripts never feed into POSIX Allow parsing; when eligible,
/// they route strictly through `windows_safe` metacharacter-rejecting splitters.
#[expect(
    clippy::too_many_arguments,
    reason = "internal wrapper unwrapper threading script metadata and accumulators"
)]
fn unwrap_script_outcome(
    current: Vec<String>,
    inner: String,
    extra_deny_scripts: Vec<String>,
    dialect: ScriptDialect,
    force_unsafe: bool,
    depth: usize,
    config: ParseConfig,
    accum: &mut UnwrapAccum<'_>,
) {
    *accum.has_unsafe_syntax |= force_unsafe;
    if depth >= MAX_SHELL_UNWRAP_DEPTH {
        *accum.has_unsafe_syntax = true;
        *accum.depth_exceeded = true;
        accum.deny_segments.push(vec![inner]);
        for extra in extra_deny_scripts {
            accum.deny_segments.push(vec![extra]);
        }
        accum.allow_segments.push(current);
        return;
    }
    match dialect {
        ScriptDialect::Posix => {
            let inner_config = ParseConfig {
                mode: ParseMode::Posix,
                allow_posix_git_ref_modifiers: config.allow_posix_git_ref_modifiers,
                preserve_windows_paths: false,
            };
            let nested = parse_shell_command_depth(&inner, depth + 1, inner_config);
            if nested.has_unsafe_syntax || nested.allow_segments.is_empty() {
                *accum.has_unsafe_syntax = true;
            }
            *accum.depth_exceeded |= nested.depth_exceeded;
            accum.allow_segments.extend(nested.allow_segments);
            accum.deny_segments.extend(nested.deny_segments);
            for extra in extra_deny_scripts {
                let extra_nested = parse_shell_command_depth(&extra, depth + 1, inner_config);
                *accum.depth_exceeded |= extra_nested.depth_exceeded;
                accum.deny_segments.extend(extra_nested.deny_segments);
            }
        }
        ScriptDialect::WindowsCmd | ScriptDialect::WindowsPowerShell => {
            if !force_unsafe {
                let safe_segments = match dialect {
                    ScriptDialect::WindowsCmd => parse_safe_cmd_allow_script(&inner),
                    ScriptDialect::WindowsPowerShell => parse_safe_powershell_allow_script(&inner),
                    ScriptDialect::Posix => None,
                };
                match safe_segments {
                    Some(segments) if !segments.is_empty() => {
                        accum.allow_segments.extend(segments);
                    }
                    _ => {
                        *accum.has_unsafe_syntax = true;
                    }
                }
            }
            let deny_nested = parse_shell_command_depth(&inner, depth + 1, config);
            *accum.depth_exceeded |= deny_nested.depth_exceeded;
            accum.deny_segments.extend(deny_nested.deny_segments);
            parse_dialect_deny_views(&inner, dialect, depth + 1, config.mode, accum);
        }
    }
}

/// Unwraps `env -S` / `--split-string` payloads recursively while preserving trailing arguments.
fn unwrap_env_split(
    current: Vec<String>,
    payload: String,
    trailing: Vec<String>,
    depth: usize,
    config: ParseConfig,
    accum: &mut UnwrapAccum<'_>,
) {
    *accum.has_unsafe_syntax = true;
    if depth >= MAX_SHELL_UNWRAP_DEPTH {
        *accum.depth_exceeded = true;
        let mut raw_inner = vec![payload];
        raw_inner.extend(trailing);
        accum.deny_segments.push(raw_inner);
        accum.allow_segments.push(current);
        return;
    }
    let (mut split_segments, split_subs, split_unsafe) = tokenize_and_split(&payload, config);
    *accum.has_unsafe_syntax |= split_unsafe;
    for sub in split_subs {
        let nested = parse_shell_command_depth(&sub, depth + 1, config);
        *accum.depth_exceeded |= nested.depth_exceeded;
        accum.deny_segments.extend(nested.deny_segments);
    }
    if !trailing.is_empty() {
        if let Some(last) = split_segments.last_mut() {
            last.extend(trailing);
        } else {
            split_segments.push(trailing);
        }
    }
    if split_segments.is_empty() {
        accum.allow_segments.push(current);
        return;
    }
    for seg in split_segments {
        unwrap_segment(seg, depth + 1, config, false, accum, None);
    }
}
