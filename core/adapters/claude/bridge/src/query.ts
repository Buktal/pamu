// SDK session: query lifecycle, message stream consumption, and event translation.
import { PassThrough } from "node:stream";
import {
  type McpServerConfig,
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
  type SettingSource,
} from "@anthropic-ai/claude-agent-sdk";
import { collectCatalogFromQuery, mapClaudeSlashCommands } from "./catalog";
import { buildProviderFailure } from "./classify";
import {
  type ClaudeCompactionSystemMessage,
  type ClaudeMessageUsageLike,
  extractAssistantContextTokens,
  extractModelContextWindow,
} from "./compaction";
import { canUseTool } from "./interactions";
import type { ClaudeQueryPolicy } from "./policy";
import {
  bindSession,
  emit,
  errorText,
  executable,
  runtime,
  session,
} from "./state";
import { consumeStructuredMessage } from "./structured";
import {
  type ClaudeModelUsageSnapshot,
  extractClaudeQuotaWindows,
  extractClaudeRateLimitTiming,
  extractClaudeTurnUsage,
  finish,
  markStarted,
  type Outcome,
  type Turn,
  writeText,
} from "./turns";

export type QueryRun = {
  policyKey: string;
  basePolicyKey: string;
  modelId: string | undefined;
  catalogSynced: boolean;
  previousModelUsage: Map<string, ClaudeModelUsageSnapshot>;
  prompts: PassThrough;
  abort: AbortController;
  handle: Query;
  done: Promise<void>;
};

// Queries the active SDK session for dynamic models and slash commands once per query lifecycle.
function syncCatalogForQuery(run: QueryRun) {
  if (run.catalogSynced) return;
  run.catalogSynced = true;
  void collectCatalogFromQuery(run.handle)
    .then((catalog) => {
      if (catalog.models.length === 0 && catalog.slashCommands.length === 0) {
        return;
      }
      emit({
        type: "catalogUpdated",
        models: catalog.models.length > 0 ? catalog.models : null,
        slashCommands:
          catalog.slashCommands.length > 0 ? catalog.slashCommands : null,
      });
    })
    .catch(() => {
      // Catalog discovery is advisory and must never fail an active turn.
    });
}

// Settles one SDK `result` message: updates context window, emits per-turn usage, and returns the terminal Outcome.
function consumeResultMessage(
  run: QueryRun,
  turn: Turn,
  message: Extract<SDKMessage, { type: "result" }>,
): Outcome {
  runtime.compaction.recordContextWindow(
    extractModelContextWindow(message.modelUsage),
  );
  if (!turn.isCompaction) {
    const resultTokens =
      turn.lastAssistantContextTokens ??
      extractAssistantContextTokens(
        message.usage as ClaudeMessageUsageLike | undefined,
      );
    runtime.compaction.reportContextUsage(resultTokens);
  }
  const usageReport = extractClaudeTurnUsage({
    modelUsage: message.modelUsage,
    fallbackUsage: message.usage,
    durationMs: (message as { duration_ms?: unknown }).duration_ms,
    fallbackModelId: run.modelId,
    previousSnapshots: run.previousModelUsage,
  });
  if (usageReport) {
    emit({
      type: "turnUsageRecorded",
      turnId: turn.id,
      usage: usageReport,
    });
  }
  if (message.subtype === "success" && !message.is_error) {
    if (turn.isCompaction) {
      runtime.compaction.finishManualTurnSuccess(message.result);
      return { status: "completed" };
    }
    if (!turn.writing && message.result) writeText(turn, message.result);
    return { status: "completed" };
  }
  const rawError =
    message.subtype === "success" ? message.result : message.errors?.join("\n");
  const trimmedError = rawError?.trim() ?? "";
  const firstLine =
    trimmedError
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const summary = firstLine || "Claude 未能完成本轮。";
  if (turn.isCompaction) {
    runtime.compaction.finishManualTurnFailure(summary);
  }
  const code =
    turn.lastAssistantError ??
    (message.subtype !== "success" ? message.subtype : null);
  const detail = trimmedError.length > 0 ? trimmedError : null;
  return {
    status: "failed",
    error: summary,
    failure: buildProviderFailure({
      code,
      summary,
      detail,
      resetAtMs: turn.lastRateLimitResetAtMs,
      retryAfterMs: turn.lastRateLimitRetryAfterMs,
    }),
  };
}

