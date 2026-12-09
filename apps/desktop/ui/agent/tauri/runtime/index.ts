/**
 * Runtime command shard composer of the Tauri desktop adapter.
 * Assembles the per-responsibility Runtime command shards into one `AgentTransport` bound to the same
 * injectable `TauriBridge`, so each command family keeps its names and payload shapes in exactly one
 * module while the UI binds a single adapter.
 */
import type { AgentTransport } from "../../transport";
import type { TauriBridge } from "../bridge";
import { createAttachmentCommands } from "./attachmentCommands";
import { createCheckpointCommands } from "./checkpointCommands";
import { createRuntimeExtensionsCommands } from "./extensionsCommands";
import { createGitCommands } from "./gitCommands";
import { createProviderCommands } from "./providerCommands";
import { createPullRequestCommands } from "./pullRequestCommands";
import { createSessionOpsCommands } from "./sessionOpsCommands";
import {
  createTerminalCommands,
  type TerminalCommandsOptions,
} from "./terminalCommands";
import { createThreadCommands } from "./threadCommands";
import { createTurnCommands } from "./turnCommands";
import { createRuntimeUsageCommands } from "./usageCommands";
import { createWorkspaceFileCommands } from "./workspaceFileCommands";
import { createWorktreeCommands } from "./worktreeCommands";

/** Optional knobs for the Runtime command shards (deterministic ack timers in tests). */
export type AgentCommandsOptions = TerminalCommandsOptions;
export type { TerminalAckTimerDriver } from "./terminalAckBatcher";

// Composes every Runtime command shard into one `AgentTransport` bound to `bridge`.
export function createAgentCommands(
  bridge: TauriBridge,
  options: AgentCommandsOptions = {},
): AgentTransport {
  return {
    ...createProviderCommands(bridge),
    ...createWorkspaceFileCommands(bridge),
    ...createThreadCommands(bridge),
    ...createTurnCommands(bridge),
    ...createAttachmentCommands(bridge),
    ...createSessionOpsCommands(bridge),
    ...createRuntimeExtensionsCommands(bridge),
    ...createRuntimeUsageCommands(bridge),
    ...createGitCommands(bridge),
    ...createPullRequestCommands(bridge),
    ...createWorktreeCommands(bridge),
    ...createCheckpointCommands(bridge),
    ...createTerminalCommands(bridge, options),
  };
}
