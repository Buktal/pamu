//! `${env:VAR}` placeholder expansion and pre-flight missing-variable validation for external MCP.
//! Collects every referenced missing environment variable before spawning any child process or
//! opening any remote socket so diagnostics report structured `McpFailureKind::MissingEnvVar`.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
};

use pamu_provider_api::{
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, ResolvedExternalMcpServer,
};

/// Expands `${env:VAR}` placeholders inside `input` using `overlay` first, then process env.
/// Appends any missing variable names into `missing` (deduplicated, sorted order).
pub fn expand_env_placeholders<F>(input: &str, lookup: &F, missing: &mut BTreeSet<String>) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut ignored = Vec::new();
    expand_env_placeholders_with_secrets(input, lookup, missing, &mut ignored)
}

/// Expands `${env:VAR}` placeholders while recording resolved non-empty secret values for redaction.
fn expand_env_placeholders_with_secrets<F>(
    input: &str,
    lookup: &F,
    missing: &mut BTreeSet<String>,
    resolved_secrets: &mut Vec<String>,
) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("${env:") {
        out.push_str(&rest[..start]);
        let after_prefix = &rest[start + 6..];
        let Some(end) = after_prefix.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let var_name = after_prefix[..end].trim();
        if var_name.is_empty() {
            out.push_str(&rest[start..start + 6 + end + 1]);
        } else if let Some(value) = lookup(var_name) {
            if !value.is_empty() && !resolved_secrets.iter().any(|s| s == &value) {
                resolved_secrets.push(value.clone());
            }
            out.push_str(&value);
        } else {
            missing.insert(var_name.to_string());
            out.push_str(&rest[start..start + 6 + end + 1]);
        }
        rest = &after_prefix[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Expanded stdio command, argument vector, working directory, environment entries, and resolved secrets.
pub struct ExpandedStdioFields {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub expanded_secrets: Vec<String>,
}

/// Expanded remote endpoint URL, custom headers, optional Bearer token, and resolved secrets.
pub struct ExpandedRemoteFields {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub bearer_token: Option<String>,
    pub expanded_secrets: Vec<String>,
}

/// Expands `${env:VAR}` across a stdio server's command, args, cwd, and environment map.
/// Checks server-level `overlay` before falling back to host process `env::var`.
/// Returns `Err(missing_vars)` if any required placeholder cannot be resolved.
pub fn expand_stdio_fields(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env_entries: &[(String, String)],
) -> Result<ExpandedStdioFields, Vec<String>> {
    let overlay: BTreeMap<&str, &str> = env_entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let lookup = |name: &str| -> Option<String> {
        if let Some(local) = overlay
            .get(name)
            .copied()
            .filter(|v| !v.contains("${env:") && !v.is_empty())
        {
            return Some(local.to_string());
        }
        env::var(name).ok().filter(|v| !v.is_empty())
    };

    let mut missing = BTreeSet::new();
    let mut expanded_secrets = Vec::new();
    let expanded_cmd =
        expand_env_placeholders_with_secrets(command, &lookup, &mut missing, &mut expanded_secrets);
    let expanded_args: Vec<String> = args
        .iter()
        .map(|arg| {
            expand_env_placeholders_with_secrets(arg, &lookup, &mut missing, &mut expanded_secrets)
        })
        .collect();
    let expanded_cwd = cwd.map(|dir| {
        expand_env_placeholders_with_secrets(dir, &lookup, &mut missing, &mut expanded_secrets)
    });
    let expanded_env: Vec<(String, String)> = env_entries
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                expand_env_placeholders_with_secrets(
                    v,
                    &lookup,
                    &mut missing,
                    &mut expanded_secrets,
                ),
            )
        })
        .collect();

    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedStdioFields {
        command: expanded_cmd,
        args: expanded_args,
        cwd: expanded_cwd,
        env: expanded_env,
        expanded_secrets,
    })
}

/// Expands `${env:VAR}` across a remote HTTP/SSE server's URL, headers, and optional bearer token.
/// Returns `Err(missing_vars)` if any required placeholder cannot be resolved.
pub fn expand_remote_fields(
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
) -> Result<ExpandedRemoteFields, Vec<String>> {
    let lookup = |name: &str| -> Option<String> { env::var(name).ok().filter(|v| !v.is_empty()) };
    let mut missing = BTreeSet::new();
    let mut expanded_secrets = Vec::new();
    let expanded_url =
        expand_env_placeholders_with_secrets(url, &lookup, &mut missing, &mut expanded_secrets);
    let expanded_headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                expand_env_placeholders_with_secrets(
                    v,
                    &lookup,
                    &mut missing,
                    &mut expanded_secrets,
                ),
            )
        })
        .collect();
    let expanded_token = bearer_token.map(|tok| {
        expand_env_placeholders_with_secrets(tok, &lookup, &mut missing, &mut expanded_secrets)
    });
    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedRemoteFields {
        url: expanded_url,
        headers: expanded_headers,
        bearer_token: expanded_token,
        expanded_secrets,
    })
}

/// Appends a non-empty secret value to `target` without duplicating an existing entry.
fn push_unique_secret(target: &mut Vec<String>, candidate: &str) {
    if !candidate.is_empty() && !target.iter().any(|existing| existing == candidate) {
        target.push(candidate.to_string());
    }
}

/// Expands remote HTTP/SSE `${env:VAR}` fields and registers every resolved secret for redaction.
fn expand_remote_transport_fields(
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    secret_values: &mut Vec<String>,
) -> Result<ExpandedRemoteFields, Vec<String>> {
    let expanded = expand_remote_fields(url, headers, bearer_token)?;
    for resolved in &expanded.expanded_secrets {
        push_unique_secret(secret_values, resolved);
    }
    for ((_, raw_val), (_, exp_val)) in headers.iter().zip(expanded.headers.iter()) {
        if raw_val.contains("${env:") {
            push_unique_secret(secret_values, exp_val);
        }
    }
    if let (Some(raw_tok), Some(exp_tok)) = (bearer_token, expanded.bearer_token.as_deref())
        && raw_tok.contains("${env:")
    {
        push_unique_secret(secret_values, exp_tok);
    }
    Ok(expanded)
}

/// Expands `${env:VAR}` placeholders inside an in-memory hydrated MCP server definition and records
/// every expanded secret value in `secret_values` so downstream CLI adapters never expose them in argv or logs.
pub fn expand_resolved_server(
    server: &ResolvedExternalMcpServer,
) -> Result<ResolvedExternalMcpServer, Vec<String>> {
    let mut secret_values = server.secret_values.clone();
    let transport = match &server.transport {
        HydratedExternalMcpTransport::Stdio {
            command,
            args,
            cwd,
            env,
        } => {
            let expanded = expand_stdio_fields(command, args, cwd.as_deref(), env)?;
            for resolved in &expanded.expanded_secrets {
                push_unique_secret(&mut secret_values, resolved);
            }
            for ((_, raw_val), (_, exp_val)) in env.iter().zip(expanded.env.iter()) {
                if raw_val.contains("${env:") {
                    push_unique_secret(&mut secret_values, exp_val);
                }
            }
            HydratedExternalMcpTransport::Stdio {
                command: expanded.command,
                args: expanded.args,
                cwd: expanded.cwd,
                env: expanded.env,
            }
        }
        HydratedExternalMcpTransport::StreamableHttp(remote) => {
            let expanded = expand_remote_transport_fields(
                &remote.url,
                &remote.headers,
                remote.bearer_token.as_deref(),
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
