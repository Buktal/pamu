//! Secret-safe preview projection and `CreateExternalMcpServerInput` assembly for one-click
//! import of read-only provider-native external MCP configurations.
//!
//! Strictly preserves `${env:VAR}` references, blanks detected literal credentials across
//! environment variables, HTTP headers, URLs, and command arguments (wiring redacted CLI args
//! to synthesized encrypted env slots), and never writes to any external provider config file.

use std::collections::{BTreeMap, HashMap, HashSet};

use pamu_provider_api::{
    CreateExternalMcpServerInput, ExternalMcpAuthPatch, ExternalMcpHeaderPatch,
    ExternalMcpRemoteTransportInput, ExternalMcpTransportInput, ExternalMcpTransportKind,
    ProviderEnvVarPatch, SecretFieldPatch, is_valid_env_var_name, is_valid_header_name,
    redaction::{
        REDACTED_MARKER, UrlRedactionPolicy, is_sensitive_key, redact_secrets, redact_url,
    },
};

use crate::{
    ExtensionsError,
    extensions::{
        ImportNativeMcpServerRequest, NativeMcpImportPreview, NativeMcpKeyValueEntry,
        NativeMcpSecretFill, ProviderConfigRoots,
    },
};

use super::native_discovery::{ProviderNativeMcpEntry, discover_provider_native_mcps_with_roots};

/// Discovers and prepares a secret-safe `CreateExternalMcpServerInput` using resolved per-instance
/// config roots. Strictly read-only: never modifies any external provider config file on disk.
pub fn resolve_native_mcp_import_input_with_roots(
    roots: &ProviderConfigRoots,
    request: &ImportNativeMcpServerRequest,
) -> Result<(CreateExternalMcpServerInput, Vec<String>), ExtensionsError> {
    let provider = request.provider.trim().to_ascii_lowercase();
    let source_name = request.source_name.trim();
    if provider.is_empty() || source_name.is_empty() {
        return Err(ExtensionsError::InvalidConfig(
            "Native MCP import requires both provider and sourceName".into(),
        ));
    }
    let discovered = discover_provider_native_mcps_with_roots(roots, Some(&provider));
    let entry = discovered
        .iter()
        .find(|item| {
            item.provider.eq_ignore_ascii_case(&provider)
                && item.name.eq_ignore_ascii_case(source_name)
        })
        .ok_or_else(|| ExtensionsError::NotFound(format!("native:{provider}:{source_name}")))?;
    let preview = build_native_import_preview(entry, false);
    build_native_mcp_import_input(&preview, request)
}

/// Discovers and prepares a secret-safe `CreateExternalMcpServerInput` for one native MCP entry
/// from default user-global provider config roots.
pub fn resolve_native_mcp_import_input(
    home_dir: Option<&std::path::Path>,
    request: &ImportNativeMcpServerRequest,
) -> Result<(CreateExternalMcpServerInput, Vec<String>), ExtensionsError> {
    let roots = ProviderConfigRoots::from_home(home_dir);
    resolve_native_mcp_import_input_with_roots(&roots, request)
}

/// Benign auth scheme prefixes permitted directly before `${env:VAR}` in sensitive fields.
const ALLOWED_ENV_REF_PREFIXES: &[&str] = &["", "bearer", "token", "basic", "apikey", "api-key"];

