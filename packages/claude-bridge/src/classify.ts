// Tool classification, title extraction, and structured failure mapping for the Claude bridge.
// Mirrors `core/adapters/support/src/tools.rs` and `core/adapters/support/src/failure.rs`
// (Rust single source of truth) so Claude emits identical ToolKind and FailureCategory values.
import type {
  FailureCategory,
  ProviderFailure,
  ToolKind,
} from "@pamu/contracts";

const MAX_TITLE_CHARS = 120;

const COMMAND_NAMES = new Set([
  "bash",
  "shell",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "terminal",
  "execute",
  "execute_command",
  "commandexecution",
  "command_execution",
  "run_command",
  "run_shell_command",
  "run_terminal_cmd",
  "exec",
  "exec_command",
  "shell_command",
  "code_execution",
  "bash_code_execution",
]);

const FILE_READ_NAMES = new Set([
  "read",
  "view",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "notebookread",
  "notebook_read",
  "file_read",
  "fileread",
  "read_many_files",
  "open_file",
  "cat",
]);

const FILE_CHANGE_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "multi_edit",
  "notebookedit",
  "notebook_edit",
  "filechange",
  "file_change",
  "apply_patch",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
  "delete",
  "delete_file",
  "remove_file",
  "move",
  "move_file",
  "rename_file",
  "patch",
  "str_replace",
  "str_replace_editor",
  "text_editor",
]);

const SEARCH_NAMES = new Set([
  "grep",
  "glob",
  "ls",
  "find",
  "ripgrep",
  "rg",
  "search",
  "find_files",
  "find_by_name",
  "grep_search",
  "list_dir",
  "list_directory",
  "list_files",
  "code_search",
  "file_search",
  "search_files",
]);

const WEB_NAMES = new Set([
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "fetch",
  "fetch_url",
  "read_url_content",
  "search_web",
  "open_url",
  "http_request",
]);

const MCP_NAMES = new Set([
  "mcp",
  "mcptoolcall",
  "mcp_tool_call",
  "call_mcp_tool",
]);

// Narrowly checks whether an unknown value is a plain JSON object record.
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Classifies a native tool name into Pamu's 7 stable ToolKind categories (mirrors support/src/tools.rs).
export function classifyToolKind(nameOrKind: string): ToolKind {
  const lower = nameOrKind.trim().toLowerCase();
  if (!lower) return "other";
  // Check MCP prefixes first so tools like `mcp__github__search_code` stay classified as MCP.
  if (
    lower.startsWith("mcp__") ||
    lower.startsWith("mcp::") ||
    lower.startsWith("mcp_") ||
    MCP_NAMES.has(lower)
  ) {
    return "mcp";
  }
  if (COMMAND_NAMES.has(lower)) return "command";
  if (FILE_READ_NAMES.has(lower)) return "file_read";
  if (FILE_CHANGE_NAMES.has(lower)) return "file_change";
  if (SEARCH_NAMES.has(lower)) return "search";
  if (WEB_NAMES.has(lower)) return "web";
  return "other";
}

