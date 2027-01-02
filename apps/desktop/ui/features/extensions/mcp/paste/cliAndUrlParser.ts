/**
 * Smart parser for non-JSON External MCP paste formats:
 * `claude mcp add`, `claude mcp add-json`, `codex mcp add`, bare HTTP(S) URLs,
 * and common shell launch commands (with line continuations and leading `KEY=VAL` env vars).
 */
import type {
  ExternalMcpTransportInput,
  ExternalMcpTransportKind,
} from "@pamu/contracts";
import { isValidRemoteMcpUrlTemplate } from "@/features/extensions/mcp/mcpHelpers";
import {
  buildEnvPatchesFromEntries,
  buildRemoteAuthAndHeadersFromEntries,
  ENV_VAR_NAME_PATTERN,
  type EntryParseFailure,
  MAX_EXTERNAL_MCP_ARGS,
  type McpJsonPasteParseResult,
  type ParsedMcpJsonServer,
  parseSingleServerEntry,
} from "./entryBuilder";
import {
  extractLeadingEnvAssignments,
  normalizeShellCommandLines,
  type ShellToken,
  stripMarkdownCodeFence,
  tokenizeShellCommand,
} from "./shellTokenizer";

const KNOWN_LAUNCH_COMMANDS = new Set([
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "bunx",
  "node",
  "deno",
  "uv",
  "uvx",
  "python",
  "python3",
  "pipx",
  "docker",
  "podman",
  "go",
  "cargo",
  "ruby",
  "java",
  "dotnet",
  "sh",
  "bash",
  "zsh",
  "pwsh",
  "powershell",
  "cmd",
]);

const PACKAGE_RUNNER_COMMANDS = new Set(["npx", "bunx", "uvx", "pipx"]);
const SUBCOMMAND_RUNNERS = new Set(["pnpm", "yarn", "npm", "uv"]);
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

// Wraps one parsed server in a successful parse result.
function okSingle(server: ParsedMcpJsonServer): McpJsonPasteParseResult {
  return {
    ok: true,
    servers: [server],
    totalSensitiveFields: server.sensitiveFieldCount,
  };
}

// Attaches serverName context onto an entry failure result.
function withServerName(
  failure: EntryParseFailure,
  serverName?: string,
): McpJsonPasteParseResult {
  return {
    ok: false,
    errorCode: failure.errorCode,
    ...(serverName ? { serverName } : undefined),
    ...(failure.headerName ? { headerName: failure.headerName } : undefined),
    ...(failure.envName ? { envName: failure.envName } : undefined),
    ...(failure.maxCount !== undefined
      ? { maxCount: failure.maxCount }
      : undefined),
  };
}

// Parses a `KEY=VALUE` CLI flag payload into a key-value tuple.
function parseEnvAssignment(raw: string): [string, string] | null {
  const eqIdx = raw.indexOf("=");
  if (eqIdx <= 0) return null;
  const key = raw.slice(0, eqIdx).trim();
  if (!key) return null;
  return [key, raw.slice(eqIdx + 1)];
}

// Parses an HTTP header CLI flag (`Name: Value` or `Name=Value`) into a key-value tuple.
function parseHeaderAssignment(raw: string): [string, string] | null {
  const colonIdx = raw.indexOf(":");
  const eqIdx = raw.indexOf("=");
  const sepIdx =
    colonIdx > 0 && (eqIdx <= 0 || colonIdx < eqIdx) ? colonIdx : eqIdx;
  if (sepIdx <= 0) return null;
  const name = raw.slice(0, sepIdx).trim();
  const value = raw.slice(sepIdx + 1).trim();
  if (!name) return null;
  return [name, value];
}

// Maps CLI transport option text (`stdio`, `http`, `streamable-http`, `sse`) to Pamu transport kind.
function parseTransportFlag(raw: string): ExternalMcpTransportKind | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "stdio") return "stdio";
  if (
    normalized === "http" ||
    normalized === "streamable-http" ||
    normalized === "streamable_http"
  ) {
    return "streamable_http";
  }
  if (normalized === "sse") return "sse";
  return null;
}

// Derives a clean default server name from an HTTP(S) URL.
function deriveServerNameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return "local-mcp";
    }
    if (host === "localhost") return "localhost";
    const labels = host.split(".").filter(Boolean);
    if (
      labels.length >= 3 &&
      (labels[0] === "mcp" || labels[0] === "www" || labels[0] === "api")
    ) {
      return labels[1] ?? "mcp-server";
    }
    return labels[0] ?? "mcp-server";
  } catch {
    return "mcp-server";
  }
}

