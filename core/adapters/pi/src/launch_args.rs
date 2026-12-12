//! Pi custom launch argument tokenizer, reserved-flag validator, and subprocess environment helper.
//! Prevents user-configured `launch_args` from overriding Pamu-managed RPC transport, approval
//! extension injection, or session binding while forwarding safe Pi CLI options.

use std::path::PathBuf;

use tokio::process::Command;

use pamu_adapter_support::auth::inspect_local_api_or_auth_json;
use pamu_provider_api::{
    PiInstanceConfig, ProviderAuthStatus, ProviderDriverConfig, ProviderSettings,
};

/// Reserved flags controlled exclusively by Pamu's RPC lifecycle, extension bridge, or session binding.
const RESERVED_FLAGS: &[&str] = &[
    "--continue",
    "-c",
    "--export",
    "--fork",
    "--help",
    "-h",
    "--list-models",
    "--mode",
    "--no-session",
    "--print",
    "-p",
    "--resume",
    "-r",
    "--session",
    "--session-id",
    "--version",
    "-v",
    "--extension",
    "-e",
    "--no-extensions",
    "-ne",
];

/// Built-in Pi options that consume one following argument value (and split `--flag=value` forms).
const VALUE_FLAGS: &[&str] = &[
    "--api-key",
    "--append-system-prompt",
    "--exclude-tools",
    "-xt",
    "--model",
    "--models",
    "--name",
    "-n",
    "--prompt-template",
    "--provider",
    "--session-dir",
    "--skill",
    "--system-prompt",
    "--theme",
    "--thinking",
    "--tools",
    "-t",
    "--tui-mode",
    "--use-theme",
];

/// Built-in Pi boolean switches that take no value argument.
const BOOLEAN_FLAGS: &[&str] = &[
    "--approve",
    "-a",
    "--no-approve",
    "-na",
    "--no-builtin-tools",
    "-nbt",
    "--no-context-files",
    "-nc",
    "--no-prompt-templates",
    "-np",
    "--no-skills",
    "-ns",
    "--no-themes",
    "--no-tools",
    "-nt",
    "--offline",
    "--verbose",
];

/// Extracts the typed `PiInstanceConfig` block from `settings.driver_config`, if present.
pub(crate) fn pi_config(settings: &ProviderSettings) -> Option<&PiInstanceConfig> {
    match settings.driver_config.as_ref() {
        Some(ProviderDriverConfig::Pi(cfg)) => Some(cfg),
        _ => None,
    }
}

/// Parses and validates optional `launch_args` from `settings`, returning literal argv tokens.
pub(crate) fn resolve_settings_launch_args(
    settings: &ProviderSettings,
) -> Result<Vec<String>, String> {
    let raw = pi_config(settings)
        .and_then(|cfg| cfg.launch_args.as_deref())
        .unwrap_or("");
    resolve_launch_args(raw)
}

/// Tokenizes and validates a Pi `launch_args` string, rejecting reserved or malformed flags.
pub(crate) fn resolve_launch_args(raw: &str) -> Result<Vec<String>, String> {
    if raw.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n')) {
        return Err("Pi launch arguments cannot contain control characters.".into());
    }
    let tokens = tokenize_cli_args(raw)?;
    let args = normalize_builtin_equals_args(tokens);

    let mut has_provider = false;
    let mut has_model = false;
    let mut index = 0;

    while index < args.len() {
        let arg = &args[index];
        if let Some(reserved) = match_reserved_flag(arg) {
            return Err(format!(
                "Pi launch argument '{reserved}' is reserved by Pamu and cannot be overridden."
            ));
        }
        if arg == "--" {
            return Err("Pi launch arguments cannot include '--' or positional prompts.".into());
        }
        if VALUE_FLAGS.contains(&arg.as_str()) {
            let Some(_value) = args.get(index + 1) else {
                return Err(format!("Pi launch argument '{arg}' requires a value."));
            };
            if arg == "--provider" {
                has_provider = true;
            } else if arg == "--model" {
                has_model = true;
            }
            index += 2;
            continue;
        }
        if BOOLEAN_FLAGS.contains(&arg.as_str()) || (arg.starts_with("--") && arg.contains('=')) {
            index += 1;
            continue;
        }
        if arg.starts_with("--") {
            // Allow arbitrary long flags from user extensions, consuming one optional non-flag value.
            if let Some(next) = args.get(index + 1)
                && !next.starts_with('-')
                && !next.starts_with('@')
            {
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if arg.starts_with('-') {
            return Err(format!(
                "Pi launch argument '{arg}' is not supported by Pamu."
            ));
        }
        return Err(format!(
            "Pi launch arguments cannot include positional prompt '{arg}'."
        ));
    }

    if has_provider && !has_model {
        return Err("Pi launch argument '--provider' requires '--model'.".into());
    }

    Ok(args)
}

/// Injects hydrated instance environment variables into a spawned Pi command.
pub(crate) fn apply_instance_environment(command: &mut Command, settings: &ProviderSettings) {
    for (key, value) in &settings.runtime.environment {
        command.env(key, value);
    }
}

/// Resolves Pi's agent configuration directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
pub(crate) fn resolve_pi_agent_dir(settings: &ProviderSettings) -> Option<PathBuf> {
    if let Some((_, raw)) = settings
        .runtime
        .environment
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PI_CODING_AGENT_DIR"))
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some(raw) = std::env::var_os("PI_CODING_AGENT_DIR")
        && !raw.is_empty()
    {
        return Some(PathBuf::from(raw));
    }
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    } else {
        std::env::var_os("HOME")
    }?;
    Some(PathBuf::from(home).join(".pi").join("agent"))
}

