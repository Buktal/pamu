//! Shared credential-redaction engine used by turn failure construction, offline diagnostic
//! bundles, desktop host IPC error sanitization, Git/PR diagnostics, extension review views, and
//! desktop updater error sanitization. Scrubs URL userinfo, URL query secrets, Bearer/Basic
//! headers, standalone API keys/JWTs, sensitive key-value assignments, absolute filesystem paths,
//! and transient instance secrets while honoring explicit LLM token-count/budget allowlist keys.

use std::sync::LazyLock;

use aho_corasick::{AhoCorasick, MatchKind};
use regex::Regex;

mod paths;

#[cfg(test)]
mod tests;
pub use paths::{REDACTED_PATH_MARKER, redact_absolute_paths};

/// Replacement marker substituted for redacted secret values.
pub const REDACTED_MARKER: &str = "[REDACTED]";

/// Policy controlling how embedded URL credentials, query strings, and fragments are redacted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UrlRedactionPolicy {
    /// Redacts `scheme://userinfo@host` to `scheme://[REDACTED]@host` across any scheme in prose.
    Freeform,
    /// Redacts HTTP(S) userinfo and `ssh://`/`git://` `user:pass@` while keeping `ssh://git@host`.
    GitRemote,
    /// Strips userinfo, query parameters, and fragments from a single declaration URL while
    /// preserving template host expressions such as `${env:HOST}`.
    ExtensionDeclaration,
}

static AUTH_SCHEME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:^|[^A-Za-z0-9])(?P<scheme>Bearer|Basic)[ \t]+(?P<token>[A-Za-z0-9._+/=-]+(?::[A-Za-z0-9._+/=-]+)*)",
    )
    .expect("valid auth scheme redaction regex")
});

static KNOWN_SECRET_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:sk-ant-|sk-proj-|sk-|AIza|gh[pousr]_|github_pat_|xox[bpar]-|npm_|AKIA|eyJ)",
        r"[A-Za-z0-9_.-]+"
    ))
    .expect("valid known secret token regex")
});

/// Redacts common credential patterns (URL userinfo, URL query secrets, Bearer/Basic headers, API keys, JWTs, and secret key-value pairs).
pub fn redact_secrets(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let step1 = redact_url(input, UrlRedactionPolicy::Freeform);
    let step2 = redact_url_query_secrets(&step1);
    let step3 = redact_auth_schemes(&step2);
    let step4 = redact_key_value_secrets(&step3);
    redact_known_key_tokens(&step4)
}

/// Scrubs both exact active instance secret values (single-pass `aho-corasick` `LeftmostLongest`)
/// and general credential patterns from text.
pub fn redact_secrets_with_values(input: &str, known_secrets: &[String]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut patterns: Vec<&str> = known_secrets
        .iter()
        .map(|value| value.trim())
        .filter(|value| value.len() >= 4)
        .collect();
    if patterns.is_empty() {
        return redact_secrets(input);
    }
    patterns.sort_unstable();
    patterns.dedup();
    let scrubbed = match AhoCorasick::builder()
        .match_kind(MatchKind::LeftmostLongest)
        .build(&patterns)
    {
        Ok(ac) => {
            let replacements = vec![REDACTED_MARKER; patterns.len()];
            ac.replace_all(input, &replacements)
        }
        Err(_) => input.to_string(),
    };
    redact_secrets(&scrubbed)
}

/// Redacts URL credentials (and optionally query/fragment components) according to `policy`.
pub fn redact_url(input: &str, policy: UrlRedactionPolicy) -> String {
    match policy {
        UrlRedactionPolicy::Freeform => redact_freeform_url_credentials(input),
        UrlRedactionPolicy::GitRemote => redact_git_remote_url_credentials(input),
        UrlRedactionPolicy::ExtensionDeclaration => redact_extension_declaration_url(input),
    }
}

