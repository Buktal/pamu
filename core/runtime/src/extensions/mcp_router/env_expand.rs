//! `${env:VAR}` placeholder expansion and pre-flight missing-variable validation for external MCP.
//! Collects every referenced missing environment variable before spawning any child process or
//! opening any remote socket so diagnostics report structured `McpFailureKind::MissingEnvVar`.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
};

/// Expands `${env:VAR}` placeholders inside `input` using `overlay` first, then process env.
/// Appends any missing variable names into `missing` (deduplicated, sorted order).
pub fn expand_env_placeholders<F>(input: &str, lookup: &F, missing: &mut BTreeSet<String>) -> String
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

/// Expanded stdio command, argument vector, working directory, and environment entries.
pub struct ExpandedStdioFields {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
}

/// Expanded remote endpoint URL, custom headers, and optional Bearer token.
pub struct ExpandedRemoteFields {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub bearer_token: Option<String>,
}

/// Expands `${env:VAR}` across a stdio server's command, args, cwd, and environment map.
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
        // Only fall back to host process env for values referenced in `${env:VAR}` (avoid self-ref loops).
        if let Ok(val) = env::var(name)
            && !val.is_empty()
        {
            return Some(val);
        }
        overlay
            .get(name)
            .copied()
            .filter(|v| !v.contains("${env:") && !v.is_empty())
            .map(str::to_string)
    };

    let mut missing = BTreeSet::new();
    let expanded_cmd = expand_env_placeholders(command, &lookup, &mut missing);
    let expanded_args: Vec<String> = args
        .iter()
        .map(|arg| expand_env_placeholders(arg, &lookup, &mut missing))
        .collect();
    let expanded_cwd = cwd.map(|dir| expand_env_placeholders(dir, &lookup, &mut missing));
    let expanded_env: Vec<(String, String)> = env_entries
        .iter()
        .map(|(k, v)| (k.clone(), expand_env_placeholders(v, &lookup, &mut missing)))
        .collect();

    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedStdioFields {
        command: expanded_cmd,
        args: expanded_args,
        cwd: expanded_cwd,
        env: expanded_env,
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
    let expanded_url = expand_env_placeholders(url, &lookup, &mut missing);
    let expanded_headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.clone(), expand_env_placeholders(v, &lookup, &mut missing)))
        .collect();
    let expanded_token =
        bearer_token.map(|tok| expand_env_placeholders(tok, &lookup, &mut missing));
    if !missing.is_empty() {
        return Err(missing.into_iter().collect());
    }
    Ok(ExpandedRemoteFields {
        url: expanded_url,
        headers: expanded_headers,
        bearer_token: expanded_token,
    })
}
