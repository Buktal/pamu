// Process-wide shared state: event emission, interaction request bookkeeping, argv conventions, and session binding.
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type {
  InteractionReply,
  PermissionMode,
  ProviderEvent,
} from "@pamu/contracts";
import type { ClaudePdfSessionBudget } from "./attachments";
import { ClaudeCompactionTracker } from "./compaction";
import { PlanTracker } from "./plan";
import type { QueryRun } from "./query";
import { ClaudeSubagentTracker } from "./subagents";
import type { Turn } from "./turns";

// argv: [2] is the Claude executable path, [3] the bound native session ID (empty on the first turn).
export const executable = process.argv[2];
let nativeSession = process.argv[3];

// Writes one provider event to stdout as a JSON line.
export function emit(event: ProviderEvent) {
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