// Returns undefined to continue the turn, or an Outcome when the turn has ended.
function consumeMessage(
  run: QueryRun,
  turn: Turn,
  message: SDKMessage,
): Outcome | undefined {
  if (message.type === "system" && message.subtype === "init") {
    const bound = session();
    if (bound && bound !== message.session_id) {
      const error = "Claude 返回了与线程绑定不同的会话 ID。";
      return {
        status: "failed",
        error,
        failure: buildProviderFailure({
          code: "internal_error",
          summary: error,
        }),
      };
    }
    bindSession(message.session_id);
    emit({
      type: "sessionBound",
      turnId: turn.id,
      nativeSession: message.session_id,
    });
    syncCatalogForQuery(run);
    markStarted(turn);
    return;
  }
  if (
    message.type === "system" &&
    runtime.compaction.consumeSystemMessage(
      message as ClaudeCompactionSystemMessage,
    )
  ) {
    markStarted(turn);
    return;
  }
  if (
    message.type === "system" &&
    runtime.subagents.consumeTaskSystemMessage(turn, message)
  ) {
    return;
  }
  const rateLimit = extractClaudeRateLimitTiming(message);
  if (rateLimit) {
    if (rateLimit.resetAtMs !== undefined) {
      turn.lastRateLimitResetAtMs = rateLimit.resetAtMs;
    }
    if (rateLimit.retryAfterMs !== undefined) {
      turn.lastRateLimitRetryAfterMs = rateLimit.retryAfterMs;
    }
    const quotaWindows = extractClaudeQuotaWindows(message);
    if (quotaWindows.length > 0) {
      emit({ type: "quotaWindowsUpdated", windows: quotaWindows });
    }
    return;
  }
  if (consumeStructuredMessage(turn, message)) {
    return;
  }
  if (message.type !== "result") return;
  return consumeResultMessage(run, turn, message);
}

// Consumes one query's message stream and finishes the current turn per the outcome.
async function consume(run: QueryRun) {
  const closedError = "Claude 会话在轮次结束前关闭。";
  let outcome: Outcome = {
    status: "failed",
    error: closedError,
    failure: buildProviderFailure({
      code: "process_exited",
      summary: closedError,
    }),
  };
  try {
    for await (const message of run.handle) {
      if (message.type === "system" && message.subtype === "commands_changed") {
        const slashCommands = mapClaudeSlashCommands(message.commands ?? []);
        emit({
          type: "catalogUpdated",
          models: null,
          slashCommands,
        });
        continue;
      }
      const turn = runtime.active;
      if (!turn || turn.stopping) continue;
      const result = consumeMessage(run, turn, message);
      if (result?.status === "failed") {
        outcome = result;
        run.abort.abort();
        break;
      }
      if (result) finish(result);
    }
  } catch (error) {
    const message = errorText(error);
    outcome = {
      status: "failed",
      error: message,
      failure: buildProviderFailure({ summary: message }),
    };
  } finally {
    run.prompts.end();
    if (runtime.current === run) runtime.current = undefined;
    // Active stops and process shutdown finish as interrupted; otherwise keep the outcome from consumption.
    finish(
      runtime.active?.stopping || runtime.closing
        ? { status: "interrupted" }
        : outcome,
    );
  }
}