/// Normalizes OpenCode's `{env:VAR}` shorthand to Pamu's canonical `${env:VAR}` syntax while
/// leaving already-canonical `${env:VAR}` strings untouched across all providers.
pub(super) fn normalize_provider_env_refs(provider: &str, raw: &str) -> String {
    if provider != "opencode" || !raw.contains("{env:") {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len() + 4);
    let mut idx = 0;
    while idx < bytes.len() {
        if raw[idx..].starts_with("{env:") && (idx == 0 || bytes[idx - 1] != b'$') {
            out.push('$');
        }
        let ch = raw[idx..].chars().next().unwrap_or_default();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Strips every well-formed `${env:VAR}` placeholder from `raw`, returning the count of valid
/// placeholders found and the remaining literal string.
fn strip_valid_env_placeholders(raw: &str) -> (usize, String) {
    let mut count = 0;
    let mut remainder = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("${env:") {
        remainder.push_str(&rest[..start]);
        let after = &rest[start + 6..];
        let Some(end) = after.find('}') else {
            remainder.push_str(&rest[start..]);
            return (count, remainder);
        };
        let var_name = after[..end].trim();
        if is_valid_env_var_name(var_name) {
            count += 1;
        } else {
            remainder.push_str(&rest[start..start + 6 + end + 1]);
        }
        rest = &after[end + 1..];
    }
    remainder.push_str(rest);
    (count, remainder)
}

/// Returns whether `raw` relies solely on `${env:VAR}` placeholder(s) (with optional benign auth
/// scheme prefix like `Bearer `) and embeds zero literal secret text.
pub fn is_safe_env_reference_value(raw: &str, key_sensitive: bool) -> bool {
    let (placeholder_count, remainder) = strip_valid_env_placeholders(raw);
    if placeholder_count == 0 {
        return false;
    }
    let trimmed = remainder.trim();
    if key_sensitive {
        let lower = trimmed.to_ascii_lowercase();
        return ALLOWED_ENV_REF_PREFIXES.contains(&lower.as_str());
    }
    !redact_secrets(trimmed).contains(REDACTED_MARKER)
}

/// Returns whether a raw env/header value carries a literal credential that must be blanked.
fn should_redact_key_value(key: &str, raw_value: &str) -> bool {
    let trimmed = raw_value.trim();
    if trimmed.is_empty() {
        return false;
    }
    let sensitive_key = is_sensitive_key(key);
    if is_safe_env_reference_value(trimmed, sensitive_key) {
        return false;
    }
    if sensitive_key {
        return true;
    }
    let (_, remainder) = strip_valid_env_placeholders(trimmed);
    redact_secrets(&remainder).contains(REDACTED_MARKER)
}

/// Extracts and sanitizes a map of native env vars or HTTP headers with case-insensitive dedup.
fn extract_sanitized_entries(
    provider: &str,
    entries: &BTreeMap<String, String>,
    is_header: bool,
    redacted_fields: &mut Vec<String>,
) -> Vec<NativeMcpKeyValueEntry> {
    let mut seen_ci = HashSet::with_capacity(entries.len());
    let mut out = Vec::with_capacity(entries.len());
    for (raw_key, raw_val) in entries {
        let key = raw_key.trim();
        let valid_key = if is_header {
            is_valid_header_name(key)
        } else {
            is_valid_env_var_name(key)
        };
        if !valid_key || !seen_ci.insert(key.to_ascii_lowercase()) {
            continue;
        }
        let normalized = normalize_provider_env_refs(provider, raw_val);
        if should_redact_key_value(key, &normalized) {
            redacted_fields.push(key.to_string());
            out.push(NativeMcpKeyValueEntry {
                name: key.to_string(),
                value: None,
                sensitive: true,
                redacted: true,
            });
        } else {
            out.push(NativeMcpKeyValueEntry {
                name: key.to_string(),
                value: Some(normalized),
                sensitive: false,
                redacted: false,
            });
        }
    }
    out
}

/// Returns whether a CLI flag name (such as `--token` or `--api-key`) introduces a sensitive value.
fn is_sensitive_cli_flag(arg: &str) -> bool {
    let trimmed = arg.trim();
    if !trimmed.starts_with('-') {
        return false;
    }
    let flag_name = trimmed.trim_start_matches('-');
    !flag_name.contains('=') && is_sensitive_key(flag_name)
}

/// Synthesizes a unique uppercase environment variable name for a redacted CLI argument slot.
fn synthesize_arg_env_var_name(hint: Option<&str>, used_upper: &mut HashSet<String>) -> String {
    let stem: String = hint
        .unwrap_or("")
        .trim_start_matches('-')
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() {
                ch.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    let trimmed_stem = stem.trim_matches('_');
    let base = if trimmed_stem.is_empty() {
        "PAMU_IMPORT_ARG_SECRET".to_string()
    } else {
        format!("PAMU_IMPORT_ARG_{trimmed_stem}")
    };
    if is_valid_env_var_name(&base) && used_upper.insert(base.clone()) {
        return base;
    }
    for idx in 2..=99 {
        let candidate = format!("{base}_{idx}");
        if is_valid_env_var_name(&candidate) && used_upper.insert(candidate.clone()) {
            return candidate;
        }
    }
    format!("PAMU_IMPORT_ARG_SECRET_{}", used_upper.len() + 1)
}

/// Allocates a redacted env entry for a stripped CLI secret and returns its `${env:VAR}` placeholder.
fn allocate_arg_secret_placeholder(
    flag_hint: Option<&str>,
    used_env_upper: &mut HashSet<String>,
    env_entries: &mut Vec<NativeMcpKeyValueEntry>,
    redacted_fields: &mut Vec<String>,
) -> String {
    let var_name = synthesize_arg_env_var_name(flag_hint, used_env_upper);
    redacted_fields.push(var_name.clone());
    env_entries.push(NativeMcpKeyValueEntry {
        name: var_name.clone(),
        value: None,
        sensitive: true,
        redacted: true,
    });
    format!("${{env:{var_name}}}")
}

/// Sanitizes CLI arguments, preserving `${env:VAR}` and wiring literal secrets to redacted env slots.
fn sanitize_native_args(
    provider: &str,
    args: &[String],
    env_entries: &mut Vec<NativeMcpKeyValueEntry>,
    redacted_fields: &mut Vec<String>,
) -> Vec<String> {
    let mut used_env_upper: HashSet<String> = env_entries
        .iter()
        .map(|e| e.name.to_ascii_uppercase())
        .collect();
    let mut out = Vec::with_capacity(args.len());
    let mut pending_sensitive_flag: Option<String> = None;

    for raw_arg in args {
        let normalized = normalize_provider_env_refs(provider, raw_arg);
        if let Some(flag_name) = pending_sensitive_flag.take() {
            if is_safe_env_reference_value(&normalized, true) || normalized.trim().is_empty() {
                out.push(normalized);
            } else {
                out.push(allocate_arg_secret_placeholder(
                    Some(&flag_name),
                    &mut used_env_upper,
                    env_entries,
                    redacted_fields,
                ));
            }
            continue;
        }

        if let Some((flag, val)) = normalized.split_once('=')
            && flag.starts_with('-')
            && is_sensitive_key(flag.trim_start_matches('-'))
        {
            if is_safe_env_reference_value(val, true) || val.trim().is_empty() {
                out.push(normalized);
            } else {
                let placeholder = allocate_arg_secret_placeholder(
                    Some(flag),
                    &mut used_env_upper,
                    env_entries,
                    redacted_fields,
                );
                out.push(format!("{flag}={placeholder}"));
            }
            continue;
        }

        let (_, remainder) = strip_valid_env_placeholders(&normalized);
        if redact_secrets(&remainder).contains(REDACTED_MARKER) {
            out.push(allocate_arg_secret_placeholder(
                None,
                &mut used_env_upper,
                env_entries,
                redacted_fields,
            ));
            continue;
        }

        if is_sensitive_cli_flag(&normalized) {
            pending_sensitive_flag = Some(normalized.clone());
        }
        out.push(normalized);
    }

    out
}

/// Sanitizes a remote MCP URL, preserving `${env:VAR}` and benign query params while stripping
/// embedded userinfo or sensitive query secrets.
fn sanitize_native_url(provider: &str, raw_url: &str, redacted_fields: &mut Vec<String>) -> String {
    let normalized = normalize_provider_env_refs(provider, raw_url.trim());
    let (_, remainder) = strip_valid_env_placeholders(&normalized);
    let has_secret_in_url = redact_secrets(&remainder).contains(REDACTED_MARKER);
    if has_secret_in_url {
        redacted_fields.push("url".to_string());
        redact_url(&normalized, UrlRedactionPolicy::ExtensionDeclaration)
    } else {
        normalized
    }
}

/// Projects a discovered native MCP entry into a strictly secret-free `NativeMcpImportPreview`.
pub fn build_native_import_preview(
    entry: &ProviderNativeMcpEntry,
    overrides_native_on_same_name: bool,
) -> NativeMcpImportPreview {
    let mut redacted_fields = Vec::new();
    let command = entry
        .command
        .as_deref()
        .map(|raw| normalize_provider_env_refs(&entry.provider, raw));
    let mut env =
        extract_sanitized_entries(&entry.provider, &entry.env, false, &mut redacted_fields);
    let args = sanitize_native_args(&entry.provider, &entry.args, &mut env, &mut redacted_fields);
    let url = entry
        .url
        .as_deref()
        .map(|raw| sanitize_native_url(&entry.provider, raw, &mut redacted_fields));
    let headers =
        extract_sanitized_entries(&entry.provider, &entry.headers, true, &mut redacted_fields);

    NativeMcpImportPreview {
        provider: entry.provider.clone(),
        source_name: entry.name.clone(),
        source_label: entry.source_label.clone(),
        source_path: entry.source_path.clone(),
        transport_kind: entry.transport_kind,
        command,
        args,
        dropped_cwd: entry.has_cwd,
        native_enabled: entry.native_enabled,
        url,
        env,
        headers,
        redacted_fields,
        overrides_native_on_same_name,
    }
}

/// Builds a secret-safe `CreateExternalMcpServerInput` from a sanitized native preview and user fills.
/// Returns the prepared input plus any redacted field names that remain unfilled after merge.
pub fn build_native_mcp_import_input(
    preview: &NativeMcpImportPreview,
    request: &ImportNativeMcpServerRequest,
) -> Result<(CreateExternalMcpServerInput, Vec<String>), ExtensionsError> {
    let target_name = request
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(preview.source_name.as_str())
        .to_string();
    let mut remaining_redacted: Vec<String> = preview
        .redacted_fields
        .iter()
        .filter(|field| field.as_str() == "url")
        .cloned()
        .collect();

    let transport = match preview.transport_kind {
        ExternalMcpTransportKind::Stdio => {
            let command = preview
                .command
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    ExtensionsError::InvalidConfig(
                        "Native stdio MCP entry is missing a valid command".into(),
                    )
                })?
                .to_string();
            let env = merge_kv_fills(
                &preview.env,
                &request.env_fills,
                KvFillKind::Env,
                &mut remaining_redacted,
                make_env_patch,
            )?;
            ExternalMcpTransportInput::Stdio {
                command,
                args: preview.args.clone(),
                env,
            }
        }
        ExternalMcpTransportKind::StreamableHttp | ExternalMcpTransportKind::Sse => {
            let url = preview
                .url
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    ExtensionsError::InvalidConfig(
                        "Native remote MCP entry is missing a valid URL".into(),
                    )
                })?
                .to_string();
            let headers = merge_kv_fills(
                &preview.headers,
                &request.header_fills,
                KvFillKind::Header,
                &mut remaining_redacted,
                make_header_patch,
            )?;
            let auth = if headers.is_empty() {
                ExternalMcpAuthPatch::None
            } else {
                ExternalMcpAuthPatch::CustomHeaders
            };
            let remote = ExternalMcpRemoteTransportInput { url, headers, auth };
            match preview.transport_kind {
                ExternalMcpTransportKind::StreamableHttp => {
                    ExternalMcpTransportInput::StreamableHttp(remote)
                }
                ExternalMcpTransportKind::Sse => ExternalMcpTransportInput::Sse(remote),
                ExternalMcpTransportKind::Stdio => unreachable!(),
            }
        }
    };

    Ok((
        CreateExternalMcpServerInput {
            id: None,
            name: target_name,
            enabled: request.enabled,
            transport,
        },
        remaining_redacted,
    ))
}

