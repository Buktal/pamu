// Instance-scoped mutable runtime state owned exclusively by one `ClaudeBridgeSession`.
import type {
  getSubagentMessages,
  McpServerConfig,
  Query,
  query,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { InteractionReply, PermissionMode } from "@pamu/contracts";
import type { ClaudePdfSessionBudget } from "@/attachments";
import type { BridgeEvent } from "@/state";
import { ClaudeSubagentTracker } from "@/subagents";
import { ClaudeCompactionTracker } from "@/turn/compaction";
import { PlanTracker } from "@/turn/plan";
import type { Outcome, Turn } from "@/turn/turns";
import {
  CONTROL_CALL_TIMEOUT_MS,
  IDLE_CLOSE_TIMEOUT_MS,
  type QueryRun,
} from "./query";

/** Narrow structural subset of the Claude SDK `Query` handle consumed by `ClaudeBridgeSession`. */
export type ClaudeQueryLike = AsyncIterable<SDKMessage> &
  Pick<Query, "setModel" | "supportedModels" | "supportedCommands"> &
  Partial<Pick<Query, "stopTask" | "setPermissionMode">>;

/** Injectable factory signature matching `@anthropic-ai/claude-agent-sdk`'s `query`. */
export type ClaudeQueryFn = (
  params: Parameters<typeof query>[0],
) => ClaudeQueryLike;

/** Injectable external dependencies forming the test seam for `ClaudeBridgeSession`. */
export interface ClaudeBridgeDeps {
  executable: string | undefined;
  initialSessionId?: string | undefined;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  emit: (event: BridgeEvent) => void;
  queryFn?: ClaudeQueryFn;
  getSubagentMessagesFn?: typeof getSubagentMessages;
  controlCallTimeoutMs?: number;
  idleCloseTimeoutMs?: number;
}

/** Internal mutable container wired across one bridge session's query, turn, and subagent helpers. */
export interface BridgeSessionState {
  readonly executable: string | undefined;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly emit: (event: BridgeEvent) => void;
  readonly queryFn: ClaudeQueryFn | undefined;
  readonly getSubagentMessagesFn: typeof getSubagentMessages | undefined;
  readonly controlCallTimeoutMs: number;
  readonly idleCloseTimeoutMs: number;
  readonly plan: PlanTracker;
  readonly compaction: ClaudeCompactionTracker;
  readonly subagents: ClaudeSubagentTracker;
  readonly pdfBudget: ClaudePdfSessionBudget;
  readonly requests: Map<string, (reply: InteractionReply) => void>;
  nativeSession: string | undefined;
  preparingTurnId: string | null;
  preparingAbort: AbortController | null;
  preparingInterrupted: boolean;
  active: Turn | undefined;
  activePermissionMode: PermissionMode;
  activeModelId: string | null;
  activeReasoningEffort: string | null;
  current: QueryRun | undefined;
  closing: boolean;
  mcpServers: Record<string, McpServerConfig> | undefined;
  dismissRequests: () => void;
  markStarted: (turn: Turn) => void;
  writeText: (turn: Turn, text: string) => void;
  finish: (outcome: Outcome, expectedTurnId?: string) => void;
}

// Constructs an isolated session state container with zero module-global mutable references.
export function createBridgeSessionState(
  deps: ClaudeBridgeDeps,
): BridgeSessionState {
  const requests = new Map<string, (reply: InteractionReply) => void>();

  const dismissRequests = () => {
    for (const respond of requests.values()) {
      respond({ type: "dismiss" });
    }
  };

  const markStarted = (turn: Turn) => {
    if (!turn.started) {
      turn.started = true;
      deps.emit({ type: "turnStarted", turnId: turn.id });
    }
  };

  const writeText = (turn: Turn, text: string) => {
    if (!text) return;
    markStarted(turn);
    turn.writing = true;
    if (turn.isCompaction) {
      state.compaction.appendManualSummary(text);
      return;
    }
    const output =
      turn.needsTextSeparator && !text.startsWith("\n") ? `\n\n${text}` : text;
    turn.needsTextSeparator = false;
    turn.hasEmittedText = true;
    deps.emit({ type: "textDelta", turnId: turn.id, text: output });
  };

  const finish = (outcome: Outcome, expectedTurnId?: string) => {
    const turn = state.active;
    if (!turn) return;
    if (expectedTurnId !== undefined && turn.id !== expectedTurnId) return;
    state.active = undefined;
    state.compaction.clearTurn();
    state.subagents.clearTurn();
    dismissRequests();
    const rawFailure = outcome.status === "failed" ? outcome.failure : null;
    deps.emit({
      type: "turnFinished",
      turnId: turn.id,
      status: outcome.status,
      error: outcome.error ?? null,
      rawErrorCode: rawFailure?.rawErrorCode ?? null,
      rawErrorMessage: rawFailure?.rawErrorMessage ?? outcome.error ?? null,
      rawErrorDetail: rawFailure?.rawErrorDetail ?? null,
      resetAtMs: rawFailure?.resetAtMs ?? null,
      retryAfterMs: rawFailure?.retryAfterMs ?? null,
    });
  };

  const subagents = new ClaudeSubagentTracker({
    emit: deps.emit,
    markStarted,
    getSessionId: () => state.nativeSession,
    getCwd: () => state.cwd,
    getSubagentMessagesFn: deps.getSubagentMessagesFn,
    getActiveHandle: (): Pick<Query, "stopTask"> | undefined =>
      state.current?.handle.stopTask
        ? { stopTask: state.current.handle.stopTask.bind(state.current.handle) }
        : undefined,
  });

  const state: BridgeSessionState = {
    executable: deps.executable,
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    emit: deps.emit,
    queryFn: deps.queryFn,
    getSubagentMessagesFn: deps.getSubagentMessagesFn,
    controlCallTimeoutMs: deps.controlCallTimeoutMs ?? CONTROL_CALL_TIMEOUT_MS,
    idleCloseTimeoutMs: deps.idleCloseTimeoutMs ?? IDLE_CLOSE_TIMEOUT_MS,
    plan: new PlanTracker(),
    compaction: new ClaudeCompactionTracker(deps.emit),
    subagents,
    pdfBudget: { usedBytes: 0, usedPages: 0 },
    requests,
    nativeSession: deps.initialSessionId,
    preparingTurnId: null,
    preparingAbort: null,
    preparingInterrupted: false,
    active: undefined,
    activePermissionMode: "ask",
    activeModelId: null,
    activeReasoningEffort: null,
    current: undefined,
    closing: false,
    mcpServers: undefined,
    dismissRequests,
    markStarted,
    writeText,
    finish,
  };
  return state;
}
