/**
 * Resolves the active provider instance and execution settings used for stateless
 * AI Git text generation (commit messages and pull request drafts).
 */

import { threadProjectionStore } from "@/agent/projection";
import { useNavigationStore, useSettingsStore } from "@/state";

export interface ActiveGenerationProviderContext {
  instanceId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
}

// Resolves the best active provider instance/model context for stateless commit/PR AI generation.
export function resolveActiveGenerationProviderContext(): ActiveGenerationProviderContext {
  const activeThreadId = useNavigationStore.getState().activeThreadId;
  if (activeThreadId) {
    const thread =
      threadProjectionStore.getState().projections[activeThreadId]?.snapshot
        ?.thread;
    if (thread && !thread.instanceDeleted && thread.instanceId) {
      return {
        instanceId: thread.instanceId,
        modelId: thread.modelId ?? null,
        reasoningEffort: thread.reasoningEffort ?? null,
      };
    }
  }
  const settings = useSettingsStore.getState().settings;
  return {
    instanceId: settings.defaultProviderInstanceId ?? null,
    modelId: null,
    reasoningEffort: null,
  };
}