// Derives a concise server name from a package identifier or script path.
function cleanDerivedName(raw: string): string {
  const base = raw
    .split(/[\\/]/)
    .pop()
    ?.replace(/@[^@]+$/, "")
    .replace(/\.(?:exe|cmd|bat|sh|py|js|mjs|cjs|ts)$/i, "")
    .replace(/^(?:mcp-)?server-/, "")
    .replace(/-mcp$/, "")
    .trim();
  return base && base.length > 0 ? base : "mcp-server";
}

// Infers a friendly server name from a launch command and its arguments.
function deriveServerNameFromCommand(
  command: string,
  args: readonly string[],
): string {
  const baseCmd = command
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  if (baseCmd && PACKAGE_RUNNER_COMMANDS.has(baseCmd)) {
    const pkg = args.find((arg) => !arg.startsWith("-"));
    if (pkg) return cleanDerivedName(pkg);
  }
  if (baseCmd && SUBCOMMAND_RUNNERS.has(baseCmd)) {
    const sub = args[0]?.toLowerCase();
    if (sub === "dlx" || sub === "exec" || sub === "run") {
      const target = args.slice(1).find((arg) => !arg.startsWith("-"));
      if (target) return cleanDerivedName(target);
    }
  }
  if (baseCmd === "python" || baseCmd === "python3") {
    const modIdx = args.indexOf("-m");
    if (modIdx >= 0 && args[modIdx + 1]) {
      return cleanDerivedName(args[modIdx + 1] ?? "");
    }
  }
  if (
    baseCmd === "node" ||
    baseCmd === "deno" ||
    baseCmd === "bun" ||
    baseCmd === "python" ||
    baseCmd === "python3"
  ) {
    const script = args.find((arg) => !arg.startsWith("-"));
    if (script) return cleanDerivedName(script);
  }
  return cleanDerivedName(command);
}

// Builds a validated stdio ParsedMcpJsonServer from parsed command, args, and env tuples.
function buildStdioServer(params: {
  name: string;
  command: string;
  args: string[];
  envEntries: Array<[string, string]>;
  defaultEnabled: boolean;
}): McpJsonPasteParseResult {
  const { name, command, args, envEntries, defaultEnabled } = params;
  if (!name || !command) {
    return {
      ok: false,
      errorCode: "validationJsonEntryInvalid",
      ...(name ? { serverName: name } : undefined),
    };
  }
  if (args.length > MAX_EXTERNAL_MCP_ARGS) {
    return {
      ok: false,
      errorCode: "validationJsonTooManyArgs",
      serverName: name,
      maxCount: MAX_EXTERNAL_MCP_ARGS,
    };
  }
  const envResult = buildEnvPatchesFromEntries(envEntries);
  if (!envResult.ok) return withServerName(envResult, name);
  const transport: ExternalMcpTransportInput = {
    type: "stdio",
    command,
    args,
    env: envResult.env,
  };
  return okSingle({
    input: { name, enabled: defaultEnabled, transport },
    transportKind: "stdio",
    sensitiveFieldCount: envResult.sensitiveCount,
  });
}

// Builds a validated remote ParsedMcpJsonServer from parsed URL, transport kind, headers, and optional OAuth client ID.
function buildRemoteServer(params: {
  name: string;
  url: string;
  transportKind: "streamable_http" | "sse";
  headerEntries: Array<[string, string]>;
  defaultEnabled: boolean;
  oauthClientId?: string | null;
}): McpJsonPasteParseResult {
  const {
    name,
    url,
    transportKind,
    headerEntries,
    defaultEnabled,
    oauthClientId,
  } = params;
  if (!name || !isValidRemoteMcpUrlTemplate(url)) {
    return {
      ok: false,
      errorCode: "validationJsonEntryInvalid",
      ...(name ? { serverName: name } : undefined),
    };
  }
  const remoteAuth = buildRemoteAuthAndHeadersFromEntries(headerEntries);
  if (!remoteAuth.ok) return withServerName(remoteAuth, name);
  const trimmedClientId = oauthClientId?.trim() || null;
  const hasAuthorizationHeader =
    remoteAuth.auth.kind === "bearer" ||
    remoteAuth.headers.some((h) => h.name.toLowerCase() === "authorization");
  const auth =
    trimmedClientId &&
    transportKind === "streamable_http" &&
    !hasAuthorizationHeader
      ? {
          kind: "oauth" as const,
          clientId: trimmedClientId,
          clientSecret: { action: "clear" as const },
          scopes: [],
        }
      : remoteAuth.auth;
  const transport: ExternalMcpTransportInput = {
    type: transportKind,
    url,
    auth,
    headers: remoteAuth.headers,
  };
  return okSingle({
    input: { name, enabled: defaultEnabled, transport },
    transportKind,
    sensitiveFieldCount: remoteAuth.sensitiveCount,
  });
}

