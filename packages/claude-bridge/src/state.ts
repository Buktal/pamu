// Process-wide shared state: event emission, interaction request bookkeeping, argv conventions, and session binding.
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionReply,
  PermissionMode,
  ProviderEvent,
  SubagentItemKind,
  ToolCallStatus,
} from "@pamu/contracts";
import { ClaudeCompactionTracker } from "@/turn/compaction";
import { PlanTracker } from "@/turn/plan";
import type { Turn } from "@/turn/turns";
import type { ClaudePdfSessionBudget } from "./attachments";
import type { QueryRun } from "./query";
import { ClaudeSubagentTracker } from "./subagents";

/** Raw failure fields forwarded verbatim to the Rust Claude adapter for single-source classification. */
export type BridgeRawFailure = {
  rawErrorCode?: string | null;
  rawErrorMessage: string;
  rawErrorDetail?: string | null;
  resetAtMs?: number | null;
  retryAfterMs?: number | null;
};

/** Wire event emitted by the Claude bridge to Rust, passing raw tool and error payloads verbatim. */
export type BridgeEvent =
  | Exclude<
      ProviderEvent,
      | { type: "toolCallStarted" }
      | { type: "toolCallUpdated" }
      | { type: "toolCallCompleted" }
      | { type: "subagentItemDelta" }
      | { type: "turnFinished" }
    >
  | {
      type: "toolCallStarted";
      turnId: string;
      callId: string;
      rawToolName: string;
      rawInput: Record<string, unknown> | null;
    }
  | {
      type: "toolCallUpdated";
      turnId: string;
      callId: string;
      rawToolName: string | null;
      rawInput: Record<string, unknown> | null;
      title: string | null;
      status: ToolCallStatus | null;
    }
  | {
      type: "toolCallCompleted";
      turnId: string;
      callId: string;
      rawToolName: string;
      isError: boolean;
      resultText: string;
      toolUseResult: unknown;
    }
  | {
      type: "subagentItemDelta";
      turnId: string;
      delta: {
        nativeSubagentId: string;
        itemId: string;
        kind: SubagentItemKind;
        title: string | null;
        rawToolName: string | null;
        rawInput: Record<string, unknown> | null;
        status: ToolCallStatus | null;
        textDelta: string | null;
        inputPreview: string | null;
        outputDelta: string | null;
        error: string | null;
        completed: boolean;
      };
    }
  | {
      type: "turnFinished";
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      error: string | null;
      rawErrorCode?: string | null;
      rawErrorMessage?: string | null;
      rawErrorDetail?: string | null;
      resetAtMs?: number | null;
      retryAfterMs?: number | null;
    };

// argv: [2] is the Claude executable path, [3] the bound native session ID (empty on the first turn).
export const executable = process.argv[2];
let nativeSession = process.argv[3];

// Validates that an explicit user-installed Claude CLI executable path was supplied (never falls back to bundled optional binaries).
export function requireClaudeExecutable(rawPath: string | undefined): string {
  const trimmed = rawPath?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error(
      "Missing explicit Claude executable path: refusing to fall back to bundled SDK binaries",
    );
  }
  return trimmed;
}

// Writes one bridge wire event to stdout as a JSON line.
export function emit(event: BridgeEvent) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export const runtime = {
  active: undefined as Turn | undefined,
  activePermissionMode: "read_only" as PermissionMode,
  activeModelId: null as string | null,
  activeReasoningEffort: null as string | null,
  current: undefined as QueryRun | undefined,
  closing: false,
  plan: new PlanTracker(),
  compaction: new ClaudeCompactionTracker(emit),
  subagents: new ClaudeSubagentTracker(),
  mcpServers: undefined as Record<string, McpServerConfig> | undefined,
  pdfBudget: { usedBytes: 0, usedPages: 0 } as ClaudePdfSessionBudget,
};

// The bound native session ID; undefined before the first turn.
export function session(): string | undefined {
  return nativeSession;
}

// Adopts the native session ID returned by Claude for later resumption.
export function bindSession(id: string) {
  nativeSession = id;
}

export const requests = new Map<string, (reply: InteractionReply) => void>();

// Settles all pending interaction requests as dismissed.
export function dismissRequests() {
  for (const respond of requests.values()) {
    respond({ type: "dismiss" });
  }
}

// Narrows an unknown thrown value to a message string.
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