/// Identifies key names whose assigned values carry credentials or secrets.
/// Enforces the sensitive-key family while explicitly allowlisting LLM token-count/budget keys
/// and never allowlisting wildcard `*_tokens` (so `access_tokens`, `refresh_tokens`, `session_tokens` are always redacted).
pub fn is_sensitive_key(key: &str) -> bool {
    let compact: String = key
        .chars()
        .filter(|ch| *ch != '_' && *ch != '-')
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    if compact.is_empty() || is_allowlisted_non_sensitive_key(&compact) {
        return false;
    }
    const SENSITIVE_SUBSTRINGS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "credential",
        "apikey",
        "accesskey",
        "privatekey",
        "auth",
        "cookie",
        "dsn",
        "connstr",
        "connstring",
        "connectionstr",
        "connectionstring",
        "databaseurl",
        "dburl",
    ];
    SENSITIVE_SUBSTRINGS
        .iter()
        .any(|needle| compact.contains(needle))
}

/// Replaces embedded `scheme://userinfo@host` credentials with `scheme://[REDACTED]@host` in freeform text.
fn redact_freeform_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(scheme_sep) = rest.find("://") {
        let authority_start = scheme_sep + 3;
        let after_scheme = &rest[authority_start..];
        let authority_end = after_scheme
            .find(|ch: char| {
                ch.is_whitespace()
                    || matches!(
                        ch,
                        '/' | '?' | '#' | '"' | '\'' | ')' | '>' | ']' | ',' | ';' | '}'
                    )
            })
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str(&rest[..authority_start]);
            out.push_str(REDACTED_MARKER);
            out.push_str(&authority[at_pos..]);
            rest = &after_scheme[authority_end..];
        } else {
            out.push_str(&rest[..authority_start]);
            rest = after_scheme;
        }
    }
    out.push_str(rest);
    out
}

/// Redacts embedded credentials in HTTP(S)/SSH/Git remote URLs while keeping `ssh://git@host` intact.
fn redact_git_remote_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;

    while let Some((rel_pos, scheme_len, is_http_like)) = find_next_git_scheme(&input[cursor..]) {
        let start = cursor + rel_pos;
        out.push_str(&input[cursor..start]);

        let scheme_end = start + scheme_len;
        let rest = &input[scheme_end..];
        let token_end = rest
            .find(|ch: char| {
                ch.is_whitespace() || matches!(ch, '\'' | '"' | '`' | '<' | '>' | ')' | ']' | ',')
            })
            .unwrap_or(rest.len());
        let after_scheme = &rest[..token_end];
        let authority_end = after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];

        out.push_str(&input[start..scheme_end]);
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            let host_part = &authority[at_pos + 1..];
            if !userinfo.is_empty() && (is_http_like || userinfo.contains(':')) {
                out.push_str(REDACTED_MARKER);
                out.push('@');
                out.push_str(host_part);
            } else {
                out.push_str(authority);
            }
            out.push_str(&after_scheme[authority_end..]);
        } else {
            out.push_str(after_scheme);
        }

        cursor = scheme_end + token_end;
    }

    out.push_str(&input[cursor..]);
    out
}

/// Finds the earliest `http://`, `https://`, `ssh://`, or `git://` scheme occurrence in `text`.
fn find_next_git_scheme(text: &str) -> Option<(usize, usize, bool)> {
    let lower = text.to_ascii_lowercase();
    let candidates = [
        ("https://", true),
        ("http://", true),
        ("ssh://", false),
        ("git://", false),
    ];
    let mut best: Option<(usize, usize, bool)> = None;
    for (needle, is_http_like) in candidates {
        if let Some(pos) = lower.find(needle)
            && best.is_none_or(|(best_pos, _, _)| pos < best_pos)
        {
            best = Some((pos, needle.len(), is_http_like));
        }
    }
    best
}