// Consumes common MCP CLI flags (`-t`/`--transport`, `-e`/`--env`, `-H`/`--header`) shared by Claude and Codex.
function consumeSharedMcpCliFlag(params: {
  tokens: readonly ShellToken[];
  idx: number;
  val: string;
  envEntries: Array<[string, string]>;
  headerEntries: Array<[string, string]>;
  onTransport: (kind: ExternalMcpTransportKind) => void;
}):
  | { matched: false }
  | { matched: true; ok: false }
  | { matched: true; ok: true; nextIdx: number } {
  const { tokens, idx, val, envEntries, headerEntries, onTransport } = params;
  if (val === "-t" || val === "--transport" || val.startsWith("--transport=")) {
    const opt = readOptionValue(tokens, idx, "--transport");
    const parsedKind = opt ? parseTransportFlag(opt.value) : null;
    if (!opt || !parsedKind) return { matched: true, ok: false };
    onTransport(parsedKind);
    return { matched: true, ok: true, nextIdx: opt.nextIdx };
  }
  if (val === "-e" || val === "--env" || val.startsWith("--env=")) {
    const opt = readOptionValue(tokens, idx, "--env");
    const pair = opt ? parseEnvAssignment(opt.value) : null;
    if (!opt || !pair) return { matched: true, ok: false };
    envEntries.push(pair);
    return { matched: true, ok: true, nextIdx: opt.nextIdx };
  }
  if (val === "-H" || val === "--header" || val.startsWith("--header=")) {
    const opt = readOptionValue(tokens, idx, "--header");
    const pair = opt ? parseHeaderAssignment(opt.value) : null;
    if (!opt || !pair) return { matched: true, ok: false };
    headerEntries.push(pair);
    return { matched: true, ok: true, nextIdx: opt.nextIdx };
  }
  return { matched: false };
}

// Reads the value for a CLI option supporting both `--flag value` and `--flag=value`.
function readOptionValue(
  tokens: readonly ShellToken[],
  idx: number,
  longPrefix?: string,
): { value: string; nextIdx: number } | null {
  const raw = tokens[idx]?.value ?? "";
  if (longPrefix && raw.startsWith(`${longPrefix}=`)) {
    return { value: raw.slice(longPrefix.length + 1), nextIdx: idx };
  }
  const next = tokens[idx + 1];
  if (!next) return null;
  return { value: next.value, nextIdx: idx + 1 };
}

// Parses `claude mcp add-json [options] <name> <json>`.
function parseClaudeAddJson(
  tokens: readonly ShellToken[],
  defaultEnabled: boolean,
): McpJsonPasteParseResult {
  const positionals: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? "";
    if (val === "-s" || val === "--scope" || val.startsWith("--scope=")) {
      const opt = readOptionValue(tokens, i, "--scope");
      if (!opt) return { ok: false, errorCode: "validationJsonInvalid" };
      i = opt.nextIdx;
      continue;
    }
    if (val === "--") {
      for (let j = i + 1; j < tokens.length; j += 1) {
        const rest = tokens[j]?.value;
        if (rest !== undefined) positionals.push(rest);
      }
      break;
    }
    positionals.push(val);
  }
  const name = positionals[0]?.trim() ?? "";
  const rawJson = positionals[1]?.trim() ?? "";
  if (!name || !rawJson) {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }
  const entry = parseSingleServerEntry(name, parsed, defaultEnabled);
  if (!entry.ok) return withServerName(entry, name);
  return okSingle(entry.server);
}

