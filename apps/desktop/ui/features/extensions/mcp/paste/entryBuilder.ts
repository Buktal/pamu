/**
 * Shared bounds, typed error codes, server entry validation/building, JSON batch pruning,
 * and parsed-server-to-draft conversion for External MCP smart paste.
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
import { isValidRemoteMcpUrlTemplate } from "@/features/extensions/mcp/mcpHelpers";
import {
  isLikelySecretCredential,
  PURE_ENV_REF_PATTERN,
} from "./secretClassifier";

/** Upper bound on pasted MCP payload size in UTF-8 bytes (256 KB). */
export const MAX_MCP_JSON_PASTE_BYTES = 256 * 1024;

/** Upper bound on server entries accepted in a single pasted batch (contract single source). */
export const MAX_MCP_JSON_PASTE_SERVERS = MAX_USER_EXTERNAL_MCP_SERVERS;

// Mirrors Rust `MAX_EXTERNAL_MCP_ARGS` in `core/provider-api/src/external_mcp/config.rs`.
export const MAX_EXTERNAL_MCP_ARGS = 128;
// Mirrors Rust `MAX_ENV_VAR_NAME_LEN` / `MAX_EXTERNAL_MCP_HEADER_NAME_LEN`.
export const MAX_KV_NAME_BYTES = 128;
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const HTTP_HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

const utf8Encoder = new TextEncoder();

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
  | "validationJsonTooManyServers"
  | "validationJsonUnknownMaskedEnv"
  | "validationJsonUnknownMaskedHeader"
  | "validationJsonSingleServerRequired"
  | "validationJsonSseOAuthUnsupported";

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

export type EntryParseFailure = {
  ok: false;
  errorCode: McpJsonPasteErrorCode;
  serverName?: string;
  headerName?: string;
  envName?: string;
  maxCount?: number;
};

// Returns UTF-8 byte length of a string using the shared encoder.
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

// Narrow type guard for non-null plain JSON objects.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Extracts a non-empty trimmed string field from a raw JSON object across alias keys.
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

// Converts validated env key-value entries into typed patches, enforcing count, name syntax, and uniqueness.
export function buildEnvPatchesFromEntries(
  entries: readonly [string, string][],
):
  | { ok: true; env: ProviderEnvVarPatch[]; sensitiveCount: number }
  | EntryParseFailure {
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
      utf8ByteLength(name) > MAX_KV_NAME_BYTES ||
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

// Converts raw JSON env objects into typed env patches.
function buildEnvPatches(
  rawEnv: unknown,
):
  | { ok: true; env: ProviderEnvVarPatch[]; sensitiveCount: number }
  | EntryParseFailure {
  const parsedMap = readStringMap(rawEnv);
  if (!parsedMap.ok) return parsedMap;
  return buildEnvPatchesFromEntries(parsedMap.entries);
}

// Converts validated HTTP header entries into Pamu auth and header patches, enforcing count, syntax, and uniqueness.
export function buildRemoteAuthAndHeadersFromEntries(
  entries: readonly [string, string][],
):
  | {
      ok: true;
      auth: ExternalMcpAuthPatch;
      headers: ExternalMcpHeaderPatch[];
      sensitiveCount: number;
    }
  | EntryParseFailure {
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
      utf8ByteLength(name) > MAX_KV_NAME_BYTES ||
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

// Converts raw JSON header objects into Pamu auth and header patches.
function buildRemoteAuthAndHeaders(rawHeaders: unknown) {
  const parsedMap = readStringMap(rawHeaders);
  if (!parsedMap.ok) return parsedMap;
  return buildRemoteAuthAndHeadersFromEntries(parsedMap.entries);
}

// Resolves final auth, headers, and sensitive field count for a parsed remote MCP server entry.
function resolveRemoteServerAuth(
  name: string,
  transportKind: ExternalMcpTransportKind,
  rawEntry: Record<string, unknown>,
):
  | {
      ok: true;
      auth: ExternalMcpAuthPatch;
      headers: ExternalMcpHeaderPatch[];
      sensitiveFieldCount: number;
    }
  | EntryParseFailure {
  const rawAuth = isRecord(rawEntry.auth) ? rawEntry.auth : null;
  const rawAuthKind =
    rawAuth !== null && typeof rawAuth.kind === "string"
      ? rawAuth.kind.trim().toLowerCase()
      : null;
  const oauthAuth = rawAuthKind === "oauth" ? rawAuth : null;
  const isExplicitNone = rawAuthKind === "none";
  if (oauthAuth !== null && transportKind === "sse") {
    return {
      ok: false,
      errorCode: "validationJsonSseOAuthUnsupported",
      serverName: name,
    };
  }
  const remoteAuth = buildRemoteAuthAndHeaders(rawEntry.headers);
  if (!remoteAuth.ok) return remoteAuth;
  const rawClientSecret =
    oauthAuth !== null && typeof oauthAuth.clientSecret === "string"
      ? oauthAuth.clientSecret.trim()
      : "";
  const hasOAuthClientSecret = rawClientSecret.length > 0;
  const nonAuthHeaders = remoteAuth.headers.filter(
    (header) => header.name.toLowerCase() !== "authorization",
  );
  const auth: ExternalMcpAuthPatch =
    oauthAuth !== null
      ? {
          kind: "oauth",
          clientId:
            typeof oauthAuth.clientId === "string" && oauthAuth.clientId.trim()
              ? oauthAuth.clientId.trim()
              : null,
          clientSecret: hasOAuthClientSecret
            ? { action: "set", value: rawClientSecret }
            : { action: "keep" },
          scopes: Array.isArray(oauthAuth.scopes)
            ? oauthAuth.scopes
                .filter((s): s is string => typeof s === "string")
                .map((s) => s.trim())
                .filter(Boolean)
            : [],
        }
      : isExplicitNone
        ? { kind: "none" }
        : remoteAuth.auth;
  const headers =
    oauthAuth !== null || isExplicitNone ? nonAuthHeaders : remoteAuth.headers;
  const sensitiveHeaderCount = headers.filter((h) => h.sensitive).length;
  return {
    ok: true,
    auth,
    headers,
    sensitiveFieldCount:
      oauthAuth !== null
        ? (hasOAuthClientSecret ? 1 : 0) + sensitiveHeaderCount
        : isExplicitNone
          ? sensitiveHeaderCount
          : remoteAuth.sensitiveCount,
  };
}

// Parses one server definition object into a validated CreateExternalMcpServerInput payload.
export function parseSingleServerEntry(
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
        parsedArgs.push(item);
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
  const resolved = resolveRemoteServerAuth(name, transportKind, rawEntry);
  if (!resolved.ok) return resolved;
  const transport: ExternalMcpTransportInput = {
    type: transportKind,
    url,
    auth: resolved.auth,
    headers: resolved.headers,
  };
  return {
    ok: true,
    server: {
      input: { name, enabled, transport },
      transportKind,
      sensitiveFieldCount: resolved.sensitiveFieldCount,
    },
  };
}

// Extracts the server map from `{ mcpServers }`, `{ servers }`, or a bare `{ <name>: {...} }` object.
export function extractServerMap(root: Record<string, unknown>):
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
    utf8ByteLength(pretty) > MAX_MCP_JSON_PASTE_BYTES
  ) {
    return JSON.stringify(nextRoot);
  }
  return pretty;
}
