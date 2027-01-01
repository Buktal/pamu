/**
 * Secret classifier for External MCP environment variables and HTTP headers.
 * Mirrors Rust redaction heuristics in `core/provider-api/src/redaction/mod.rs`
 * (`is_sensitive_key`, `is_known_secret_token`, `redact_key_value_secrets`) so literal
 * credentials are stored encrypted while `${env:VAR}` references remain plaintext.
 */

const SENSITIVE_KEY_SUBSTRINGS = [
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
] as const;

const STRONG_DELIMITED_PREFIXES = [
  "sk-ant-",
  "sk-proj-",
  "github_pat_",
] as const;

const NON_SENSITIVE_ALLOWLIST_KEYS = new Set([
  "publickey",
  "keyword",
  "keywords",
  "tokenizer",
  "tokencount",
  "buildsnapshot",
  "author",
  "authors",
  "authority",
  "authored",
]);

const TOKEN_COUNT_ALLOWLIST_PREFIXES = new Set([
  "prompt",
  "completion",
  "total",
  "input",
  "output",
  "reasoning",
  "max",
  "budget",
  "audio",
  "candidates",
  "thoughts",
  "acceptedprediction",
  "rejectedprediction",
  "tooluseprompt",
  "maxoutput",
  "maxcompletion",
  "promptcachehit",
  "promptcachemiss",
  "cached",
  "uncached",
  "cachedinput",
  "uncachedinput",
  "cachedread",
  "cachedwrite",
  "cachedcontent",
  "cachedreadinput",
  "cachedwriteinput",
  "cachedcontentinput",
  "uncachedread",
  "uncachedwrite",
  "uncachedcontent",
  "uncachedreadinput",
  "uncachedwriteinput",
  "uncachedcontentinput",
  "cacheread",
  "cachewrite",
  "cachecreation",
  "cachereadinput",
  "cachewriteinput",
  "cachecreationinput",
]);

/** Matches a standalone `${env:VAR}` template reference. */
export const PURE_ENV_REF_PATTERN = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