// Parses `claude mcp add [options] <name> [--] <commandOrUrl> [args...]`.
function parseClaudeAdd(
  tokens: readonly ShellToken[],
  leadingEnv: readonly [string, string][],
  defaultEnabled: boolean,
): McpJsonPasteParseResult {
  let explicitTransport: ExternalMcpTransportKind | null = null;
  let oauthClientId: string | null = null;
  const envEntries: Array<[string, string]> = [...leadingEnv];
  const headerEntries: Array<[string, string]> = [];
  let name: string | null = null;
  let target: string | null = null;
  const cmdArgs: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? "";
    const inStdioArgs =
      target !== null &&
      explicitTransport !== "streamable_http" &&
      explicitTransport !== "sse" &&
      !/^https?:\/\//i.test(target);

    if (inStdioArgs) {
      cmdArgs.push(val);
      continue;
    }
    if (val === "--") {
      const rest = tokens.slice(i + 1).map((t) => t.value);
      if (!name) return { ok: false, errorCode: "validationJsonInvalid" };
      if (!target) {
        target = rest[0] ?? null;
        cmdArgs.push(...rest.slice(1));
      } else {
        cmdArgs.push(...rest);
      }
      break;
    }
    const sharedFlag = consumeSharedMcpCliFlag({
      tokens,
      idx: i,
      val,
      envEntries,
      headerEntries,
      onTransport: (kind) => {
        explicitTransport = kind;
      },
    });
    if (sharedFlag.matched) {
      if (!sharedFlag.ok)
        return { ok: false, errorCode: "validationJsonInvalid" };
      i = sharedFlag.nextIdx;
      continue;
    }
    if (val === "--client-id" || val.startsWith("--client-id=")) {
      const opt = readOptionValue(tokens, i, "--client-id");
      if (!opt) return { ok: false, errorCode: "validationJsonInvalid" };
      oauthClientId = opt.value.trim() || null;
      i = opt.nextIdx;
      continue;
    }
    if (
      val === "-s" ||
      val === "--scope" ||
      val.startsWith("--scope=") ||
      val === "--callback-port" ||
      val.startsWith("--callback-port=")
    ) {
      const longPrefix = val.startsWith("--") ? val.split("=")[0] : undefined;
      const opt = readOptionValue(tokens, i, longPrefix);
      if (!opt) return { ok: false, errorCode: "validationJsonInvalid" };
      i = opt.nextIdx;
      continue;
    }
    if (val === "--client-secret") {
      continue;
    }
    if (!name) {
      name = val.trim();
    } else if (!target) {
      target = val.trim();
    } else {
      cmdArgs.push(val);
    }
  }

  if (!name || !target) {
    return { ok: false, errorCode: "validationJsonInvalid" };
  }
  const isRemote =
    explicitTransport === "streamable_http" ||
    explicitTransport === "sse" ||
    (explicitTransport === null && /^https?:\/\//i.test(target));
  if (isRemote) {
    const transportKind: "streamable_http" | "sse" =
      explicitTransport === "sse" ? "sse" : "streamable_http";
    return buildRemoteServer({
      name,
      url: target,
      transportKind,
      headerEntries,
      defaultEnabled,
      oauthClientId,
    });
  }
  return buildStdioServer({
    name,
    command: target,
    args: cmdArgs,
    envEntries,
    defaultEnabled,
  });
}

// Parses `codex mcp add [options] <name> [-- <command> [args...] | --url <url>]`.
function parseCodexAdd(
  tokens: readonly ShellToken[],
  leadingEnv: readonly [string, string][],
  defaultEnabled: boolean,
): McpJsonPasteParseResult {
  const envEntries: Array<[string, string]> = [...leadingEnv];
  const headerEntries: Array<[string, string]> = [];
  let explicitTransport: ExternalMcpTransportKind | null = null;
  let url: string | null = null;
  let bearerEnvVar: string | null = null;
  let name: string | null = null;
  let command: string | null = null;
  const cmdArgs: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? "";
    if (command !== null) {
      cmdArgs.push(val);
      continue;
    }
    if (val === "--") {
      const rest = tokens.slice(i + 1).map((t) => t.value);
      command = rest[0] ?? null;
      cmdArgs.push(...rest.slice(1));
      break;
    }
    const sharedFlag = consumeSharedMcpCliFlag({
      tokens,
      idx: i,
      val,
      envEntries,
      headerEntries,
      onTransport: (kind) => {
        explicitTransport = kind;
      },
    });
    if (sharedFlag.matched) {
      if (!sharedFlag.ok)
        return { ok: false, errorCode: "validationJsonInvalid" };
      i = sharedFlag.nextIdx;
      continue;
    }
    if (val === "--url" || val.startsWith("--url=")) {
      const opt = readOptionValue(tokens, i, "--url");
      if (!opt) return { ok: false, errorCode: "validationJsonInvalid" };
      url = opt.value.trim();
      i = opt.nextIdx;
      continue;
    }
    if (
      val === "--bearer-token-env-var" ||
      val.startsWith("--bearer-token-env-var=")
    ) {
      const opt = readOptionValue(tokens, i, "--bearer-token-env-var");
      if (!opt) return { ok: false, errorCode: "validationJsonInvalid" };
      bearerEnvVar = opt.value.trim();
      i = opt.nextIdx;
      continue;
    }
    if (!name) {
      name = val.trim();
    } else if (!url) {
      command = val.trim();
    } else {
      cmdArgs.push(val);
    }
  }

  if (!name) return { ok: false, errorCode: "validationJsonInvalid" };
  if (url) {
    if (bearerEnvVar !== null) {
      if (!ENV_VAR_NAME_PATTERN.test(bearerEnvVar)) {
        return {
          ok: false,
          errorCode: "validationJsonInvalidEnvName",
          serverName: name,
          envName: bearerEnvVar,
        };
      }
      headerEntries.push(["Authorization", `Bearer \${env:${bearerEnvVar}}`]);
    }
    const transportKind: "streamable_http" | "sse" =
      explicitTransport === "sse" ? "sse" : "streamable_http";
    return buildRemoteServer({
      name,
      url,
      transportKind,
      headerEntries,
      defaultEnabled,
    });
  }
  if (!command) return { ok: false, errorCode: "validationJsonInvalid" };
  return buildStdioServer({
    name,
    command,
    args: cmdArgs,
    envEntries,
    defaultEnabled,
  });
}

