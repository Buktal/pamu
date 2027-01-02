//! Environment placeholder expansion and post-expansion URL validation for external MCP servers.
//! Supports `${env:VAR}` globally and `${VAR}` / `${VAR:-default}` strictly for workspace
//! `.mcp.json` entries while ensuring hydrated Provider secrets are never exposed to expansion.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
};

use pamu_provider_api::{
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, HydratedMcpEnvEntry,
    ResolvedExternalMcpServer,
};

/// Error produced while expanding placeholders or validating an expanded remote MCP endpoint URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EnvExpandError {
    MissingVars(Vec<String>),
    InvalidUrl(String),
}

/// Expands `${env:VAR}` (and optionally `${VAR}` / `${VAR:-default}` for workspace `.mcp.json`)
/// while tracking whether any placeholder resolved and collecting expanded values for redaction.
fn expand_placeholders_inner<F>(
    input: &str,
    lookup: &F,
    allow_bare_var: bool,
    missing: &mut BTreeSet<String>,
    resolved_secrets: &mut Vec<String>,
    expanded_any: &mut bool,
) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let token = &after[..end];
        let (is_env_syntax, spec) = if let Some(inner) = token.strip_prefix("env:") {
            (true, inner.trim())
        } else if allow_bare_var {
            (false, token)
        } else {
            out.push_str(&rest[start..start + 2 + end + 1]);
            rest = &after[end + 1..];
            continue;
        };
        let (var_name, default_val) =
            if !is_env_syntax && let Some((name, def)) = spec.split_once(":-") {
                (name.trim(), Some(def))
            } else {
                (spec.trim(), None)
            };
        let valid_var = !var_name.is_empty()
            && (is_env_syntax || pamu_provider_api::is_valid_env_var_name(var_name));
        if !valid_var {
            out.push_str(&rest[start..start + 2 + end + 1]);
        } else if let Some(value) = lookup(var_name) {
            *expanded_any = true;
            push_unique_secret(resolved_secrets, &value);
            out.push_str(&value);
        } else if let Some(fallback) = default_val {
            *expanded_any = true;
            out.push_str(fallback);
        } else {
            missing.insert(var_name.to_string());
            out.push_str(&rest[start..start + 2 + end + 1]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Expanded stdio command, argument vector, structured environment entries, and resolved secrets.
pub struct ExpandedStdioFields {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<HydratedMcpEnvEntry>,
    pub expanded_secrets: Vec<String>,
    expanded_env_flags: Vec<bool>,
}

/// Expanded remote endpoint URL, custom headers, optional Bearer token, and resolved secrets.
pub struct ExpandedRemoteFields {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub bearer_token: Option<String>,
    pub expanded_secrets: Vec<String>,
    expanded_header_flags: Vec<bool>,
    expanded_bearer: bool,
}

/// Expands placeholders across a stdio server's command, args, and environment entries.
/// Checks server-level non-placeholder overlay first, then process environment.
pub fn expand_stdio_fields(
    command: &str,
    args: &[String],
    env_entries: &[HydratedMcpEnvEntry],
) -> Result<ExpandedStdioFields, Vec<String>> {
    expand_stdio_fields_with_options(command, args, env_entries, false)
}

/// Expands stdio fields with explicit workspace bare-var syntax toggle.
pub fn expand_stdio_fields_with_options(
    command: &str,
    args: &[String],
    env_entries: &[HydratedMcpEnvEntry],
    allow_bare_var: bool,
) -> Result<ExpandedStdioFields, Vec<String>> {
    let overlay: BTreeMap<&str, &str> = env_entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry.value.as_str()))
        .collect();
    let lookup = |name: &str| -> Option<String> {
        if let Some(local) = overlay
            .get(name)
            .copied()
            .filter(|v| !v.contains("${") && !v.is_empty())
        {
            return Some(local.to_string());
        }
        env::var(name).ok().filter(|v| !v.is_empty())
    };

    let mut missing = BTreeSet::new();
    let mut expanded_secrets = Vec::new();
    let mut ignored = false;
    let expanded_cmd = expand_placeholders_inner(
        command,
        &lookup,
        allow_bare_var,
        &mut missing,
        &mut expanded_secrets,
        &mut ignored,
    );
    let expanded_args: Vec<String> = args
        .iter()
        .map(|arg| {
            expand_placeholders_inner(
                arg,
                &lookup,
                allow_bare_var,
                &mut missing,
                &mut expanded_secrets,
                &mut ignored,
            )
        })
        .collect();
    let mut expanded_env_flags = Vec::with_capacity(env_entries.len());
    let expanded_env: Vec<HydratedMcpEnvEntry> = env_entries
        .iter()
        .map(|entry| {
            let mut had_expansion = false;
            let value = expand_placeholders_inner(
                &entry.value,
                &lookup,
                allow_bare_var,
                &mut missing,
                &mut expanded_secrets,
                &mut had_expansion,
            );
            expanded_env_flags.push(had_expansion);
            HydratedMcpEnvEntry {
                name: entry.name.clone(),
                value,
                sensitive: entry.sensitive || had_expansion,
            }
        })
        .collect();

    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedStdioFields {
        command: expanded_cmd,
        args: expanded_args,
        env: expanded_env,
        expanded_secrets,
        expanded_env_flags,
    })
}

