/**
 * Pure parser and secret classifier for pasting MCP server JSON snippets
 * (`mcpServers`, `servers`, or bare server maps) into the External MCP create dialog.
 * Literal credentials are flagged sensitive so Pamu stores them encrypted while
 * `${env:VAR}` references remain non-sensitive plaintext.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpAuthPatch,
  ExternalMcpHeaderPatch,
  ExternalMcpTransportInput,
  ExternalMcpTransportKind,
  ProviderEnvVarPatch,
} from "@pamu/contracts";
import { isValidRemoteMcpUrlTemplate } from "./mcpHelpers";

export interface ParsedMcpJsonServer {
  input: CreateExternalMcpServerInput;
  transportKind: ExternalMcpTransportKind;
  sensitiveFieldCount: number;
}

export type McpJsonPasteErrorCode =
  | "validationJsonRequired"
  | "validationJsonInvalid"
  | "validationJsonEmpty"
  | "validationJsonEntryInvalid";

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

const KNOWN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^sk-ant-[A-Za-z0-9_-]{8,}/,
  /^sk-proj-[A-Za-z0-9_-]{8,}/,
  /^sk-[A-Za-z0-9_-]{12,}/,
  /^AIza[0-9A-Za-z_-]{16,}/,
  /^gh[pousr]_[A-Za-z0-9]{12,}/,
  /^github_pat_[A-Za-z0-9_]{16,}/,
  /^xox[bpar]-[A-Za-z0-9-]{10,}/,
  /^npm_[A-Za-z0-9]{12,}/,
  /^AKIA[0-9A-Z]{16}$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

const PURE_ENV_REF_PATTERN = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const ANY_ENV_REF_PATTERN = /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/;

// Narrow type guard for non-null plain JSON objects.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Normalizes a key name by stripping separators and lowercasing for secret-key matching.
function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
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

// Mirrors Rust `redaction::is_sensitive_key` and token prefix checks while keeping `${env:VAR}` plaintext.
function isLikelySecretCredential(key: string, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || isPureEnvReference(trimmed)) return false;

  const normalizedKey = normalizeKeyName(key);
  if (
    SENSITIVE_KEY_SUBSTRINGS.some((needle) => normalizedKey.includes(needle))
  ) {
    return true;
  }
  if (
    /^(?:bearer|basic)\s+\S+/i.test(trimmed) &&
    !ANY_ENV_REF_PATTERN.test(trimmed)
  ) {
    return true;
  }
  return KNOWN_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(trimmed));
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

// Extracts a flat string-to-string map from an optional object field, ignoring non-string entries.
function readStringMap(raw: unknown): Array<[string, string]> {
  if (!isRecord(raw)) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || typeof value !== "string") continue;
    entries.push([trimmedKey, value]);
  }
  return entries;
}

// Converts raw env entries into typed patches, flagging literal credentials as sensitive.
function buildEnvPatches(rawEnv: unknown): {
  env: ProviderEnvVarPatch[];
  sensitiveCount: number;
} {
  let sensitiveCount = 0;
  const env: ProviderEnvVarPatch[] = readStringMap(rawEnv).map(
    ([name, value]) => {
      if (isLikelySecretCredential(name, value)) {
        sensitiveCount += 1;
        return {
          name,
          sensitive: true,
          value: null,
          secret: { action: "set", value },
        };
      }
      return {
        name,
        sensitive: false,
        value,
        secret: null,
      };
    },
  );
  return { env, sensitiveCount };
}

// Converts raw HTTP header entries into Pamu auth and header patches, flagging literal secrets.
function buildRemoteAuthAndHeaders(rawHeaders: unknown): {
  auth: ExternalMcpAuthPatch;
  headers: ExternalMcpHeaderPatch[];
  sensitiveCount: number;
} {
  let sensitiveCount = 0;
  let bearerToken: string | null = null;
  const headers: ExternalMcpHeaderPatch[] = [];

  for (const [name, value] of readStringMap(rawHeaders)) {
    const lowerName = name.toLowerCase();
    const bearerMatch =
      lowerName === "authorization"
        ? value.trim().match(/^bearer\s+(.+)$/i)
        : null;
    if (
      bearerMatch?.[1] &&
      !PURE_ENV_REF_PATTERN.test(bearerMatch[1].trim()) &&
      bearerToken === null
    ) {
      bearerToken = bearerMatch[1].trim();
      sensitiveCount += 1;
      continue;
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
      headers.push({
        name,
        sensitive: false,
        value,
        secret: null,
      });
    }
  }

  const auth: ExternalMcpAuthPatch =
    bearerToken !== null
      ? { kind: "bearer", token: { action: "set", value: bearerToken } }
      : headers.length > 0
        ? { kind: "custom_headers" }
        : { kind: "none" };

  return { auth, headers, sensitiveCount };
}

// Parses one server definition object into a validated CreateExternalMcpServerInput payload.
function parseSingleServerEntry(
  name: string,
  rawEntry: unknown,
  defaultEnabled: boolean,
): ParsedMcpJsonServer | null {
  if (!isRecord(rawEntry)) return null;
  const enabled =
    rawEntry.disabled === true
      ? false
      : typeof rawEntry.enabled === "boolean"
        ? rawEntry.enabled
        : defaultEnabled;

  const command = readNonEmptyString(rawEntry, ["command"]);
  if (command) {
    const args = Array.isArray(rawEntry.args)
      ? rawEntry.args
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];
    const { env, sensitiveCount } = buildEnvPatches(rawEntry.env);
    const transport: ExternalMcpTransportInput = {
      type: "stdio",
      command,
      args,
      env,
    };
    return {
      input: { name, enabled, transport },
      transportKind: "stdio",
      sensitiveFieldCount: sensitiveCount,
    };
  }

  const url = readNonEmptyString(rawEntry, ["url", "httpUrl", "serverUrl"]);
  if (!url || !isValidRemoteMcpUrlTemplate(url)) return null;

  const rawType =
    typeof rawEntry.type === "string"
      ? rawEntry.type.trim().toLowerCase()
      : typeof rawEntry.transport === "string"
        ? rawEntry.transport.trim().toLowerCase()
        : "";
  const transportKind: ExternalMcpTransportKind =
    rawType === "sse" ? "sse" : "streamable_http";
  const { auth, headers, sensitiveCount } = buildRemoteAuthAndHeaders(
    rawEntry.headers,
  );
  const transport: ExternalMcpTransportInput = {
    type: transportKind,
    url,
    auth,
    headers,
  };
  return {
    input: { name, enabled, transport },
    transportKind,
    sensitiveFieldCount: sensitiveCount,
  };
}

// Extracts the server map from `{ mcpServers }`, `{ servers }`, or a bare `{ <name>: {...} }` object.
function extractServerMap(
  root: Record<string, unknown>,
): Record<string, unknown> | null {
  if (isRecord(root.mcpServers)) return root.mcpServers;
  if (isRecord(root.servers)) return root.servers;
  return root;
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }

  const serverMap = extractServerMap(parsed);
  if (!serverMap) {
    return { ok: false, errorCode: "validationJsonEmpty" };
  }

  const entries = Object.entries(serverMap).filter(
    ([name]) => name.trim().length > 0,
  );
  if (entries.length === 0) {
    return { ok: false, errorCode: "validationJsonEmpty" };
  }

  const servers: ParsedMcpJsonServer[] = [];
  let totalSensitiveFields = 0;

  for (const [rawName, rawConfig] of entries) {
    const name = rawName.trim();
    const parsedEntry = parseSingleServerEntry(name, rawConfig, defaultEnabled);
    if (!parsedEntry) {
      return {
        ok: false,
        errorCode: "validationJsonEntryInvalid",
        serverName: name,
      };
    }
    servers.push(parsedEntry);
    totalSensitiveFields += parsedEntry.sensitiveFieldCount;
  }

  return { ok: true, servers, totalSensitiveFields };
}