/// Strips userinfo, query parameters, and fragments from a single declaration URL while keeping
/// template host expressions like `${env:HOST}` intact.
fn redact_extension_declaration_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        let had_no_path = parsed
            .as_str()
            .find("://")
            .and_then(|pos| trimmed.get(pos + 3..))
            .is_some_and(|after| {
                !after
                    .split(['?', '#'])
                    .next()
                    .unwrap_or_default()
                    .contains('/')
            });
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        let serialized = parsed.to_string();
        if had_no_path && serialized.ends_with('/') {
            return serialized.trim_end_matches('/').to_string();
        }
        return serialized;
    }
    let head = trimmed.split(['?', '#']).next().unwrap_or_default();
    if let Some((scheme, rest)) = head.split_once("://") {
        let (authority, suffix) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let sanitized_authority = authority
            .rsplit_once('@')
            .map(|(_, host)| host)
            .unwrap_or(authority);
        return format!("{scheme}://{sanitized_authority}{suffix}");
    }
    head.to_string()
}

/// Redacts sensitive URL query parameter values (such as `?api_key=...&access_token=...`) while preserving benign params.
fn redact_url_query_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        if matches!(bytes[idx], b'?' | b'&') {
            let key_start = idx + 1;
            if key_start < bytes.len() && is_key_start_byte(bytes[key_start]) {
                let key_end = key_start
                    + input[key_start..]
                        .bytes()
                        .take_while(|b| is_key_byte(*b))
                        .count();
                let key = &input[key_start..key_end];
                if key_end < bytes.len()
                    && bytes[key_end] == b'='
                    && (is_sensitive_key(key) || key.eq_ignore_ascii_case("key"))
                {
                    let val_start = key_end + 1;
                    let val_end = val_start
                        + input[val_start..]
                            .bytes()
                            .take_while(|b| {
                                !b.is_ascii_whitespace()
                                    && !matches!(
                                        *b,
                                        b'&' | b'#'
                                            | b'"'
                                            | b'\''
                                            | b')'
                                            | b']'
                                            | b'}'
                                            | b','
                                            | b';'
                                            | b'>'
                                    )
                            })
                            .count();
                    let raw_val = &input[val_start..val_end];
                    if !raw_val.is_empty() && raw_val != REDACTED_MARKER {
                        out.push_str(&input[idx..val_start]);
                        out.push_str(REDACTED_MARKER);
                        idx = val_end;
                        continue;
                    }
                }
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Redacts HTTP `Bearer <token>` and `Basic <token>` authorization values case-insensitively via precompiled regex.
fn redact_auth_schemes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_copied = 0usize;

    for captures in AUTH_SCHEME_RE.captures_iter(input) {
        let Some(scheme_match) = captures.name("scheme") else {
            continue;
        };
        let Some(token_match) = captures.name("token") else {
            continue;
        };
        let scheme = scheme_match.as_str();
        let token = token_match.as_str();
        let looks_like_basic_credential = !scheme.eq_ignore_ascii_case("Basic")
            || token.bytes().any(|b| {
                b.is_ascii_uppercase()
                    || b.is_ascii_digit()
                    || matches!(b, b'+' | b'/' | b'=' | b':' | b'_' | b'-')
            });
        if looks_like_basic_credential {
            out.push_str(&input[last_copied..token_match.start()]);
            out.push_str(REDACTED_MARKER);
            last_copied = token_match.end();
        }
    }

    if last_copied == 0 {
        return input.to_string();
    }
    out.push_str(&input[last_copied..]);
    out
}

/// Redacts sensitive key-value assignments such as `api_key=...`, `"password": "..."`, or `x-api-key: ...`.
fn redact_key_value_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;

    while idx < bytes.len() {
        if is_key_start_byte(bytes[idx]) && (idx == 0 || !is_key_byte(bytes[idx - 1])) {
            let key_end = idx + input[idx..].bytes().take_while(|b| is_key_byte(*b)).count();
            let key = &input[idx..key_end];
            let preceded_by_query = idx > 0 && matches!(bytes[idx - 1], b'?' | b'&');
            if is_sensitive_key(key)
                && let Some((val_start, val_end)) =
                    locate_assigned_value(input, key_end, preceded_by_query)
            {
                if key.eq_ignore_ascii_case("authorization")
                    && let Some(next_idx) = redact_auth_header_scheme(input, idx, val_end, &mut out)
                {
                    idx = next_idx;
                    continue;
                }
                let raw_val = &input[val_start..val_end];
                if !raw_val.is_empty() && raw_val != REDACTED_MARKER {
                    out.push_str(&input[idx..val_start]);
                    if raw_val.starts_with('[') || raw_val.starts_with('{') {
                        out.push('"');
                        out.push_str(REDACTED_MARKER);
                        out.push('"');
                    } else {
                        out.push_str(REDACTED_MARKER);
                    }
                    idx = val_end;
                    continue;
                }
            }
        }

        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

/// Preserves the scheme token in `Authorization: <scheme> <credential>` and redacts the credential value.
fn redact_auth_header_scheme(
    input: &str,
    key_start: usize,
    scheme_end: usize,
    out: &mut String,
) -> Option<usize> {
    let ws_len = input[scheme_end..]
        .bytes()
        .take_while(|b| *b == b' ' || *b == b'\t')
        .count();
    if ws_len == 0 {
        return None;
    }
    let cred_start = scheme_end + ws_len;
    if input[cred_start..].starts_with(REDACTED_MARKER) {
        let end = cred_start + REDACTED_MARKER.len();
        out.push_str(&input[key_start..end]);
        return Some(end);
    }
    let cred_len = input[cred_start..]
        .bytes()
        .take_while(|b| {
            !b.is_ascii_whitespace()
                && !matches!(*b, b',' | b';' | b')' | b']' | b'}' | b'"' | b'\'')
        })
        .count();
    if cred_len == 0 {
        return None;
    }
    out.push_str(&input[key_start..cred_start]);
    out.push_str(REDACTED_MARKER);
    Some(cred_start + cred_len)
}

/// Redacts standalone provider API keys and JWTs via precompiled prefix regex and strict validation.
fn redact_known_key_tokens(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut last_copied = 0usize;

    for matched in KNOWN_SECRET_TOKEN_RE.find_iter(input) {
        let start = matched.start();
        let candidate = &input[start..matched.end()];
        let preceded_by_delim_before_strong_prefix = start > 0
            && matches!(bytes[start - 1], b'_' | b'-')
            && (candidate.starts_with("sk-ant-")
                || candidate.starts_with("sk-proj-")
                || candidate.starts_with("github_pat_"));
        if start > 0
            && is_secret_token_byte(bytes[start - 1])
            && !preceded_by_delim_before_strong_prefix
        {
            continue;
        }
        let mut end = matched.end();
        // Exclude trailing sentence periods so `... AKIA... .` or `... <jwt>.` still matches.
        while end > start && bytes[end - 1] == b'.' {
            end -= 1;
        }
        let token = &input[start..end];
        if is_known_secret_token(token) {
            out.push_str(&input[last_copied..start]);
            out.push_str(REDACTED_MARKER);
            last_copied = end;
        }
    }

    if last_copied == 0 {
        return input.to_string();
    }
    out.push_str(&input[last_copied..]);
    out
}

/// Checks whether a normalized lowercase key without `_`/`-` belongs to the explicit non-sensitive allowlist.
fn is_allowlisted_non_sensitive_key(compact: &str) -> bool {
    if matches!(
        compact,
        "publickey"
            | "keyword"
            | "keywords"
            | "tokenizer"
            | "tokencount"
            | "buildsnapshot"
            | "author"
            | "authors"
            | "authority"
            | "authored"
    ) {
        return true;
    }
    if is_allowlisted_token_count_key(compact) {
        return true;
    }
    if let Some(without_total) = compact.strip_prefix("total")
        && is_allowlisted_token_count_key(without_total)
    {
        return true;
    }
    false
}

/// Checks whether a compact lowercase key matches an explicit LLM token-count or budget field.
fn is_allowlisted_token_count_key(compact: &str) -> bool {
    let prefix = compact
        .strip_suffix("tokensdetails")
        .or_else(|| compact.strip_suffix("tokens"))
        .or_else(|| compact.strip_suffix("tokencount"));
    let Some(prefix) = prefix else {
        return false;
    };
    if matches!(
        prefix,
        "prompt"
            | "completion"
            | "total"
            | "input"
            | "output"
            | "reasoning"
            | "max"
            | "budget"
            | "audio"
            | "candidates"
            | "thoughts"
            | "acceptedprediction"
            | "rejectedprediction"
            | "tooluseprompt"
            | "maxoutput"
            | "maxcompletion"
            | "promptcachehit"
            | "promptcachemiss"
            | "cached"
            | "uncached"
            | "cachedinput"
            | "uncachedinput"
            | "cachedread"
            | "cachedwrite"
            | "cachedcontent"
            | "cachedreadinput"
            | "cachedwriteinput"
            | "cachedcontentinput"
            | "uncachedread"
            | "uncachedwrite"
            | "uncachedcontent"
            | "uncachedreadinput"
            | "uncachedwriteinput"
            | "uncachedcontentinput"
            | "cacheread"
            | "cachewrite"
            | "cachecreation"
            | "cachereadinput"
            | "cachewriteinput"
            | "cachecreationinput"
    ) {
        return true;
    }
    // Also allow ephemeral_<N>[m|h]_input_tokens (e.g., Anthropic cache TTL usage breakdown).
    if let Some(rest) = prefix
        .strip_prefix("ephemeral")
        .and_then(|s| s.strip_suffix("input"))
        && rest.len() >= 2
        && matches!(rest.as_bytes().last(), Some(b'm' | b'h'))
        && rest[..rest.len() - 1]
            .bytes()
            .all(|byte| byte.is_ascii_digit())
    {
        return true;
    }
    false
}

/// Locates the value span immediately following a key and `=` or `:` delimiter, handling quotes,
/// JSON-escaped quotes, indented multiline JSON/YAML values, and JSON containers (fail-closed on truncation).
fn locate_assigned_value(
    input: &str,
    mut cursor: usize,
    preceded_by_query: bool,
) -> Option<(usize, usize)> {
    let bytes = input.as_bytes();
    // Allow an optional closing quote (or JSON-escaped `\"`) around a key name before `:`.
    if bytes.get(cursor..cursor + 2) == Some(b"\\\"") {
        cursor += 2;
    } else if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
        cursor += 1;
    }
    while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
        cursor += 1;
    }
    if cursor >= bytes.len() || (bytes[cursor] != b'=' && bytes[cursor] != b':') {
        return None;
    }
    let sep = bytes[cursor];
    cursor += 1;
    while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
        cursor += 1;
    }
    // Support multiline JSON/YAML values where `:` is followed by a newline and indentation.
    if sep == b':' && matches!(bytes.get(cursor), Some(b'\r' | b'\n')) {
        let mut next = cursor;
        if bytes.get(next) == Some(&b'\r') {
            next += 1;
        }
        if bytes.get(next) == Some(&b'\n') {
            next += 1;
        }
        let indent_start = next;
        while next < bytes.len() && (bytes[next] == b' ' || bytes[next] == b'\t') {
            next += 1;
        }
        if next > indent_start && next < bytes.len() && !matches!(bytes[next], b'\r' | b'\n') {
            cursor = next;
        }
    }
    if cursor >= bytes.len() {
        return None;
    }

    if bytes.get(cursor..cursor + 2) == Some(b"\\\"") {
        let val_start = cursor + 2;
        let mut end = val_start;
        while end < bytes.len() && bytes[end] != b'\n' && bytes[end] != b'\r' {
            if bytes.get(end..end + 2) == Some(b"\\\"") {
                break;
            }
            if bytes[end] == b'\\' && end + 1 < bytes.len() {
                end += 2;
                continue;
            }
            end += 1;
        }
        return Some((val_start, end));
    }

    if bytes[cursor] == b'"' || bytes[cursor] == b'\'' {
        let quote = bytes[cursor];
        let val_start = cursor + 1;
        let mut end = val_start;
        while end < bytes.len() && bytes[end] != quote && bytes[end] != b'\n' && bytes[end] != b'\r'
        {
            if bytes[end] == b'\\' && end + 1 < bytes.len() {
                end += 2;
                continue;
            }
            end += 1;
        }
        return Some((val_start, end));
    }

    if bytes[cursor] == b'[' || bytes[cursor] == b'{' {
        let end = scan_balanced_container(bytes, cursor)
            .unwrap_or_else(|| input.floor_char_boundary((cursor + 4096).min(bytes.len())));
        return Some((cursor, end));
    }

    let val_start = cursor;
    let mut end = val_start;
    while end < bytes.len()
        && !bytes[end].is_ascii_whitespace()
        && !matches!(bytes[end], b',' | b';' | b')' | b']' | b'}' | b'"' | b'\'')
        && (!preceded_by_query || !matches!(bytes[end], b'&' | b'#'))
    {
        end += 1;
    }
    Some((val_start, end))
}

