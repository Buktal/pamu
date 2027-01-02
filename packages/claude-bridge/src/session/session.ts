// Instance-scoped Claude bridge session owning command dispatch, policy reconciliation,
// atomic turn activation, and deterministic shutdown without process-global mutable state.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderCommand as Command,
  PermissionMode,
} from "@pamu/contracts";
import { buildClaudeUserContent } from "@/attachments";
import type { BridgeControlCommand } from "@/commands";
import { type ClaudeQueryPolicy, resolveClaudeQueryPolicy } from "@/policy";
import { errorText } from "@/state";
import { buildClaudeCompactPrompt } from "@/turn/compaction";
import { createTurn } from "@/turn/turns";
import {
  type BridgeSessionState,
  type ClaudeBridgeDeps,
  createBridgeSessionState,
} from "./context";
import {
  awaitWithTimeout,
  closeIdleQuery,
  openQuery,
  reconcileIdleQueryForPolicy,
} from "./query";

// Emits a structured notice whenever local/enterprise policy downgrades bypass mode.
function emitPermissionDowngradeNotice(
  ctx: BridgeSessionState,
  turnId: string,
  requestedMode: PermissionMode,
  policy: ClaudeQueryPolicy,
) {
  if (!policy.downgradedFromBypass) return;
  ctx.emit({
    type: "notice",
    turnId,
    notice: {
      kind: "permission_downgraded",
      requestedMode,
      effectiveMode: policy.mode,
    },
  });
}

// Encapsulates one isolated Claude Code bridge session behind a narrow command/lifecycle interface.
export class ClaudeBridgeSession {
  private readonly state: BridgeSessionState;

  constructor(deps: ClaudeBridgeDeps) {
    this.state = createBridgeSessionState(deps);
  }

  // Returns whether `shutdown` or `close` has already been requested.
  isClosing(): boolean {
    return this.state.closing;
  }

  // Dispatches one validated wire-protocol command to this isolated session instance.
  async handleCommand(command: BridgeControlCommand): Promise<void> {
    const ctx = this.state;
    switch (command.type) {
      case "initSession":
        if (command.permissionMode !== undefined) {
          ctx.activePermissionMode = command.permissionMode;
        }
        if (command.modelId !== undefined) {
          ctx.activeModelId = command.modelId ?? null;
        }
        if (command.reasoningEffort !== undefined) {
          ctx.activeReasoningEffort = command.reasoningEffort ?? null;
        }
        ctx.mcpServers =
          command.mcpServers && Object.keys(command.mcpServers).length > 0
            ? command.mcpServers
            : undefined;
        break;
      case "start":
        await this.handleStartCommand(command);
        break;
      case "steer":
        await this.handleSteerCommand(command);
        break;
      case "compact":
        await this.handleCompactCommand(command);
        break;
      case "cancelSubagent":
        await awaitWithTimeout(
          ctx.subagents.cancelSubagent(command.nativeSubagentId),
          ctx.controlCallTimeoutMs,
          "Claude cancelSubagent timed out",
        ).catch(() => {
          // Cancellation is best-effort if the underlying task already settled or timed out.
        });
        break;
      case "respond":
        ctx.requests.get(command.requestId)?.(command.reply);
        break;
      case "interrupt":
        if (ctx.active?.id === command.turnId) {
          ctx.active.stopping = true;
          ctx.active.steersClosed = true;
          ctx.dismissRequests();
          ctx.current?.abort.abort();
        } else if (ctx.preparingTurnId === command.turnId) {
          ctx.preparingInterrupted = true;
          ctx.dismissRequests();
          ctx.preparingAbort?.abort();
        }
        break;
      case "shutdown":
        ctx.closing = true;
        ctx.dismissRequests();
        ctx.preparingAbort?.abort();
        ctx.current?.abort.abort();
        break;
    }
  }

  // Idempotently closes this session, dismissing pending interactions and bounding query teardown.
  async close(): Promise<void> {
    const ctx = this.state;
    ctx.closing = true;
    ctx.dismissRequests();
    ctx.preparingAbort?.abort();
    const run = ctx.current;
    if (run) {
      await closeIdleQuery(ctx, run);
    }
  }

