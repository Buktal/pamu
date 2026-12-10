/** Complete runtime exit summaries for transport and lifecycle acceptance tests. */
import type { RuntimeExitSummary } from "@pamu/contracts";

// Builds the current complete exit contract with explicit active-work overrides.
export function createExitSummary(
  overrides: Partial<RuntimeExitSummary> = {},
): RuntimeExitSummary {
  return {
    shuttingDown: false,
    activeTurns: [],
    pendingInteractions: [],
    activeWorktreeCreations: [],
    activeCheckpointRestores: [],
    activeGitDeliveries: [],
    activeCompactions: [],
    activeMcpServers: 0,
    activeTerminals: [],
    activeLocalGitWrites: [],
    activeMcpToolCalls: [],
    activeInstallerTasks: [],
    ...overrides,
  };
}