/// Scans a balanced `[...]` or `{...}` JSON container across single or multi-line spans (up to 4 KiB).
fn scan_balanced_container(bytes: &[u8], start: usize) -> Option<usize> {
    const MAX_JSON_CONTAINER_SCAN_BYTES: usize = 4096;
    let mut depth: usize = 0;
    let mut idx = start;
    let mut in_quote: Option<u8> = None;

    while idx < bytes.len() && idx - start < MAX_JSON_CONTAINER_SCAN_BYTES {
        let b = bytes[idx];
        if let Some(quote) = in_quote {
            if b == b'\\' && idx + 1 < bytes.len() {
                idx += 2;
                continue;
            }
            if b == quote {
                in_quote = None;
            }
        } else {
            match b {
                b'"' | b'\'' => in_quote = Some(b),
                b'[' | b'{' => {
                    depth = depth.saturating_add(1);
                    if depth > 64 {
                        return None;
                    }
                }
                b']' | b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(idx + 1);
                    }
                }
                _ => {}
            }
        }
        idx += 1;
    }
    None
}

/// Checks whether a standalone token matches a well-known API key prefix or 3-segment JWT format.
fn is_known_secret_token(token: &str) -> bool {
    if token.len() >= 20
        && (token.starts_with("sk-ant-")
            || token.starts_with("sk-proj-")
            || token.starts_with("sk-")
            || token.starts_with("AIza")
            || token.starts_with("ghp_")
            || token.starts_with("gho_")
            || token.starts_with("ghu_")
            || token.starts_with("ghs_")
            || token.starts_with("ghr_")
            || token.starts_with("github_pat_")
            || token.starts_with("xoxb-")
            || token.starts_with("xoxp-")
            || token.starts_with("xoxa-")
            || token.starts_with("xoxr-"))
    {
        return true;
    }
    if token.len() >= 20
        && token.starts_with("npm_")
        && token[4..].bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return true;
    }
    if token.len() == 20
        && token.starts_with("AKIA")
        && token[4..]
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        return true;
    }
    if token.starts_with("eyJ") && token.len() >= 36 {
        let mut parts = token.split('.');
        if let (Some(h), Some(p), Some(s), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            return h.len() >= 10 && p.len() >= 10 && s.len() >= 10;
        }
    }
    false
}

/// Returns true for ASCII characters valid at the start of an identifier/header key.
fn is_key_start_byte(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

/// Returns true for ASCII characters valid inside an identifier/header key.
fn is_key_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Returns true for ASCII characters valid inside standalone API keys and base64url JWTs.
/// Excludes `=` and `/` so assignments (`jwt=eyJ...`, `k=sk-...`) and URL paths split cleanly.
fn is_secret_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')
}