/// Inspects Pi authentication readiness from `--api-key` launch args, instance env, `auth.json`, and ambient env.
pub(crate) fn inspect_local_auth(
    settings: &ProviderSettings,
    launch_args: &[String],
) -> ProviderAuthStatus {
    let has_cli_api_key = launch_args
        .windows(2)
        .any(|pair| pair[0] == "--api-key" && !pair[1].trim().is_empty());
    if has_cli_api_key {
        return ProviderAuthStatus::Authenticated {
            label: Some("API Key (--api-key)".into()),
            account: None,
        };
    }
    let mut auth_paths = Vec::new();
    if let Some(agent_dir) = resolve_pi_agent_dir(settings) {
        auth_paths.push(agent_dir.join("auth.json"));
    }
    inspect_local_api_or_auth_json(&settings.runtime.environment, &auth_paths, true)
}

/// Checks whether `arg` matches any reserved flag directly or via `--flag=value` / `-e=value`.
fn match_reserved_flag(arg: &str) -> Option<&'static str> {
    for &reserved in RESERVED_FLAGS {
        if arg == reserved {
            return Some(reserved);
        }
        if let Some(rest) = arg.strip_prefix(reserved)
            && rest.starts_with('=')
        {
            return Some(reserved);
        }
    }
    None
}

/// Splits known built-in `--flag=value` tokens into `[flag, value]` pairs while preserving custom flags.
fn normalize_builtin_equals_args(tokens: Vec<String>) -> Vec<String> {
    let mut normalized = Vec::with_capacity(tokens.len());
    for token in tokens {
        if let Some((flag, value)) = token.split_once('=')
            && !flag.is_empty()
            && VALUE_FLAGS.contains(&flag)
            && match_reserved_flag(&token).is_none()
        {
            normalized.push(flag.to_string());
            normalized.push(value.to_string());
        } else {
            normalized.push(token);
        }
    }
    normalized
}

/// Splits a shell-like CLI argument string into tokens while rejecting unmatched quotes.
fn tokenize_cli_args(raw: &str) -> Result<Vec<String>, String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut has_token = false;
    let mut quote: Option<char> = None;
    let mut chars = raw.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            Some('"') => {
                if ch == '"' {
                    quote = None;
                } else if ch == '\\' {
                    if let Some(&next) = chars.peek()
                        && matches!(next, '"' | '\\' | '$' | '`')
                    {
                        current.push(chars.next().unwrap());
                    } else {
                        current.push(ch);
                    }
                } else {
                    current.push(ch);
                }
            }
            Some(_) => unreachable!(),
            None => {
                if ch.is_whitespace() {
                    if has_token {
                        tokens.push(std::mem::take(&mut current));
                        has_token = false;
                    }
                } else if ch == '\'' || ch == '"' {
                    quote = Some(ch);
                    has_token = true;
                } else if ch == '\\' {
                    has_token = true;
                    if let Some(&next) = chars.peek()
                        && (next.is_whitespace() || matches!(next, '\'' | '"'))
                    {
                        current.push(chars.next().unwrap());
                    } else {
                        current.push(ch);
                    }
                } else {
                    has_token = true;
                    current.push(ch);
                }
            }
        }
    }

    if let Some(open) = quote {
        return Err(format!(
            "Pi launch arguments contain an unmatched {open} quote."
        ));
    }
    if has_token {
        tokens.push(current);
    }
    Ok(tokens)
}
