/**
 * Pure parser and secret classifier for pasting MCP server JSON snippets
 * (`mcpServers`, `servers`, or bare server maps) into the External MCP create dialog.
 * Credential key detection mirrors Rust source `core/provider-api/src/redaction/mod.rs`
 * (`is_sensitive_key`) so literal credentials are stored encrypted while `${env:VAR}`
 * references remain non-sensitive plaintext.
 */
import {
  type CreateExternalMcpServerInput,
  type ExternalMcpAuthPatch,
  type ExternalMcpHeaderPatch,
  type ExternalMcpTransportInput,
  type ExternalMcpTransportKind,
  MAX_EXTERNAL_MCP_ENV_VARS,
  MAX_EXTERNAL_MCP_HEADERS,
  MAX_USER_EXTERNAL_MCP_SERVERS,
  type ProviderEnvVarPatch,
} from "@pamu/contracts";
import { isValidRemoteMcpUrlTemplate } from "./mcpHelpers";

/** Upper bound on pasted MCP JSON payload size in UTF-8 bytes (256 KB). */
export const MAX_MCP_JSON_PASTE_BYTES = 256 * 1024;

// Mirrors Rust `MAX_EXTERNAL_MCP_ARGS` in `core/provider-api/src/external_mcp/config.rs`.
const MAX_EXTERNAL_MCP_ARGS = 128;
// Mirrors Rust `MAX_ENV_VAR_NAME_LEN` / `MAX_EXTERNAL_MCP_HEADER_NAME_LEN`.
const MAX_KV_NAME_BYTES = 128;
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HTTP_HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

const utf8Encoder = new TextEncoder();

/** Upper bound on server entries accepted in a single pasted JSON batch (contract single source). */
export const MAX_MCP_JSON_PASTE_SERVERS = MAX_USER_EXTERNAL_MCP_SERVERS;

export interface ParsedMcpJsonServer {
  input: CreateExternalMcpServerInput;
  transportKind: ExternalMcpTransportKind;
  sensitiveFieldCount: number;
}

export type McpJsonPasteErrorCode =
  | "validationJsonRequired"
  | "validationJsonInvalid"
  | "validationJsonEmpty"
  | "validationJsonDuplicateName"
  | "validationJsonDuplicateHeader"
  | "validationJsonDuplicateEnv"
  | "validationJsonInvalidEnvName"
  | "validationJsonInvalidHeaderName"
  | "validationJsonTooManyArgs"
  | "validationJsonTooManyEnvVars"
  | "validationJsonTooManyHeaders"
  | "validationJsonEntryInvalid"
  | "validationJsonTooLarge"
  | "validationJsonTooManyServers";

export type McpJsonPasteParseResult =
  | {
      ok: true;
      servers: ParsedMcpJsonServer[];
      totalSensitiveFields: number;
    }
  | {
      ok: false;
      errorCode: McpJsonPasteErrorCode;
      serverName?: string;
      headerName?: string;
      envName?: string;
      maxCount?: number;
    };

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
    const run = value.slice(start, i);
    const trimmedRun = run.replace(/\.+$/, "");
    if (trimmedRun && isKnownSecretToken(trimmedRun)) return true;
    // Match strong prefixes preceded by `_` or `-` (e.g. `prefix_sk-ant-...`), mirroring Rust redaction.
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

// Mirrors Rust `is_known_secret_token` in `core/provider-api/src/redaction/mod.rs`.
// Intentionally applies a stricter minimum length (>=16 vs Rust's >=20) for prefixed paste literals
// so shorter valid tokens still encrypt on paste rather than persisting as plaintext.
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

const PURE_ENV_REF_PATTERN = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

// Narrow type guard for non-null plain JSON objects.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Normalizes a key name by stripping `_`/`-` and lowercasing, matching Rust `is_sensitive_key`.
function normalizeKeyName(key: string): string {
  return key.replace(/[_-]/g, "").toLowerCase();
}

// Returns true when an env/header value is a pure `${env:VAR}` reference (or Bearer/Basic wrapping one).
function isPureEnvReference(value: string): boolean {
  const trimmed = value.trim();
  if (PURE_ENV_REF_PATTERN.test(trimmed)) return true;
  const authPrefix = trimmed.match(/^(?:bearer|basic)\s+(.+)$/i);
  if (authPrefix?.[1] && PURE_ENV_REF_PATTERN.test(authPrefix[1].trim())) {
    return true;
  }
  return false;
}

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

