/**
 * Top-level External MCP snippet parser unifying JSON snippets (`mcpServers`, `servers`,
 * or bare server maps) with smart CLI, bare URL, and shell launch command formats.
 */
import { parseSmartMcpCommandOrUrl } from "./cliAndUrlParser";
import {
  extractServerMap,
  isRecord,
  MAX_MCP_JSON_PASTE_BYTES,
  MAX_MCP_JSON_PASTE_SERVERS,
  type McpJsonPasteParseResult,
  type ParsedMcpJsonServer,
  parseSingleServerEntry,
  utf8ByteLength,
} from "./entryBuilder";
import { stripMarkdownCodeFence } from "./shellTokenizer";

// Parses a JSON object snippet (`mcpServers`, `servers`, or bare server map).
function parseJsonObjectSnippet(
  trimmed: string,
  defaultEnabled: boolean,
): McpJsonPasteParseResult {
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

// Parses a pasted MCP JSON, CLI command, bare HTTP(S) URL, or shell launch snippet into validated inputs.
export function parseMcpJsonSnippet(
  rawSnippet: string,
  defaultEnabled = true,
): McpJsonPasteParseResult {
  const trimmed = rawSnippet.trim();
  if (!trimmed) {
    return { ok: false, errorCode: "validationJsonRequired" };
  }
  if (
    trimmed.length > MAX_MCP_JSON_PASTE_BYTES ||
    utf8ByteLength(trimmed) > MAX_MCP_JSON_PASTE_BYTES
  ) {
    return { ok: false, errorCode: "validationJsonTooLarge" };
  }

  const unfenced = stripMarkdownCodeFence(trimmed);
  if (unfenced.startsWith("{") || unfenced.startsWith("[")) {
    return parseJsonObjectSnippet(unfenced, defaultEnabled);
  }

  const smartResult = parseSmartMcpCommandOrUrl(unfenced, defaultEnabled);
  if (smartResult !== null) {
    return smartResult;
  }

  return { ok: false, errorCode: "validationJsonInvalid" };
}