/// Discriminates env-var vs HTTP-header validation rules for shared native import fill merging.
#[derive(Clone, Copy)]
enum KvFillKind {
    Env,
    Header,
}

/// Resolved representation of one merged env/header entry prior to transport patch construction.
enum ResolvedKvValue {
    Plain(String),
    SecretSet(String),
    SecretBlank,
}

/// Classifies a user-supplied fill into plaintext `${env:VAR}` reference vs encrypted secret.
fn classify_fill_value(name: &str, value: &str, sensitive: bool) -> ResolvedKvValue {
    let key_sensitive = sensitive || is_sensitive_key(name);
    if is_safe_env_reference_value(value, key_sensitive) || !key_sensitive {
        ResolvedKvValue::Plain(value.to_string())
    } else {
        ResolvedKvValue::SecretSet(value.to_string())
    }
}

/// Merges sanitized preview key-value entries with user fills using case-insensitive key matching.
fn merge_kv_fills<T>(
    entries: &[NativeMcpKeyValueEntry],
    fills: &[NativeMcpSecretFill],
    kind: KvFillKind,
    remaining_redacted: &mut Vec<String>,
    build: fn(String, ResolvedKvValue) -> T,
) -> Result<Vec<T>, ExtensionsError> {
    let mut fill_map: HashMap<String, &NativeMcpSecretFill> = HashMap::new();
    for fill in fills {
        let key = fill.name.trim();
        let valid = match kind {
            KvFillKind::Env => is_valid_env_var_name(key),
            KvFillKind::Header => is_valid_header_name(key),
        };
        if !valid {
            let label = match kind {
                KvFillKind::Env => "environment variable",
                KvFillKind::Header => "HTTP header",
            };
            return Err(ExtensionsError::InvalidConfig(format!(
                "Invalid {label} name: {key}"
            )));
        }
        fill_map.insert(key.to_ascii_lowercase(), fill);
    }

    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let key_ci = entry.name.to_ascii_lowercase();
        if let Some(fill) = fill_map.remove(&key_ci) {
            let trimmed = fill.value.trim();
            if !trimmed.is_empty() {
                let resolved =
                    classify_fill_value(&entry.name, trimmed, entry.sensitive || fill.sensitive);
                out.push(build(entry.name.clone(), resolved));
                continue;
            }
        }
        if entry.redacted {
            remaining_redacted.push(entry.name.clone());
            out.push(build(entry.name.clone(), ResolvedKvValue::SecretBlank));
        } else {
            out.push(build(
                entry.name.clone(),
                ResolvedKvValue::Plain(entry.value.clone().unwrap_or_default()),
            ));
        }
    }
    for (_, extra) in fill_map {
        let trimmed = extra.value.trim();
        if !trimmed.is_empty() {
            let name = extra.name.trim();
            let resolved = classify_fill_value(name, trimmed, extra.sensitive);
            out.push(build(name.to_string(), resolved));
        }
    }
    Ok(out)
}