// Parses Pamu's allowed settingSources env var, defaulting fail-closed to ["user"] only.
export function resolveBridgeSettingSources(
  raw: string | undefined = process.env.PAMU_CLAUDE_SETTING_SOURCES,
): SettingSource[] {
  if (!raw || raw.trim().length === 0) {
    return ["user"];
  }
  const allowed = new Set<SettingSource>(["user", "project", "local"]);
  const parsed: SettingSource[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim() as SettingSource;
    if (allowed.has(trimmed) && !parsed.includes(trimmed)) {
      parsed.push(trimmed);
    }
  }
  return parsed.length > 0 ? parsed : ["user"];
}

// Reads the optional temporary restricted settings file path injected by the Rust adapter.
export function resolveBridgeRestrictedSettingsPath(
  raw: string | undefined = process.env.PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE,
): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

// Validates and normalizes an unknown `mcpServers` map object into native Claude SDK server configs.
export function parseBridgeMcpServersObject(
  parsed: unknown,
): Record<string, McpServerConfig> | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const entries = Object.entries(parsed as Record<string, unknown>).filter(
    ([name, cfg]) =>
      name.trim().length > 0 &&
      cfg !== null &&
      typeof cfg === "object" &&
      !Array.isArray(cfg),
  );
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries) as Record<string, McpServerConfig>;
}

// Parses the native Claude SDK `mcpServers` JSON env override if present (never set in production host spawns).
export function resolveBridgeMcpServers(
  raw: string | undefined = process.env.PAMU_CLAUDE_MCP_SERVERS_JSON,
): Record<string, McpServerConfig> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    return parseBridgeMcpServersObject(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

// Opens a resumable SDK query configured with the resolved permission/model policy and registers it in runtime.
export function openQuery(policy: ClaudeQueryPolicy): QueryRun {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const resume = session();
  const settingSources = resolveBridgeSettingSources();
  const restrictedSettingsPath = resolveBridgeRestrictedSettingsPath();
  const mcpServers = runtime.mcpServers ?? resolveBridgeMcpServers();
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    DISABLE_AUTOUPDATER: "1",
    MISE_OFFLINE: "1",
  };
  delete childEnv.PAMU_CLAUDE_MCP_SERVERS_JSON;
  const handle = query({
    prompt: prompts as AsyncIterable<SDKUserMessage>,
    options: {
      abortController: abort,
      cwd: process.cwd(),
      executable: "node",
      pathToClaudeCodeExecutable: executable,
      ...(resume ? { resume } : {}),
      includePartialMessages: true,
      permissionMode: policy.sdkPermissionMode,
      ...(policy.allowDangerouslySkipPermissions
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      ...(policy.tools ? { tools: policy.tools } : {}),
      ...(policy.allowedTools ? { allowedTools: policy.allowedTools } : {}),
      ...(policy.disallowedTools
        ? { disallowedTools: policy.disallowedTools }
        : {}),
      ...(policy.modelId ? { model: policy.modelId } : {}),
      ...(policy.effort ? { effort: policy.effort } : {}),
      settingSources,
      ...(restrictedSettingsPath ? { settings: restrictedSettingsPath } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      persistSession: true,
      canUseTool,
      // Disable auto-update and mise network access so the bridge process environment stays reproducible.
      env: childEnv,
    },
  });
  // done is a placeholder reassigned by consume to break the self-reference; the placeholder is never observed.
  const run: QueryRun = {
    policyKey: policy.key,
    basePolicyKey: policy.baseKey,
    modelId: policy.modelId,
    catalogSynced: false,
    previousModelUsage: new Map(),
    prompts,
    abort,
    handle,
    done: Promise.resolve(),
  };
  runtime.current = run;
  run.done = consume(run);
  return run;
}

// Gracefully closes an idle query so the next turn can reopen with updated policy and resume the native session.
export async function closeIdleQuery(run: QueryRun): Promise<void> {
  if (runtime.current === run) {
    runtime.current = undefined;
  }
  run.prompts.end();
  run.abort.abort();
  await run.done;
}
