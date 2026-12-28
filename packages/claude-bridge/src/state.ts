// Pure wire-protocol event types, capacity constants, and stateless error/executable guards.
// Mirrors `BridgeEvent` and raw failure payloads in `core/adapters/claude/src/bridge_events.rs`.
import type {
  ProviderEvent,
  SubagentItemKind,
  ToolCallStatus,
} from "@pamu/contracts";

/**
 * Upper bound on concurrent pending interactive approval/question requests per bridge session.
 * Mirrors `MAX_PENDING_INTERACTION_REQUESTS` in `core/adapters/support/src/turn/tracks.rs`.
 */
export const MAX_PENDING_INTERACTION_REQUESTS = 64;

/** Upper bound on per-model cumulative usage snapshots retained per active Claude SDK query. */
export const MAX_TRACKED_MODELS_PER_QUERY = 32;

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

// Validates that an explicit user-installed Claude CLI executable path was supplied.
export function requireClaudeExecutable(rawPath: string | undefined): string {
  const trimmed = rawPath?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error(
      "Missing explicit Claude executable path: refusing to fall back to bundled SDK binaries",
    );
  }
  return trimmed;
}

// Formats an unknown caught error into a single non-empty diagnostic message.
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