// Collapses whitespace and truncates a display title to a concise single line.
export function compactTitle(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_TITLE_CHARS)}...`;
}

// Returns the first non-empty string field found among candidate keys.
function firstString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

// Extracts a command line string for command tools from structured tool arguments.
export function extractCommand(
  kind: ToolKind,
  input: Record<string, unknown> | undefined,
): string | null {
  if (kind !== "command") return null;
  return (
    firstString(input, [
      "command",
      "CommandLine",
      "command_line",
      "commandLine",
      "cmd",
    ]) ?? null
  );
}

// Derives a concise display title for a tool invocation from its kind, name, and input.
export function extractToolTitle(
  toolName: string,
  kind: ToolKind,
  input: Record<string, unknown> | undefined,
): string {
  let candidate: string | undefined;
  switch (kind) {
    case "command":
      candidate = firstString(input, [
        "command",
        "CommandLine",
        "command_line",
        "commandLine",
        "description",
      ]);
      break;
    case "file_read":
    case "file_change":
      candidate = firstString(input, [
        "file_path",
        "path",
        "notebook_path",
        "target_file",
        "filePath",
      ]);
      break;
    case "search":
      candidate = firstString(input, ["pattern", "query", "path", "glob"]);
      break;
    case "web":
      candidate = firstString(input, ["url", "query"]);
      break;
    case "mcp":
      candidate = firstString(input, ["query", "path", "url", "title"]);
      break;
    case "other":
      candidate = firstString(input, [
        "description",
        "subject",
        "skill",
        "prompt",
      ]);
      break;
  }
  return compactTitle(candidate || toolName || "Tool");
}

// Formats a structured JSON value into a readable string payload, omitting empty values.
export function formatPayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.length > 0 ? value : null;
  try {
    const formatted = JSON.stringify(value, null, 2);
    return formatted && formatted !== "{}" ? formatted : null;
  } catch {
    return String(value);
  }
}

const FAILURE_CODE_TABLE: ReadonlyArray<{
  codes: readonly string[];
  category: FailureCategory;
  retryable: boolean;
}> = [
  {
    codes: [
      "auth",
      "auth_required",
      "authentication_failed",
      "unauthenticated",
      "unauthorized",
      "invalid_api_key",
      "oauth_org_not_allowed",
      "account_on_hold",
      "verification_required",
      "billing_error",
      "cloud_credential_error",
      "-32000",
    ],
    category: "auth",
    retryable: false,
  },
  {
    codes: [
      "rate_limit",
      "rate_limit_exceeded",
      "usage_limit_exceeded",
      "usagelimitexceeded",
      "too_many_requests",
      "overloaded",
      "quota_exceeded",
    ],
    category: "rate_limit",
    retryable: true,
  },
  {
    codes: [
      "network",
      "network_error",
      "timeout",
      "httpconnectionfailed",
      "http_connection_failed",
      "responsestreamdisconnected",
      "response_stream_disconnected",
      "connection_error",
    ],
    category: "network",
    retryable: true,
  },
  {
    codes: ["process_exited", "spawn_failed", "sandboxerror", "sandbox_error"],
    category: "process",
    retryable: true,
  },
  {
    codes: [
      "internal",
      "internal_error",
      "internalservererror",
      "-32600",
      "-32601",
      "-32602",
      "-32603",
      "-32700",
    ],
    category: "internal",
    retryable: false,
  },
  {
    codes: [
      "error_max_turns",
      "error_max_budget_usd",
      "error_max_structured_output_retries",
      "invalid_request",
      "model_not_found",
      "max_output_tokens",
      "contextwindowexceeded",
      "context_window_exceeded",
      "badrequest",
      "bad_request",
    ],
    category: "provider",
    retryable: false,
  },
  {
    codes: [
      "error_during_execution",
      "server_error",
      "provider_error",
      "other",
      "responsetoomanyfailedattempts",
    ],
    category: "provider",
    retryable: true,
  },
];

// Checks whether haystack contains status code as a standalone token without underscore/alphanumeric neighbors.
function containsStatusCode(haystack: string, code: string): boolean {
  let offset = 0;
  while (true) {
    const start = haystack.indexOf(code, offset);
    if (start === -1) return false;
    const end = start + code.length;
    const beforeChar = start === 0 ? "" : haystack[start - 1];
    const afterChar = end >= haystack.length ? "" : haystack[end];
    const beforeOk = !beforeChar || !/[a-z0-9_]/i.test(beforeChar);
    const afterOk = !afterChar || !/[a-z0-9_]/i.test(afterChar);
    if (beforeOk && afterOk) return true;
    offset = end;
  }
}

// Classifies a trimmed non-empty failure message into FailureCategory and retryability when no structured code matched.
function classifyFailureMessage(trimmed: string): {
  category: FailureCategory;
  retryable: boolean;
} {
  const lower = trimmed.toLowerCase();
  if (
    containsStatusCode(lower, "401") ||
    containsStatusCode(lower, "403") ||
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    lower.includes("invalid api key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("authentication") ||
    trimmed.includes("未登录") ||
    trimmed.includes("认证失败")
  ) {
    return { category: "auth", retryable: false };
  }
  if (
    containsStatusCode(lower, "429") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    lower.includes("quota") ||
    lower.includes("overloaded") ||
    trimmed.includes("限流") ||
    trimmed.includes("配额")
  ) {
    return { category: "rate_limit", retryable: true };
  }
  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("connection refused") ||
    lower.includes("connection reset") ||
    lower.includes("dns") ||
    lower.includes("network") ||
    lower.includes("tls") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    trimmed.includes("网络") ||
    trimmed.includes("超时")
  ) {
    return { category: "network", retryable: true };
  }
  if (
    lower.includes("exited") ||
    lower.includes("spawn") ||
    lower.includes("broken pipe") ||
    trimmed.includes("进程已退出") ||
    trimmed.includes("连接已断开") ||
    trimmed.includes("连接已关闭")
  ) {
    return { category: "process", retryable: true };
  }
  return { category: "provider", retryable: true };
}

// Classifies a Claude failure code and message into FailureCategory and retryability (exact mirror of core/adapters/support/src/failure.rs).
export function classifyProviderFailure(
  code: string | null | undefined,
  message: string,
): { category: FailureCategory; retryable: boolean } {
  const normalizedCode = code?.trim().toLowerCase() ?? "";
  if (normalizedCode) {
    const matched = FAILURE_CODE_TABLE.find((entry) =>
      entry.codes.includes(normalizedCode),
    );
    if (matched) {
      return { category: matched.category, retryable: matched.retryable };
    }
  }

  const trimmed = message.trim();
  if (!trimmed) return { category: "unknown", retryable: true };
  return classifyFailureMessage(trimmed);
}

// Parses relative retry durations like `Retry-After: 30` or `try again in 2m 15s` into milliseconds.
function extractRetryAfterMsFromText(text: string): number | null {
  const match = text.match(
    /(?:retry-after\s*:|retry after|try again in|retry in|wait)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?(?:\s*(?:and\s+)?(\d+(?:\.\d+)?)\s*(ms|s|secs?|seconds?|m|mins?|minutes?))?/i,
  );
  if (!match) return null;
  const toMs = (raw: string | undefined, unit: string | undefined): number => {
    if (!raw) return 0;
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value) || value <= 0) return 0;
    const u = (unit ?? "s").toLowerCase();
    if (u.startsWith("ms") || u.startsWith("milli")) return Math.round(value);
    if (u.startsWith("h")) return Math.round(value * 3_600_000);
    if (u.startsWith("m")) return Math.round(value * 60_000);
    return Math.round(value * 1_000);
  };
  const total = toMs(match[1], match[2]) + toMs(match[3], match[4]);
  return total > 0 ? total : null;
}

// Extracts an embedded RFC 3339 UTC timestamp from rate-limit text into epoch milliseconds.
function extractResetAtMsFromText(text: string): number | null {
  const iso = text.match(
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/i,
  );
  if (!iso) return null;
  const parsed = Date.parse(iso[0]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

// Builds a structured ProviderFailure payload from optional code, summary, detail, and rate-limit timing.
export function buildProviderFailure(params: {
  code?: string | null;
  summary: string;
  detail?: string | null;
  resetAtMs?: number | null;
  retryAfterMs?: number | null;
}): ProviderFailure {
  const code = params.code?.trim() || null;
  const summary = params.summary.trim() || "Claude 未能完成本轮。";
  const rawDetail = params.detail?.trim() || null;
  // Retain detail whenever it adds context or holds multi-line/long output that summary may truncate.
  const keepDetail =
    rawDetail !== null &&
    (rawDetail !== summary ||
      rawDetail.includes("\n") ||
      rawDetail.length > 240);
  const detail = keepDetail ? rawDetail : null;
  const combined = detail ? `${summary}\n${detail}` : summary;
  const { category, retryable } = classifyProviderFailure(code, combined);
  const resetAtMs =
    category === "rate_limit"
      ? (params.resetAtMs ?? extractResetAtMsFromText(combined))
      : null;
  const retryAfterMs =
    category === "rate_limit"
      ? (params.retryAfterMs ?? extractRetryAfterMsFromText(combined))
      : null;
  return {
    category,
    code,
    summary,
    detail,
    retryable,
    resetAtMs,
    retryAfterMs,
  };
}