const URL_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/([^\s/@?#]+)@/gi;
const URL_QUERY_PARAM_RE = /[?&]([^=&#\s]+)=([^&#\s]+)/g;
const AUTH_SCHEME_VALUE_RE = /(?:^|[^A-Za-z0-9])(?:bearer|basic)[ \t]+(\S+)/gi;
const PURE_USERINFO_ENV_RE =
  /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}(?::\$\{env:[A-Za-z_][A-Za-z0-9_]*\})?$/;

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
    if (!rawVal || PURE_ENV_REF_PATTERN.test(rawVal)) {
      continue;
    }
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

const KV_ASSIGNMENT_RE =
  /(?:^|[\s;,(&|"'`]|\\")--?([A-Za-z_][A-Za-z0-9_.-]*)(?:\\"|["'])?\s*[=:]\s*(\\"(?:\\.|[^"\\])*\\"|"[^"]*"|'[^']*'|[^\s;,)]+)|(?:^|[\s;,(&|"'`]|\\")([A-Za-z_][A-Za-z0-9_.-]*)(?:\\"|["'])?\s*[=:]\s*(\\"(?:\\.|[^"\\])*\\"|"[^"]*"|'[^']*'|[^\s;,)]+)/g;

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

// Mirrors Rust `redact_key_value_secrets` in `core/provider-api/src/redaction/mod.rs` to catch
// opaque literal credentials embedded inside generic env/header values (including JSON-escaped strings).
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

// Mirrors Rust `core/provider-api/src/redaction/mod.rs` (`is_sensitive_key`) while keeping `${env:VAR}` plaintext.
function isLikelySecretCredential(key: string, value: string): boolean {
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
  if (containsUrlOrAuthSchemeSecret(trimmed)) {
    return true;
  }
  if (containsKeyValueAssignmentSecret(trimmed)) {
    return true;
  }
  return containsKnownSecretValue(trimmed);
}

// Extracts a non-empty string field from a raw JSON object.
function readNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

// Extracts a flat string-to-string map from an optional object field, rejecting non-objects and non-string entries.
function readStringMap(
  raw: unknown,
): { ok: true; entries: Array<[string, string]> } | EntryParseFailure {
  if (raw === undefined || raw === null) {
    return { ok: true, entries: [] };
  }
  if (!isRecord(raw)) {
    return { ok: false, errorCode: "validationJsonEntryInvalid" };
  }
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || typeof value !== "string") {
      return { ok: false, errorCode: "validationJsonEntryInvalid" };
    }
    entries.push([trimmedKey, value]);
  }
  return { ok: true, entries };
}

type EntryParseFailure = {
  ok: false;
  errorCode: McpJsonPasteErrorCode;
  headerName?: string;
  envName?: string;
  maxCount?: number;
};

// Converts raw env entries into typed patches, enforcing count, name syntax, and case-insensitive uniqueness.
function buildEnvPatches(
  rawEnv: unknown,
):
  | { ok: true; env: ProviderEnvVarPatch[]; sensitiveCount: number }
  | EntryParseFailure {
  const parsedMap = readStringMap(rawEnv);
  if (!parsedMap.ok) return parsedMap;
  const entries = parsedMap.entries;
  if (entries.length > MAX_EXTERNAL_MCP_ENV_VARS) {
    return {
      ok: false,
      errorCode: "validationJsonTooManyEnvVars",
      maxCount: MAX_EXTERNAL_MCP_ENV_VARS,
    };
  }
  const seenNames = new Set<string>();
  let sensitiveCount = 0;
  const env: ProviderEnvVarPatch[] = [];
  for (const [name, value] of entries) {
    if (
      utf8Encoder.encode(name).byteLength > MAX_KV_NAME_BYTES ||
      !ENV_VAR_NAME_PATTERN.test(name)
    ) {
      return {
        ok: false,
        errorCode: "validationJsonInvalidEnvName",
        envName: name,
      };
    }
    const upperName = name.toUpperCase();
    if (seenNames.has(upperName)) {
      return {
        ok: false,
        errorCode: "validationJsonDuplicateEnv",
        envName: name,
      };
    }
    seenNames.add(upperName);
    if (isLikelySecretCredential(name, value)) {
      sensitiveCount += 1;
      env.push({
        name,
        sensitive: true,
        value: null,
        secret: { action: "set", value },
      });
    } else {
      env.push({ name, sensitive: false, value, secret: null });
    }
  }
  return { ok: true, env, sensitiveCount };
}

// Converts raw HTTP header entries into Pamu auth and header patches, enforcing count, syntax, and uniqueness.
function buildRemoteAuthAndHeaders(rawHeaders: unknown):
  | {
      ok: true;
      auth: ExternalMcpAuthPatch;
      headers: ExternalMcpHeaderPatch[];
      sensitiveCount: number;
    }
  | EntryParseFailure {
  const parsedMap = readStringMap(rawHeaders);
  if (!parsedMap.ok) return parsedMap;
  const entries = parsedMap.entries;
  if (entries.length > MAX_EXTERNAL_MCP_HEADERS) {
    return {
      ok: false,
      errorCode: "validationJsonTooManyHeaders",
      maxCount: MAX_EXTERNAL_MCP_HEADERS,
    };
  }
  let sensitiveCount = 0;
  let bearerToken: string | null = null;
  const seenHeaderNames = new Set<string>();
  const headers: ExternalMcpHeaderPatch[] = [];

  for (const [name, value] of entries) {
    if (
      utf8Encoder.encode(name).byteLength > MAX_KV_NAME_BYTES ||
      !HTTP_HEADER_NAME_PATTERN.test(name)
    ) {
      return {
        ok: false,
        errorCode: "validationJsonInvalidHeaderName",
        headerName: name,
      };
    }
    const lowerName = name.toLowerCase();
    if (seenHeaderNames.has(lowerName)) {
      return {
        ok: false,
        errorCode: "validationJsonDuplicateHeader",
        headerName: name,
      };
    }
    seenHeaderNames.add(lowerName);
    if (lowerName === "authorization") {
      const bearerMatch = value.trim().match(/^bearer\s+(.+)$/i);
      if (
        bearerMatch?.[1] &&
        !PURE_ENV_REF_PATTERN.test(bearerMatch[1].trim()) &&
        bearerToken === null
      ) {
        bearerToken = bearerMatch[1].trim();
        sensitiveCount += 1;
        continue;
      }
    }

    if (isLikelySecretCredential(name, value)) {
      sensitiveCount += 1;
      headers.push({
        name,
        sensitive: true,
        value: null,
        secret: { action: "set", value },
      });
    } else {
      headers.push({ name, sensitive: false, value, secret: null });
    }
  }

  const auth: ExternalMcpAuthPatch =
    bearerToken !== null
      ? { kind: "bearer", token: { action: "set", value: bearerToken } }
      : headers.length > 0
        ? { kind: "custom_headers" }
        : { kind: "none" };

  return { ok: true, auth, headers, sensitiveCount };
}

// Parses one server definition object into a validated CreateExternalMcpServerInput payload.
function parseSingleServerEntry(
  name: string,
  rawEntry: unknown,
  defaultEnabled: boolean,
): { ok: true; server: ParsedMcpJsonServer } | EntryParseFailure {
  if (!isRecord(rawEntry)) {
    return { ok: false, errorCode: "validationJsonEntryInvalid" };
  }
  const enabled =
    rawEntry.disabled === true
      ? false
      : typeof rawEntry.enabled === "boolean"
        ? rawEntry.enabled
        : defaultEnabled;

  const command = readNonEmptyString(rawEntry, ["command"]);
  if (command) {
    let args: string[] = [];
    if (rawEntry.args !== undefined && rawEntry.args !== null) {
      if (!Array.isArray(rawEntry.args)) {
        return { ok: false, errorCode: "validationJsonEntryInvalid" };
      }
      const parsedArgs: string[] = [];
      for (const item of rawEntry.args) {
        if (typeof item !== "string") {
          return { ok: false, errorCode: "validationJsonEntryInvalid" };
        }
        const trimmed = item.trim();
        if (trimmed.length > 0) parsedArgs.push(trimmed);
      }
      args = parsedArgs;
    }
    if (args.length > MAX_EXTERNAL_MCP_ARGS) {
      return {
        ok: false,
        errorCode: "validationJsonTooManyArgs",
        maxCount: MAX_EXTERNAL_MCP_ARGS,
      };
    }
    const envResult = buildEnvPatches(rawEntry.env);
    if (!envResult.ok) return envResult;
    const transport: ExternalMcpTransportInput = {
      type: "stdio",
      command,
      args,
      env: envResult.env,
    };
    return {
      ok: true,
      server: {
        input: { name, enabled, transport },
        transportKind: "stdio",
        sensitiveFieldCount: envResult.sensitiveCount,
      },
    };
  }

  const url = readNonEmptyString(rawEntry, ["url", "httpUrl", "serverUrl"]);
  if (!url || !isValidRemoteMcpUrlTemplate(url)) {
    return { ok: false, errorCode: "validationJsonEntryInvalid" };
  }

  const rawType =
    typeof rawEntry.type === "string"
      ? rawEntry.type.trim().toLowerCase()
      : typeof rawEntry.transport === "string"
        ? rawEntry.transport.trim().toLowerCase()
        : "";
  const transportKind: ExternalMcpTransportKind =
    rawType === "sse" ? "sse" : "streamable_http";
  const remoteAuth = buildRemoteAuthAndHeaders(rawEntry.headers);
  if (!remoteAuth.ok) return remoteAuth;
  const transport: ExternalMcpTransportInput = {
    type: transportKind,
    url,
    auth: remoteAuth.auth,
    headers: remoteAuth.headers,
  };
  return {
    ok: true,
    server: {
      input: { name, enabled, transport },
      transportKind,
      sensitiveFieldCount: remoteAuth.sensitiveCount,
    },
  };
}

// Extracts the server map from `{ mcpServers }`, `{ servers }`, or a bare `{ <name>: {...} }` object,
// rejecting non-object wrapper values explicitly instead of falling through.
function extractServerMap(root: Record<string, unknown>):
  | {
      kind: "ok";
      map: Record<string, unknown>;
      wrapperKey: "mcpServers" | "servers" | null;
    }
  | { kind: "invalid" } {
  if ("mcpServers" in root) {
    return isRecord(root.mcpServers)
      ? { kind: "ok", map: root.mcpServers, wrapperKey: "mcpServers" }
      : { kind: "invalid" };
  }
  if ("servers" in root) {
    return isRecord(root.servers)
      ? { kind: "ok", map: root.servers, wrapperKey: "servers" }
      : { kind: "invalid" };
  }
  return { kind: "ok", map: root, wrapperKey: null };
}

// Removes already-created server names from a pasted JSON snippet so partial batch retries stay idempotent.
export function pruneCreatedMcpJsonEntries(
  rawJson: string,
  createdNames: readonly string[],
): string {
  if (createdNames.length === 0) return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return rawJson;
  }
  if (!isRecord(parsed)) return rawJson;
  const extracted = extractServerMap(parsed);
  if (extracted.kind !== "ok") return rawJson;
  const createdSet = new Set(createdNames.map((name) => name.trim()));
  const remaining: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(extracted.map)) {
    if (!createdSet.has(key.trim())) {
      remaining[key] = value;
    }
  }
  const nextRoot = extracted.wrapperKey
    ? { ...parsed, [extracted.wrapperKey]: remaining }
    : remaining;
  const pretty = JSON.stringify(nextRoot, null, 2);
  if (
    pretty.length > MAX_MCP_JSON_PASTE_BYTES ||
    utf8Encoder.encode(pretty).byteLength > MAX_MCP_JSON_PASTE_BYTES
  ) {
    return JSON.stringify(nextRoot);
  }
  return pretty;
}

// Parses a pasted MCP JSON snippet into validated CreateExternalMcpServerInput payloads.
export function parseMcpJsonSnippet(
  rawJson: string,
  defaultEnabled = true,
): McpJsonPasteParseResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, errorCode: "validationJsonRequired" };
  }
  if (
    trimmed.length > MAX_MCP_JSON_PASTE_BYTES ||
    utf8Encoder.encode(trimmed).byteLength > MAX_MCP_JSON_PASTE_BYTES
  ) {
    return { ok: false, errorCode: "validationJsonTooLarge" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }

  const extracted = extractServerMap(parsed);
  if (extracted.kind === "invalid") {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }

  const entries = Object.entries(extracted.map).filter(
    ([name]) => name.trim().length > 0,
  );
  if (entries.length === 0) {
    return { ok: false, errorCode: "validationJsonEmpty" };
  }
  if (entries.length > MAX_MCP_JSON_PASTE_SERVERS) {
    return { ok: false, errorCode: "validationJsonTooManyServers" };
  }

  const servers: ParsedMcpJsonServer[] = [];
  const seenNames = new Set<string>();
  let totalSensitiveFields = 0;

  for (const [rawName, rawConfig] of entries) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();
    if (seenNames.has(lowerName)) {
      return {
        ok: false,
        errorCode: "validationJsonDuplicateName",
        serverName: name,
      };
    }
    seenNames.add(lowerName);
    const parsedEntry = parseSingleServerEntry(name, rawConfig, defaultEnabled);
    if (!parsedEntry.ok) {
      return {
        ok: false,
        errorCode: parsedEntry.errorCode,
        serverName: name,
        ...(parsedEntry.headerName
          ? { headerName: parsedEntry.headerName }
          : undefined),
        ...(parsedEntry.envName ? { envName: parsedEntry.envName } : undefined),
        ...(parsedEntry.maxCount !== undefined
          ? { maxCount: parsedEntry.maxCount }
          : undefined),
      };
    }
    servers.push(parsedEntry.server);
    totalSensitiveFields += parsedEntry.server.sensitiveFieldCount;
  }

  return { ok: true, servers, totalSensitiveFields };
}