/// Converts a resolved env-var value into a `ProviderEnvVarPatch`.
fn make_env_patch(name: String, resolved: ResolvedKvValue) -> ProviderEnvVarPatch {
    match resolved {
        ResolvedKvValue::Plain(value) => ProviderEnvVarPatch {
            name,
            sensitive: false,
            value: Some(value),
            secret: None,
        },
        ResolvedKvValue::SecretSet(value) => ProviderEnvVarPatch {
            name,
            sensitive: true,
            value: None,
            secret: Some(SecretFieldPatch::Set { value }),
        },
        ResolvedKvValue::SecretBlank => ProviderEnvVarPatch {
            name,
            sensitive: true,
            value: None,
            secret: Some(SecretFieldPatch::Clear),
        },
    }
}

/// Converts a resolved HTTP-header value into an `ExternalMcpHeaderPatch`.
fn make_header_patch(name: String, resolved: ResolvedKvValue) -> ExternalMcpHeaderPatch {
    match resolved {
        ResolvedKvValue::Plain(value) => ExternalMcpHeaderPatch {
            name,
            sensitive: false,
            value: Some(value),
            secret: Some(SecretFieldPatch::Clear),
        },
        ResolvedKvValue::SecretSet(value) => ExternalMcpHeaderPatch {
            name,
            sensitive: true,
            value: None,
            secret: Some(SecretFieldPatch::Set { value }),
        },
        ResolvedKvValue::SecretBlank => ExternalMcpHeaderPatch {
            name,
            sensitive: true,
            value: None,
            secret: Some(SecretFieldPatch::Clear),
        },
    }
}