  // Emits a structured busy/state-changed failure without interrupting the active turn.
  private rejectBusyCommand(
    turnId: string,
    message: string,
    isCompaction: boolean,
  ): void {
    const ctx = this.state;
    if (isCompaction) {
      ctx.emit({ type: "compactionFailed", turnId, message });
    }
    ctx.emit({
      type: "turnFinished",
      turnId,
      status: "failed",
      error: message,
      rawErrorCode: "internal_error",
      rawErrorMessage: message,
    });
  }

  // Serializes async prep behind `preparingTurnId` so concurrent commands fail fast and prep errors
  // never clobber an active turn.
  private async runTurnCommand(params: {
    turnId: string;
    isCompaction: boolean;
    busyMessage: string;
    stateChangedMessage: string;
    prepare: () => Promise<{
      requestedMode: PermissionMode;
      policy: ClaudeQueryPolicy;
      content: SDKUserMessage["message"]["content"];
      afterActivate?: (policy: ClaudeQueryPolicy) => void;
    }>;
  }): Promise<void> {
    const ctx = this.state;
    const { turnId, isCompaction } = params;
    if (ctx.active || ctx.preparingTurnId || ctx.closing) {
      this.rejectBusyCommand(turnId, params.busyMessage, isCompaction);
      return;
    }
    ctx.preparingTurnId = turnId;
    const prepAbort = new AbortController();
    ctx.preparingAbort = prepAbort;
    ctx.preparingInterrupted = false;
    try {
      const prepared = await params.prepare();
      if (ctx.preparingInterrupted || ctx.closing) {
        this.emitInterruptedDuringPrep(turnId);
        return;
      }
      await reconcileIdleQueryForPolicy(ctx, prepared.policy, prepAbort.signal);
      if (ctx.preparingInterrupted || ctx.closing) {
        this.emitInterruptedDuringPrep(turnId);
        return;
      }
      if (ctx.active || ctx.preparingTurnId !== turnId) {
        this.rejectBusyCommand(
          turnId,
          params.stateChangedMessage,
          isCompaction,
        );
        return;
      }
      ctx.active = createTurn(turnId, isCompaction);
      ctx.compaction.beginTurn(turnId, isCompaction);
      prepared.afterActivate?.(prepared.policy);
      emitPermissionDowngradeNotice(
        ctx,
        turnId,
        prepared.requestedMode,
        prepared.policy,
      );
      const run = ctx.current ?? openQuery(ctx, prepared.policy);
      run.boundTurnId = turnId;
      run.prompts.write({
        type: "user",
        message: { role: "user", content: prepared.content },
        parent_tool_use_id: null,
        session_id: ctx.nativeSession ?? "",
      } satisfies SDKUserMessage);
    } catch (error) {
      if (ctx.preparingInterrupted || ctx.closing) {
        this.emitInterruptedDuringPrep(turnId);
        return;
      }
      const message = errorText(error);
      if (ctx.active?.id === turnId) {
        if (isCompaction) {
          ctx.compaction.finishManualTurnFailure(message);
        }
        ctx.finish(
          {
            status: "failed",
            error: message,
            failure: { rawErrorMessage: message },
          },
          turnId,
        );
      } else {
        this.rejectBusyCommand(turnId, message, isCompaction);
      }
    } finally {
      if (ctx.preparingTurnId === turnId) {
        ctx.preparingTurnId = null;
        ctx.preparingAbort = null;
        ctx.preparingInterrupted = false;
      }
    }
  }

  // Emits a clean `interrupted` completion when `interrupt` or `shutdown` cancels turn prep.
  private emitInterruptedDuringPrep(turnId: string): void {
    this.state.emit({
      type: "turnFinished",
      turnId,
      status: "interrupted",
      error: null,
      rawErrorCode: null,
      rawErrorMessage: null,
    });
  }