/// Expands remote fields with explicit workspace bare-var syntax toggle.
pub fn expand_remote_fields_with_options(
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    allow_bare_var: bool,
) -> Result<ExpandedRemoteFields, Vec<String>> {
    let lookup = |name: &str| -> Option<String> { env::var(name).ok().filter(|v| !v.is_empty()) };
    let mut missing = BTreeSet::new();
    let mut expanded_secrets = Vec::new();
    let mut ignored = false;
    let expanded_url = expand_placeholders_inner(
        url,
        &lookup,
        allow_bare_var,
        &mut missing,
        &mut expanded_secrets,
        &mut ignored,
    );
    let mut expanded_header_flags = Vec::with_capacity(headers.len());
    let expanded_headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| {
            let mut had_expansion = false;
            let value = expand_placeholders_inner(
                v,
                &lookup,
                allow_bare_var,
                &mut missing,
                &mut expanded_secrets,
                &mut had_expansion,
            );
            expanded_header_flags.push(had_expansion);
            (k.clone(), value)
        })
        .collect();
    let mut expanded_bearer = false;
    let expanded_token = bearer_token.map(|tok| {
        expand_placeholders_inner(
            tok,
            &lookup,
            allow_bare_var,
            &mut missing,
            &mut expanded_secrets,
            &mut expanded_bearer,
        )
    });
    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedRemoteFields {
        url: expanded_url,
        headers: expanded_headers,
        bearer_token: expanded_token,
        expanded_secrets,
        expanded_header_flags,
        expanded_bearer,
    })
}

/// Appends a non-empty secret value to `target` without duplicating an existing entry.
fn push_unique_secret(target: &mut Vec<String>, candidate: &str) {
    if !candidate.is_empty() && !target.iter().any(|existing| existing == candidate) {
        target.push(candidate.to_string());
    }
}

/// Validates an expanded remote MCP URL so placeholder expansion cannot inject bad schemes or CRLF.
fn validate_expanded_remote_url(raw_url: &str) -> Result<(), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(
            "Expanded remote MCP URL contains invalid whitespace or control characters".into(),
        );
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "Expanded remote MCP URL is not a valid URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err("Expanded remote MCP URL must use http:// or https:// with a host".into());
    }
    Ok(())
}

/// Expands remote HTTP/SSE placeholders, records resolved secrets, and validates final URL safety.
fn expand_remote_transport_fields(
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    allow_bare_var: bool,
    secret_values: &mut Vec<String>,
) -> Result<ExpandedRemoteFields, EnvExpandError> {
    let expanded = expand_remote_fields_with_options(url, headers, bearer_token, allow_bare_var)
        .map_err(EnvExpandError::MissingVars)?;
    validate_expanded_remote_url(&expanded.url).map_err(EnvExpandError::InvalidUrl)?;
    for resolved in &expanded.expanded_secrets {
        push_unique_secret(secret_values, resolved);
    }
    for ((_, exp_val), did_expand) in expanded
        .headers
        .iter()
        .zip(expanded.expanded_header_flags.iter())
    {
        if *did_expand {
            push_unique_secret(secret_values, exp_val);
        }
    }
    if expanded.expanded_bearer
        && let Some(exp_tok) = expanded.bearer_token.as_deref()
    {
        push_unique_secret(secret_values, exp_tok);
    }
    Ok(expanded)
}

