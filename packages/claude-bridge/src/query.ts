// SDK session: query lifecycle, message stream consumption, and event translation.
import { PassThrough } from "node:stream";
import {
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { INLINE_CODE_COMMENT_INSTRUCTIONS } from "@pamu/contracts";
import {
  collectCatalogFromQuery,
  mapClaudeSlashCommands,
} from "@/standalone/catalog";
import {
  type ClaudeCompactionSystemMessage,
  extractModelContextWindow,
} from "@/turn/compaction";
import { canUseTool } from "@/turn/interactions";
import { consumeStructuredMessage } from "@/turn/structured";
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
} from "@/turn/turns";
import {
  type ClaudeQueryPolicy,
  resolveBridgeRestrictedSettingsPath,
  resolveBridgeSettingSources,
} from "./policy";
import {
  bindSession,
  emit,
  errorText,
  executable,
  requireClaudeExecutable,
  runtime,
  session,
} from "./state";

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
    extractModelContextWindow(
      message.modelUsage,
      turn.lastAssistantModel ?? run.modelId,
    ),
  );
  // Never fall back to cumulative `result.usage`; only re-report the latest single-request context size.
  if (!turn.isCompaction && turn.lastAssistantContextTokens !== undefined) {
    runtime.compaction.reportContextUsage(turn.lastAssistantContextTokens);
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
    failure: {
      rawErrorCode: code,
      rawErrorMessage: summary,
      rawErrorDetail: detail,
      resetAtMs: turn.lastRateLimitResetAtMs ?? null,
      retryAfterMs: turn.lastRateLimitRetryAfterMs ?? null,
    },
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
        failure: {
          rawErrorCode: "internal_error",
          rawErrorMessage: error,
        },
      };
    }
    bindSession(message.session_id);
    emit({
      type: "sessionBound",
      turnId: turn.id,
      nativeSessionId: message.session_id,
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
    failure: {
      rawErrorCode: "process_exited",
      rawErrorMessage: closedError,
    },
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
      if (result) {
        await runtime.subagents.settlePendingHydrations();
        if (runtime.active === turn) {
          finish(
            turn.stopping || runtime.closing
              ? { status: "interrupted" }
              : result,
          );
        }
      }
    }
  } catch (error) {
    const message = errorText(error);
    outcome = {
      status: "failed",
      error: message,
      failure: { rawErrorMessage: message },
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

// Opens a resumable SDK query configured with the resolved permission/model policy and registers it in runtime.
export function openQuery(policy: ClaudeQueryPolicy): QueryRun {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const resume = session();
  const settingSources = resolveBridgeSettingSources();
  const restrictedSettingsPath = resolveBridgeRestrictedSettingsPath();
  const mcpServers = runtime.mcpServers;
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    DISABLE_AUTOUPDATER: "1",
    MISE_OFFLINE: "1",
  };
  delete childEnv.PAMU_CLAUDE_MCP_SERVERS_JSON;
  const resolvedExecutable = requireClaudeExecutable(executable);
  const handle = query({
    prompt: prompts as AsyncIterable<SDKUserMessage>,
    options: {
      abortController: abort,
      cwd: process.cwd(),
      executable: "node",
      pathToClaudeCodeExecutable: resolvedExecutable,
      ...(resume ? { resume } : {}),
      includePartialMessages: true,
      permissionMode: policy.sdkPermissionMode,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: INLINE_CODE_COMMENT_INSTRUCTIONS,
      },
      ...(policy.readOnly
        ? { planModeInstructions: READ_ONLY_PLAN_MODE_INSTRUCTIONS }
        : {}),
      ...(policy.allowDangerouslySkipPermissions
        ? { allowDangerouslySkipPermissions: true }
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

const READ_ONLY_PLAN_MODE_INSTRUCTIONS =
  "This conversation is in read-only mode. Read, search, and inspect the workspace directly to answer the user's request. Do not write or edit any files (including plan files), do not run mutating commands, and do not call ExitPlanMode; if the user asks to create or modify files or execute commands, explain that the conversation is currently in read-only mode and ask them to switch the permission mode in the bottom-left selector.";

// Gracefully closes an idle query so the next turn can reopen with updated policy and resume the native session.
export async function closeIdleQuery(run: QueryRun): Promise<void> {
  if (runtime.current === run) {
    runtime.current = undefined;
  }
  run.prompts.end();
  run.abort.abort();
  await run.done;
}