  // Dispatches one native `/compact` command after reconciling the idle query against active policy.
  private async handleCompactCommand(
    command: Extract<Command, { type: "compact" }>,
  ): Promise<void> {
    const ctx = this.state;
    await this.runTurnCommand({
      turnId: command.turnId,
      isCompaction: true,
      busyMessage: "Claude 正在处理另一轮请求，无法并发压缩上下文。",
      stateChangedMessage: "Claude 会话状态已变更，无法启动上下文压缩。",
      prepare: async () => {
        const compactPrompt = buildClaudeCompactPrompt(
          command.customInstructions,
        );
        const requestedMode = ctx.activePermissionMode;
        const policy = await resolveClaudeQueryPolicy(
          {
            prompt: compactPrompt,
            permissionMode: requestedMode,
            modelId: ctx.activeModelId,
            reasoningEffort: ctx.activeReasoningEffort,
            attachments: [],
            references: [],
            skills: [],
            handoffContext: null,
          },
          ctx.cwd,
          ctx.env,
        );
        return {
          requestedMode,
          policy,
          content: compactPrompt,
          afterActivate: (activePolicy) => {
            ctx.activePermissionMode = activePolicy.mode;
          },
        };
      },
    });
  }

  // Prepares policy and attachments before activating the turn so exiting idle queries cannot kill Turn N+1.
  private async handleStartCommand(
    command: Extract<Command, { type: "start" }>,
  ): Promise<void> {
    const ctx = this.state;
    await this.runTurnCommand({
      turnId: command.turnId,
      isCompaction: false,
      busyMessage: "Claude 正在处理另一轮请求。",
      stateChangedMessage: "Claude 会话状态已变更，无法发送本轮请求。",
      prepare: async () => {
        const policy = await resolveClaudeQueryPolicy(
          command.input,
          ctx.cwd,
          ctx.env,
        );
        const content = await buildClaudeUserContent(
          command.input,
          ctx.pdfBudget,
        );
        return {
          requestedMode: command.input.permissionMode,
          policy,
          content,
          afterActivate: (activePolicy) => {
            ctx.activePermissionMode = activePolicy.mode;
            ctx.activeModelId = command.input.modelId ?? null;
            ctx.activeReasoningEffort = command.input.reasoningEffort ?? null;
          },
        };
      },
    });
  }

  // Injects mid-turn guidance into the active Claude SDK input stream without interrupting the turn.
  private async handleSteerCommand(
    command: Extract<Command, { type: "steer" }>,
  ): Promise<void> {
    const ctx = this.state;
    const reject = (reason: string) => {
      ctx.emit({
        type: "steerRejected",
        turnId: command.turnId,
        steerId: command.steerId,
        reason,
      });
    };
    const turn = ctx.active;
    const run = ctx.current;
    if (
      ctx.closing ||
      !turn ||
      !run ||
      turn.id !== command.turnId ||
      run.boundTurnId !== command.turnId ||
      turn.stopping ||
      turn.steersClosed ||
      turn.isCompaction
    ) {
      reject("Active Claude turn is not steerable");
      return;
    }
    if (
      command.input.skills.length > 0 ||
      command.input.prompt.trimStart().startsWith("/")
    ) {
      reject("Slash commands and skills cannot steer an active turn");
      return;
    }
    try {
      const content = await buildClaudeUserContent(
        command.input,
        ctx.pdfBudget,
      );
      if (
        ctx.closing ||
        ctx.active !== turn ||
        ctx.current !== run ||
        turn.stopping ||
        turn.steersClosed
      ) {
        reject("Active Claude turn ended before steer was written");
        return;
      }
      turn.pendingSteers.add(command.steerId);
      turn.steeringInFlight = true;
      run.prompts.write({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        session_id: ctx.nativeSession ?? "",
        priority: "next",
        uuid: command.steerId as SDKUserMessage["uuid"],
        client_composed: true,
      } as SDKUserMessage);
      ctx.emit({
        type: "steerAccepted",
        turnId: command.turnId,
        steerId: command.steerId,
      });
    } catch (error) {
      turn.pendingSteers.delete(command.steerId);
      if (turn.pendingSteers.size === 0) {
        turn.steeringInFlight = false;
      }
      reject(errorText(error));
    }
  }
}
