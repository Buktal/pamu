// SDK session query lifecycle, policy reconciliation, message stream consumption, and bounded usage diffing.
import { PassThrough } from "node:stream";
import {
  type SDKMessage,
  type SDKUserMessage,
  type PermissionMode as SdkPermissionMode,
  query as sdkQuery,
} from "@anthropic-ai/claude-agent-sdk";
import { INLINE_CODE_COMMENT_INSTRUCTIONS } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import {
  buildClaudePolicyKeys,
  type ClaudeQueryPolicy,
  resolveBridgeRestrictedSettingsPath,
  sdkPermissionModeToPamuMode,
} from "@/policy";
import {
  collectCatalogFromQuery,
  mapClaudeSlashCommands,
} from "@/standalone/catalog";
import {
  errorText,
  MAX_TRACKED_MODELS_PER_QUERY,
  requireClaudeExecutable,
} from "@/state";
import {
  type ClaudeCompactionSystemMessage,
  extractModelContextWindow,
} from "@/turn/compaction";
import { createOnElicitation } from "@/turn/elicitation";
import { createCanUseTool } from "@/turn/interactions";
import { consumeStructuredMessage } from "@/turn/structured";
import {
  type ClaudeModelUsageSnapshot,
  extractClaudeQuotaWindows,
  extractClaudeRateLimitTiming,
  extractClaudeTurnUsage,
  type Outcome,
  type Turn,
} from "@/turn/turns";
import type { BridgeSessionState, ClaudeQueryLike } from "./context";

export type QueryRun = {
  policyKey: string;
  basePolicyKey: string;
  sdkPermissionMode: SdkPermissionMode;
  readOnly: boolean;
  allowDangerouslySkipPermissions: boolean;
  effort: ClaudeQueryPolicy["effort"];
  modelId: string | undefined;
  boundTurnId: string | undefined;
  catalogSynced: boolean;
  previousModelUsage: LRUCache<string, ClaudeModelUsageSnapshot>;
  prompts: PassThrough;
  abort: AbortController;
  handle: ClaudeQueryLike;
  done: Promise<void>;
};

/** Hard timeout ceiling for SDK control RPCs (`setPermissionMode`, `setModel`, `stopTask`). */
export const CONTROL_CALL_TIMEOUT_MS = 5_000;

/** Hard timeout ceiling when awaiting an aborted/idle SDK query generator to unwind. */
export const IDLE_CLOSE_TIMEOUT_MS = 3_000;