// Returns true when a command token is a recognized launcher binary or executable path.
function isRecognizedLaunchCommand(
  command: string,
  hasLeadingEnv: boolean,
): boolean {
  if (hasLeadingEnv) return true;
  if (
    command.includes("/") ||
    command.includes("\\") ||
    /\.(?:exe|cmd|bat|sh|py|js|mjs|cjs)$/i.test(command)
  ) {
    return true;
  }
  const normalized = command.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  return KNOWN_LAUNCH_COMMANDS.has(normalized);
}

// Parses a bare HTTP(S) URL, Claude/Codex CLI command, or common shell launch command.
export function parseSmartMcpCommandOrUrl(
  raw: string,
  defaultEnabled: boolean,
): McpJsonPasteParseResult | null {
  const unfenced = stripMarkdownCodeFence(raw);
  if (!unfenced) return null;

  // Bare URL fast path (rejecting unsupported schemes explicitly).
  if (!/\s/.test(unfenced) && URL_SCHEME_RE.test(unfenced)) {
    if (!isValidRemoteMcpUrlTemplate(unfenced)) {
      return { ok: false, errorCode: "validationJsonEntryInvalid" };
    }
    const transportKind: "streamable_http" | "sse" = /\/sse\/?$/i.test(
      unfenced.split(/[?#]/, 1)[0] ?? "",
    )
      ? "sse"
      : "streamable_http";
    return buildRemoteServer({
      name: deriveServerNameFromUrl(unfenced),
      url: unfenced,
      transportKind,
      headerEntries: [],
      defaultEnabled,
    });
  }

  const lines = normalizeShellCommandLines(unfenced);
  if (lines.length !== 1) return null;
  const tokenized = tokenizeShellCommand(lines[0] ?? "");
  if (!tokenized.ok || tokenized.tokens.length === 0) return null;

  const { envEntries, rest } = extractLeadingEnvAssignments(tokenized.tokens);
  if (rest.length === 0) return null;

  const head = (rest[0]?.value ?? "").toLowerCase();
  const second = (rest[1]?.value ?? "").toLowerCase();
  const third = (rest[2]?.value ?? "").toLowerCase();

  if (head === "claude" && second === "mcp" && third === "add-json") {
    return parseClaudeAddJson(rest.slice(3), defaultEnabled);
  }
  if (head === "claude" && second === "mcp" && third === "add") {
    return parseClaudeAdd(rest.slice(3), envEntries, defaultEnabled);
  }
  if (head === "codex" && second === "mcp" && third === "add") {
    return parseCodexAdd(rest.slice(3), envEntries, defaultEnabled);
  }

  const command = rest[0]?.value ?? "";
  if (!isRecognizedLaunchCommand(command, envEntries.length > 0)) {
    return null;
  }
  const args = rest.slice(1).map((token) => token.value);
  return buildStdioServer({
    name: deriveServerNameFromCommand(command, args),
    command,
    args,
    envEntries,
    defaultEnabled,
  });
}