/// Expands `${env:VAR}` placeholders inside a user-managed remote MCP URL (`allow_bare_var = false`)
/// and validates that the expanded URL is a safe `http://` or `https://` endpoint.
pub fn expand_user_remote_url(raw_url: &str) -> Result<String, EnvExpandError> {
    let mut unused_secrets = Vec::new();
    let expanded = expand_remote_transport_fields(raw_url, &[], None, false, &mut unused_secrets)?;
    Ok(expanded.url)
}

/// Expanded user-managed remote MCP endpoint URL, custom headers, and resolved secret values.
pub struct ExpandedUserRemoteFields {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub expanded_secrets: Vec<String>,
}

/// Expands `${env:VAR}` placeholders across a user-managed remote MCP URL and custom headers
/// (`allow_bare_var = false`), validates the expanded URL, and returns resolved secret values
/// for exact-value redaction alongside the expanded fields.
pub fn expand_user_remote_url_and_headers(
    raw_url: &str,
    raw_headers: &[(String, String)],
) -> Result<ExpandedUserRemoteFields, EnvExpandError> {
    let mut expanded_secrets = Vec::new();
    let expanded =
        expand_remote_transport_fields(raw_url, raw_headers, None, false, &mut expanded_secrets)?;
    Ok(ExpandedUserRemoteFields {
        url: expanded.url,
        headers: expanded.headers,
        expanded_secrets,
    })
}

/// Expands placeholders inside an in-memory hydrated MCP server definition and validates remote
/// URLs post-expansion. Only `workspace:*` entries allow `${VAR}` / `${VAR:-default}` syntax.
pub fn expand_resolved_server(
    server: &ResolvedExternalMcpServer,
) -> Result<ResolvedExternalMcpServer, EnvExpandError> {
    let allow_bare_var = server.id.starts_with("workspace:");
    let mut secret_values = server.secret_values.clone();
    let transport = match &server.transport {
        HydratedExternalMcpTransport::Stdio { command, args, env } => {
            let expanded = expand_stdio_fields_with_options(command, args, env, allow_bare_var)
                .map_err(EnvExpandError::MissingVars)?;
            for resolved in &expanded.expanded_secrets {
                push_unique_secret(&mut secret_values, resolved);
            }
            for (exp_entry, did_expand) in
                expanded.env.iter().zip(expanded.expanded_env_flags.iter())
            {
                if *did_expand {
                    push_unique_secret(&mut secret_values, &exp_entry.value);
                }
            }
            HydratedExternalMcpTransport::Stdio {
                command: expanded.command,
                args: expanded.args,
                env: expanded.env,
            }
        }
        HydratedExternalMcpTransport::StreamableHttp(remote) => {
            let expanded = expand_remote_transport_fields(
                &remote.url,
                &remote.headers,
                remote.bearer_token.as_deref(),
                allow_bare_var,
                &mut secret_values,
            )?;
            HydratedExternalMcpTransport::StreamableHttp(HydratedExternalMcpRemoteTransport {
                url: expanded.url,
                headers: expanded.headers,
                bearer_token: expanded.bearer_token,
            })
        }
        HydratedExternalMcpTransport::Sse(remote) => {
            let expanded = expand_remote_transport_fields(
                &remote.url,
                &remote.headers,
                remote.bearer_token.as_deref(),
                allow_bare_var,
                &mut secret_values,
            )?;
            HydratedExternalMcpTransport::Sse(HydratedExternalMcpRemoteTransport {
                url: expanded.url,
                headers: expanded.headers,
                bearer_token: expanded.bearer_token,
            })
        }
    };
    Ok(ResolvedExternalMcpServer {
        id: server.id.clone(),
        name: server.name.clone(),
        enabled: server.enabled,
        transport,
        secret_values,
    })
}