// Awaits `promise` up to `timeoutMs` (and optional `signal`), cleaning up timers and swallowing late rejections.
export async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    void promise.catch(() => {});
    throw new Error(`${label} (aborted)`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const fail = (message: string) => {
        void promise.catch(() => {});
        reject(new Error(message));
      };
      timer = setTimeout(() => fail(label), timeoutMs);
      if (signal) {
        onAbort = () => fail(`${label} (aborted)`);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      promise.then(resolve, reject);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

const READ_ONLY_PLAN_MODE_INSTRUCTIONS =
  "This conversation is in read-only mode. Read, search, and inspect the workspace directly to answer the user's request. Do not write or edit any files (including plan files), do not run mutating commands, and do not call ExitPlanMode; if the user asks to create or modify files or execute commands, explain that the conversation is currently in read-only mode and ask them to switch the permission mode in the bottom-left selector.";

// Queries the active SDK session for dynamic models and slash commands once per query lifecycle.
function syncCatalogForQuery(ctx: BridgeSessionState, run: QueryRun) {
  if (run.catalogSynced) return;
  run.catalogSynced = true;
  void collectCatalogFromQuery(run.handle)
    .then((catalog) => {
      if (catalog.models.length === 0 && catalog.slashCommands.length === 0) {
        return;
      }
      ctx.emit({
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

// Updates context-window metadata and records per-turn usage from one SDK `result` message.
function recordResultUsage(
  ctx: BridgeSessionState,
  run: QueryRun,
  turn: Turn,
  message: Extract<SDKMessage, { type: "result" }>,
) {
  ctx.compaction.recordContextWindow(
    extractModelContextWindow(
      message.modelUsage,
      turn.lastAssistantModel ?? run.modelId,
    ),
  );
  // Never fall back to cumulative `result.usage`; only re-report the latest single-request context size.
  if (!turn.isCompaction && turn.lastAssistantContextTokens !== undefined) {
    ctx.compaction.reportContextUsage(turn.lastAssistantContextTokens);
  }
  const usageReport = extractClaudeTurnUsage({
    modelUsage: message.modelUsage,
    fallbackUsage: message.usage,
    durationMs: (message as { duration_ms?: unknown }).duration_ms,
    fallbackModelId: run.modelId,
    previousSnapshots: run.previousModelUsage,
  });
  if (usageReport) {
    ctx.emit({
      type: "turnUsageRecorded",
      turnId: turn.id,
      usage: usageReport,
    });
  }
}

// Defers turn settlement while background subagents are still running so their follow-up summary
// streams into the active turn before `turnFinished` is emitted.
function deferResultForBackgroundSubagents(
  ctx: BridgeSessionState,
  run: QueryRun,
  turn: Turn,
  message: Extract<SDKMessage, { type: "result" }>,
) {
  ctx.compaction.recordContextWindow(
    extractModelContextWindow(
      message.modelUsage,
      turn.lastAssistantModel ?? run.modelId,
    ),
  );
  if (turn.lastAssistantContextTokens !== undefined) {
    ctx.compaction.reportContextUsage(turn.lastAssistantContextTokens);
  }
  if (!turn.writing && message.subtype === "success" && message.result) {
    ctx.writeText(turn, message.result);
  }
  turn.deferredResult = message;
  turn.writing = false;
  if (turn.hasEmittedText) {
    turn.needsTextSeparator = true;
  }
}

// Settles a previously deferred result without re-emitting its already-flushed text.
function settleDeferredResult(
  ctx: BridgeSessionState,
  run: QueryRun,
  turn: Turn,
): Outcome | undefined {
  const deferred = turn.deferredResult;
  if (!deferred) return undefined;
  turn.deferredResult = null;
  recordResultUsage(ctx, run, turn, deferred);
  return { status: "completed" };
}

// Rejects any steers still queued in `run.prompts` when a turn settles, returning true if the run must close.
export function rejectUndrainedSteers(
  ctx: Pick<BridgeSessionState, "emit">,
  turn: Pick<Turn, "id" | "pendingSteers" | "steeringInFlight">,
): boolean {
  turn.steeringInFlight = false;
  if (turn.pendingSteers.size === 0) return false;
  for (const steerId of turn.pendingSteers) {
    ctx.emit({
      type: "steerRejected",
      turnId: turn.id,
      steerId,
      reason: "Active Claude turn finished before steer was processed",
    });
  }
  turn.pendingSteers.clear();
  return true;
}

// Settles one SDK `result` message: updates context window, emits per-turn usage, and returns the terminal Outcome.
export function consumeResultMessage(
  ctx: BridgeSessionState,
  run: QueryRun,
  turn: Turn,
  message: Extract<SDKMessage, { type: "result" }>,
): Outcome | undefined {
  const terminalReason = (message as { terminal_reason?: string })
    .terminal_reason;
  if (
    (turn.pendingSteers.size > 0 || turn.steeringInFlight) &&
    (terminalReason === "aborted_streaming" ||
      terminalReason === "aborted_tools")
  ) {
    turn.steeringInFlight = false;
    turn.writing = false;
    if (turn.hasEmittedText) {
      turn.needsTextSeparator = true;
    }
    return undefined;
  }
  if (
    message.subtype === "success" &&
    !message.is_error &&
    !turn.isCompaction &&
    ctx.subagents.hasActiveBackgroundSubagents()
  ) {
    deferResultForBackgroundSubagents(ctx, run, turn, message);
    return undefined;
  }
  turn.steersClosed = true;
  turn.deferredResult = null;
  recordResultUsage(ctx, run, turn, message);
  if (message.subtype === "success" && !message.is_error) {
    if (turn.isCompaction) {
      ctx.compaction.finishManualTurnSuccess(message.result);
      return { status: "completed" };
    }
    if (!turn.writing && message.result) ctx.writeText(turn, message.result);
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
  if (turn.isCompaction) ctx.compaction.finishManualTurnFailure(summary);
  const code =
    turn.lastAssistantError ??
    (message.subtype !== "success" ? message.subtype : null);
  return {
    status: "failed",
    error: summary,
    failure: {
      rawErrorCode: code,
      rawErrorMessage: summary,
      rawErrorDetail: trimmedError.length > 0 ? trimmedError : null,
      resetAtMs: turn.lastRateLimitResetAtMs ?? null,
      retryAfterMs: turn.lastRateLimitRetryAfterMs ?? null,
    },
  };
}

// Tracks mid-turn steer delivery/rejection lifecycle events and echoed user message UUIDs.
export function consumeSteerLifecycle(
  ctx: Pick<BridgeSessionState, "emit">,
  turn: Pick<Turn, "id" | "pendingSteers">,
  message: unknown,
): boolean {
  const raw = message as {
    type?: string;
    subtype?: string;
    command_uuid?: string;
    state?: string;
    user_message_uuid?: string;
    user_message_uuids?: string[];
  };
  if (raw.type === "system" && raw.subtype === "command_lifecycle") {
    const steerId = raw.command_uuid;
    if (steerId && turn.pendingSteers.has(steerId)) {
      if (raw.state === "started") {
        turn.pendingSteers.delete(steerId);
      } else if (
        raw.state === "cancelled" ||
        raw.state === "discarded" ||
        raw.state === "refused"
      ) {
        turn.pendingSteers.delete(steerId);
        ctx.emit({
          type: "steerRejected",
          turnId: turn.id,
          steerId,
          reason: `Claude steer ${raw.state}`,
        });
      }
    }
    return true;
  }
  if (raw.user_message_uuid) {
    turn.pendingSteers.delete(raw.user_message_uuid);
  }
  if (Array.isArray(raw.user_message_uuids)) {
    for (const id of raw.user_message_uuids) {
      turn.pendingSteers.delete(id);
    }
  }
  return false;
}

// Returns undefined to continue the turn, or an Outcome when the turn has ended.
function consumeMessage(
  ctx: BridgeSessionState,
  run: QueryRun,
  turn: Turn,
  message: SDKMessage,
): Outcome | undefined {
  if (message.type === "system" && message.subtype === "init") {
    const bound = ctx.nativeSession;
    if (bound && bound !== message.session_id) {
      const error = "Claude 返回了与线程绑定不同的会话 ID。";
      return {
        status: "failed",
        error,
        failure: { rawErrorCode: "internal_error", rawErrorMessage: error },
      };
    }
    ctx.nativeSession = message.session_id;
    ctx.emit({
      type: "sessionBound",
      turnId: turn.id,
      nativeSessionId: message.session_id,
    });
    const initMode = (message as { permissionMode?: SdkPermissionMode })
      .permissionMode;
    if (
      initMode &&
      ctx.activePermissionMode === "full_access" &&
      initMode !== "bypassPermissions"
    ) {
      const effectiveMode = sdkPermissionModeToPamuMode(initMode);
      const readOnly = effectiveMode === "read_only";
      const { baseKey, key } = buildClaudePolicyKeys({
        mode: effectiveMode,
        sdkPermissionMode: initMode,
        readOnly,
        allowDangerouslySkipPermissions: false,
        effort: run.effort,
        modelId: run.modelId,
      });
      ctx.activePermissionMode = effectiveMode;
      run.sdkPermissionMode = initMode;
      run.readOnly = readOnly;
      run.allowDangerouslySkipPermissions = false;
      run.basePolicyKey = baseKey;
      run.policyKey = key;
      ctx.emit({
        type: "notice",
        turnId: turn.id,
        notice: {
          kind: "permission_downgraded",
          requestedMode: "full_access",
          effectiveMode,
        },
      });
    }
    syncCatalogForQuery(ctx, run);
    ctx.markStarted(turn);
    return;
  }
  if (
    message.type === "system" &&
    ctx.compaction.consumeSystemMessage(
      message as ClaudeCompactionSystemMessage,
    )
  ) {
    ctx.markStarted(turn);
    return;
  }
  if (
    message.type === "system" &&
    ctx.subagents.consumeTaskSystemMessage(
      turn,
      message,
      turn.deferredResult !== null,
    )
  ) {
    if (
      message.subtype === "task_notification" &&
      (message.reason === "worker_restart" ||
        message.reason === "unfinished_at_resume") &&
      !ctx.subagents.hasActiveBackgroundSubagents()
    ) {
      return settleDeferredResult(ctx, run, turn);
    }
    return;
  }
  if (
    message.type === "system" &&
    message.subtype === "session_state_changed"
  ) {
    if (
      message.state === "idle" &&
      !ctx.subagents.hasActiveBackgroundSubagents()
    ) {
      return settleDeferredResult(ctx, run, turn);
    }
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
      ctx.emit({ type: "quotaWindowsUpdated", windows: quotaWindows });
    }
    return;
  }
  if (consumeSteerLifecycle(ctx, turn, message)) return;
  if (consumeStructuredMessage(ctx, turn, message)) return;
  if (message.type !== "result") return;
  return consumeResultMessage(ctx, run, turn, message);
}

// Consumes one query's message stream and finishes only the turn bound to this query run.
async function consume(ctx: BridgeSessionState, run: QueryRun) {
  const closedError = "Claude 会话在轮次结束前关闭。";
  let outcome: Outcome = {
    status: "failed",
    error: closedError,
    failure: { rawErrorCode: "process_exited", rawErrorMessage: closedError },
  };
  try {
    for await (const message of run.handle) {
      if (message.type === "system" && message.subtype === "commands_changed") {
        ctx.emit({
          type: "catalogUpdated",
          models: null,
          slashCommands: mapClaudeSlashCommands(message.commands ?? []),
        });
        continue;
      }
      const turn = ctx.active;
      if (!turn || turn.id !== run.boundTurnId || turn.stopping) continue;
      const result = consumeMessage(ctx, run, turn, message);
      if (result?.status === "failed") {
        outcome = result;
        run.abort.abort();
        break;
      }
      if (result) {
        const hadUndrainedSteers = rejectUndrainedSteers(ctx, turn);
        await ctx.subagents.settlePendingHydrations();
        if (ctx.active === turn && run.boundTurnId === turn.id) {
          ctx.finish(
            turn.stopping || ctx.closing ? { status: "interrupted" } : result,
            run.boundTurnId,
          );
          run.boundTurnId = undefined;
        }
        if (hadUndrainedSteers) {
          run.prompts.end();
          run.abort.abort();
          break;
        }
      }
    }
    if (
      run.boundTurnId !== undefined &&
      ctx.active?.id === run.boundTurnId &&
      !ctx.active.stopping &&
      !ctx.closing &&
      ctx.active.deferredResult !== null
    ) {
      const settled = settleDeferredResult(ctx, run, ctx.active);
      if (settled) {
        await ctx.subagents.settlePendingHydrations();
        outcome = settled;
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
    if (ctx.current === run) ctx.current = undefined;
    // Only settle the active turn when this exiting query actually owns it.
    if (run.boundTurnId !== undefined) {
      const boundId = run.boundTurnId;
      run.boundTurnId = undefined;
      if (ctx.active?.id === boundId) {
        rejectUndrainedSteers(ctx, ctx.active);
      }
      ctx.finish(
        ctx.active?.stopping || ctx.closing
          ? { status: "interrupted" }
          : outcome,
        boundId,
      );
    }
  }
}

// Reconciles an idle query against `policy`, hot-switching model and compatible permission modes
// under hard timeouts before falling back to closing and resuming.
export async function reconcileIdleQueryForPolicy(
  ctx: BridgeSessionState,
  policy: ClaudeQueryPolicy,
  signal?: AbortSignal,
): Promise<void> {
  const idle = ctx.current;
  if (!idle || idle.policyKey === policy.key) return;
  const canHotSwitchMode =
    idle.readOnly === policy.readOnly &&
    idle.effort === policy.effort &&
    (policy.sdkPermissionMode !== "bypassPermissions" ||
      idle.allowDangerouslySkipPermissions);
  if (idle.basePolicyKey === policy.baseKey || canHotSwitchMode) {
    try {
      if (idle.sdkPermissionMode !== policy.sdkPermissionMode) {
        if (typeof idle.handle.setPermissionMode !== "function") {
          await closeIdleQuery(ctx, idle, signal);
          return;
        }
        await awaitWithTimeout(
          idle.handle.setPermissionMode(policy.sdkPermissionMode),
          ctx.controlCallTimeoutMs,
          "Claude setPermissionMode timed out",
          signal,
        );
        idle.sdkPermissionMode = policy.sdkPermissionMode;
        idle.basePolicyKey = policy.baseKey;
      }
      if (idle.modelId !== policy.modelId) {
        await awaitWithTimeout(
          idle.handle.setModel(policy.modelId),
          ctx.controlCallTimeoutMs,
          "Claude setModel timed out",
          signal,
        );
        idle.modelId = policy.modelId;
      }
      idle.policyKey = policy.key;
      return;
    } catch {
      await closeIdleQuery(ctx, idle, signal);
      return;
    }
  }
  await closeIdleQuery(ctx, idle, signal);
}

// Opens a resumable SDK query configured with `policy` and registers it on `ctx`.
export function openQuery(
  ctx: BridgeSessionState,
  policy: ClaudeQueryPolicy,
): QueryRun {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const restrictedSettingsPath = resolveBridgeRestrictedSettingsPath(
    undefined,
    ctx.env,
  );
  const childEnv: Record<string, string | undefined> = {
    ...ctx.env,
    DISABLE_AUTOUPDATER: "1",
  };
  delete childEnv.PAMU_CLAUDE_MCP_SERVERS_JSON;
  const resolvedExecutable = requireClaudeExecutable(ctx.executable);
  const query = ctx.queryFn ?? sdkQuery;
  const handle = query({
    prompt: prompts as AsyncIterable<SDKUserMessage>,
    options: {
      abortController: abort,
      cwd: ctx.cwd,
      executable: "node",
      pathToClaudeCodeExecutable: resolvedExecutable,
      ...(ctx.nativeSession ? { resume: ctx.nativeSession } : {}),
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
      settingSources: ["user", "project", "local"],
      ...(restrictedSettingsPath ? { settings: restrictedSettingsPath } : {}),
      ...(ctx.mcpServers ? { mcpServers: ctx.mcpServers } : {}),
      persistSession: true,
      canUseTool: createCanUseTool(ctx),
      onElicitation: createOnElicitation(ctx),
      env: childEnv,
    },
  });
  const run: QueryRun = {
    policyKey: policy.key,
    basePolicyKey: policy.baseKey,
    sdkPermissionMode: policy.sdkPermissionMode,
    readOnly: policy.readOnly,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    effort: policy.effort,
    modelId: policy.modelId,
    boundTurnId: undefined,
    catalogSynced: false,
    previousModelUsage: new LRUCache({ max: MAX_TRACKED_MODELS_PER_QUERY }),
    prompts,
    abort,
    handle,
    done: Promise.resolve(),
  };
  ctx.current = run;
  run.done = consume(ctx, run);
  return run;
}

// Gracefully closes an idle query under a hard timeout so a stuck SDK generator cannot deadlock turns or shutdown.
export async function closeIdleQuery(
  ctx: BridgeSessionState,
  run: QueryRun,
  signal?: AbortSignal,
): Promise<void> {
  if (ctx.current === run) ctx.current = undefined;
  run.boundTurnId = undefined;
  run.prompts.end();
  run.abort.abort();
  await awaitWithTimeout(
    run.done,
    ctx.idleCloseTimeoutMs,
    "Claude idle query close timed out",
    signal,
  ).catch(() => {});
}