const URL_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/([^\s/@?#]+)@/gi;
const URL_QUERY_PARAM_RE = /[?&]([^=&#\s]+)=([^&#\s]+)/g;
const AUTH_SCHEME_VALUE_RE = /(?:^|[^A-Za-z0-9])(?:bearer|basic)[ \t]+(\S+)/gi;
const PURE_USERINFO_ENV_RE =
  /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}(?::\$\{env:[A-Za-z_][A-Za-z0-9_]*\})?$/;
const KV_ASSIGNMENT_RE =
  /(?:^|[\s;,(&|"'`]|\\")--?([A-Za-z_][A-Za-z0-9_.-]*)(?:\\"|["'])?\s*[=:]\s*(\\"(?:\\.|[^"\\])*\\"|"[^"]*"|'[^']*'|[^\s;,)]+)|(?:^|[\s;,(&|"'`]|\\")([A-Za-z_][A-Za-z0-9_.-]*)(?:\\"|["'])?\s*[=:]\s*(\\"(?:\\.|[^"\\])*\\"|"[^"]*"|'[^']*'|[^\s;,)]+)/g;

// Normalizes a key name by stripping `_`/`-` and lowercasing, matching Rust `is_sensitive_key`.
function normalizeKeyName(key: string): string {
  return key.replace(/[_-]/g, "").toLowerCase();
}

// Mirrors Rust `is_allowlisted_token_count_key` in `core/provider-api/src/redaction/mod.rs`.
function isAllowlistedTokenCountKey(compact: string): boolean {
  const prefix = compact.endsWith("tokensdetails")
    ? compact.slice(0, -"tokensdetails".length)
    : compact.endsWith("tokens")
      ? compact.slice(0, -"tokens".length)
      : compact.endsWith("tokencount")
        ? compact.slice(0, -"tokencount".length)
        : null;
  if (prefix === null) return false;
  if (TOKEN_COUNT_ALLOWLIST_PREFIXES.has(prefix)) return true;
  return /^ephemeral\d+[mh]input$/.test(prefix);
}

// Mirrors Rust `is_allowlisted_non_sensitive_key` in `core/provider-api/src/redaction/mod.rs`.
function isAllowlistedNonSensitiveKey(compact: string): boolean {
  if (NON_SENSITIVE_ALLOWLIST_KEYS.has(compact)) return true;
  if (isAllowlistedTokenCountKey(compact)) return true;
  if (compact.startsWith("total")) {
    return isAllowlistedTokenCountKey(compact.slice("total".length));
  }
  return false;
}

// Mirrors Rust `is_known_secret_token` with a >=16-char floor for prefixed paste literals.
function isKnownSecretToken(token: string): boolean {
  if (
    token.length >= 16 &&
    (token.startsWith("sk-ant-") ||
      token.startsWith("sk-proj-") ||
      token.startsWith("sk-") ||
      token.startsWith("AIza") ||
      token.startsWith("ghp_") ||
      token.startsWith("gho_") ||
      token.startsWith("ghu_") ||
      token.startsWith("ghs_") ||
      token.startsWith("ghr_") ||
      token.startsWith("github_pat_") ||
      token.startsWith("xoxb-") ||
      token.startsWith("xoxp-") ||
      token.startsWith("xoxa-") ||
      token.startsWith("xoxr-"))
  ) {
    return true;
  }
  if (token.length >= 20 && /^npm_[A-Za-z0-9]+$/.test(token)) return true;
  if (token.length === 20 && /^AKIA[0-9A-Z]+$/.test(token)) return true;
  if (token.startsWith("eyJ") && token.length >= 36) {
    const parts = token.split(".");
    if (
      parts.length === 3 &&
      parts[0].length >= 10 &&
      parts[1].length >= 10 &&
      parts[2].length >= 10
    ) {
      return true;
    }
  }
  return false;
}

// Scans delimiter-separated tokens inside `value`, honoring `_`/`-`-delimited strong prefixes and trailing periods.
function containsKnownSecretValue(value: string): boolean {
  let i = 0;
  while (i < value.length) {
    if (!/[A-Za-z0-9._-]/.test(value[i] ?? "")) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < value.length && /[A-Za-z0-9._-]/.test(value[i] ?? "")) {
      i += 1;
    }
    const trimmedRun = value.slice(start, i).replace(/\.+$/, "");
    if (trimmedRun && isKnownSecretToken(trimmedRun)) return true;
    for (let j = 1; j < trimmedRun.length; j += 1) {
      const prev = trimmedRun[j - 1];
      if (prev !== "_" && prev !== "-") continue;
      const tail = trimmedRun.slice(j);
      if (
        STRONG_DELIMITED_PREFIXES.some((prefix) => tail.startsWith(prefix)) &&
        isKnownSecretToken(tail)
      ) {
        return true;
      }
    }
  }
  return false;
}

// Returns true when `value` contains literal URL userinfo, sensitive query params, or non-leading Bearer/Basic auth.
function containsUrlOrAuthSchemeSecret(value: string): boolean {
  URL_USERINFO_RE.lastIndex = 0;
  for (
    let m = URL_USERINFO_RE.exec(value);
    m !== null;
    m = URL_USERINFO_RE.exec(value)
  ) {
    const userinfo = m[1] ?? "";
    if (userinfo.length > 0 && !PURE_USERINFO_ENV_RE.test(userinfo)) {
      return true;
    }
  }
  URL_QUERY_PARAM_RE.lastIndex = 0;
  for (
    let m = URL_QUERY_PARAM_RE.exec(value);
    m !== null;
    m = URL_QUERY_PARAM_RE.exec(value)
  ) {
    const rawKey = m[1] ?? "";
    const rawVal = m[2] ?? "";
    if (!rawVal || PURE_ENV_REF_PATTERN.test(rawVal)) continue;
    const paramKey = normalizeKeyName(rawKey);
    if (
      paramKey === "key" ||
      paramKey === "sig" ||
      paramKey === "auth" ||
      (!isAllowlistedNonSensitiveKey(paramKey) &&
        SENSITIVE_KEY_SUBSTRINGS.some((needle) => paramKey.includes(needle)))
    ) {
      return true;
    }
  }
  AUTH_SCHEME_VALUE_RE.lastIndex = 0;
  for (
    let m = AUTH_SCHEME_VALUE_RE.exec(value);
    m !== null;
    m = AUTH_SCHEME_VALUE_RE.exec(value)
  ) {
    const credential = m[1] ?? "";
    if (credential.length > 0 && !PURE_ENV_REF_PATTERN.test(credential)) {
      return true;
    }
  }
  return false;
}

// Strips matching outer plain quotes (`"..."`, `'...'`) or JSON-escaped quotes (`\"...\"`).
function stripOuterAssignmentQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('\\"') &&
    trimmed.endsWith('\\"') &&
    trimmed.length >= 4
  ) {
    return trimmed.slice(2, -2).replace(/\\"/g, '"').trim();
  }
  return trimmed.replace(/^["']|["']$/g, "").trim();
}

// Detects opaque literal credentials embedded inside generic env/header key-value assignments.
function containsKeyValueAssignmentSecret(value: string): boolean {
  KV_ASSIGNMENT_RE.lastIndex = 0;
  for (
    let m = KV_ASSIGNMENT_RE.exec(value);
    m !== null;
    m = KV_ASSIGNMENT_RE.exec(value)
  ) {
    const rawKey = m[1] ?? m[3] ?? "";
    const rawAssigned = stripOuterAssignmentQuotes(m[2] ?? m[4] ?? "");
    if (!rawAssigned || isPureEnvReference(rawAssigned)) continue;
    const normalized = normalizeKeyName(rawKey);
    if (
      normalized.length > 0 &&
      !isAllowlistedNonSensitiveKey(normalized) &&
      SENSITIVE_KEY_SUBSTRINGS.some((needle) => normalized.includes(needle))
    ) {
      return true;
    }
  }
  return false;
}

// Returns true when an env/header value is a pure `${env:VAR}` reference (or Bearer/Basic wrapping one).
export function isPureEnvReference(value: string): boolean {
  const trimmed = value.trim();
  if (PURE_ENV_REF_PATTERN.test(trimmed)) return true;
  const authPrefix = trimmed.match(/^(?:bearer|basic)\s+(.+)$/i);
  if (authPrefix?.[1] && PURE_ENV_REF_PATTERN.test(authPrefix[1].trim())) {
    return true;
  }
  return false;
}

// Classifies whether a pasted env var or HTTP header holds a likely literal secret credential.
export function isLikelySecretCredential(key: string, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || isPureEnvReference(trimmed)) return false;

  const normalizedKey = normalizeKeyName(key);
  if (
    normalizedKey.length > 0 &&
    !isAllowlistedNonSensitiveKey(normalizedKey) &&
    SENSITIVE_KEY_SUBSTRINGS.some((needle) => normalizedKey.includes(needle))
  ) {
    return true;
  }
  if (containsUrlOrAuthSchemeSecret(trimmed)) return true;
  if (containsKeyValueAssignmentSecret(trimmed)) return true;
  return containsKnownSecretValue(trimmed);
}
