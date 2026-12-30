/**
 * Pure bidirectional conversion and pre-save validation helpers adapting `HomeHeaderControls`
 * and `ComposerTray` for scheduled task prompt editing inside `features/shell/schedules/`.
 */

import type {
  DesktopSettings,
  ModelInfo,
  PermissionMode,
  ProviderCapabilities,
  ProviderCatalogSnapshot,
  ProviderInstanceConfig,
  ScheduledTaskWorktreeConfig,
  Workspace,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { buildInstanceProviderSettings } from "@/features/providers/providerDescriptorUi";
import type { SchedulePromptComposerValue } from "@/features/schedules";
import { annotateReferencesBeforeSubmit } from "@/features/threads/composer-editor/annotateReferencesBeforeSubmit";
import {
  type HomeWorktreeSelection,
  validateWorktreeCustomBranchName,
} from "@/features/workspace/worktree-creation";
import {
  providerCatalogQueryKey,
  resolveWorkspaceExecutionPreset,
} from "@/state";

export interface ScheduleProviderInstanceEntry {
  instance: ProviderInstanceConfig;
  capabilities: Pick<ProviderCapabilities, "modelCatalog">;
}

// Reads any cached provider model catalog for a workspace, falling back to the unscoped cache.
export function resolveCachedProviderModels(
  queryClient: QueryClient,
  instance: ProviderInstanceConfig | undefined,
  workspacePath: string | null,
): readonly ModelInfo[] | undefined {
  if (!instance) return undefined;
  const launchSpec = buildInstanceProviderSettings(instance);
  const scoped = queryClient.getQueryData<ProviderCatalogSnapshot>(
    providerCatalogQueryKey(launchSpec, workspacePath),
  );
  if (scoped && scoped.models.length > 0) {
    return scoped.models;
  }
  if (workspacePath !== null) {
    const unscoped = queryClient.getQueryData<ProviderCatalogSnapshot>(
      providerCatalogQueryKey(launchSpec, null),
    );
    if (unscoped && unscoped.models.length > 0) {
      return unscoped.models;
    }
  }
  return undefined;
}

// Resolves workspace execution defaults for scheduled task creation, falling back cleanly if a saved model is unavailable.
export function resolveScheduleWorkspaceDefaults(params: {
  workspace: Workspace | null;
  fallbackInstance: ScheduleProviderInstanceEntry;
  enabledInstances: readonly ScheduleProviderInstanceEntry[];
  settings: DesktopSettings;
  queryClient: QueryClient;
  targetInstanceId?: string | null;
}): {
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
} {
  const {
    workspace,
    fallbackInstance,
    enabledInstances,
    settings,
    queryClient,
    targetInstanceId,
  } = params;
  const enabledInstanceIds = new Set(
    enabledInstances.map((entry) => entry.instance.id),
  );
  const preferredInstanceId = workspace?.defaultInstanceId ?? null;
  const baselineInstanceId =
    preferredInstanceId && enabledInstanceIds.has(preferredInstanceId)
      ? preferredInstanceId
      : fallbackInstance.instance.id;
  const resolvedInstanceId =
    targetInstanceId && enabledInstanceIds.has(targetInstanceId)
      ? targetInstanceId
      : baselineInstanceId;
  const resolvedEntry =
    enabledInstances.find(
      (entry) => entry.instance.id === resolvedInstanceId,
    ) ?? fallbackInstance;
  const launchSpec = buildInstanceProviderSettings(resolvedEntry.instance);
  const hasCustomModels =
    (launchSpec.providerConfig?.customModels.length ?? 0) > 0;
  const modelCatalogDisabled =
    !resolvedEntry.capabilities.modelCatalog && !hasCustomModels;
  const availableModels = resolveCachedProviderModels(
    queryClient,
    resolvedEntry.instance,
    workspace?.path ?? null,
  );
  const preset = resolveWorkspaceExecutionPreset({
    workspace,
    fallbackInstanceId: fallbackInstance.instance.id,
    enabledInstanceIds,
    targetInstanceId,
    settings,
    availableModels,
  });
  if (modelCatalogDisabled) {
    return {
      ...preset,
      modelId: null,
      reasoningEffort: null,
    };
  }
  return preset;
}

// Applies a workspace change to the schedule prompt composer, loading workspace defaults during creation and preserving saved task settings when editing.
export function applyScheduleWorkspaceSwitch(params: {
  value: SchedulePromptComposerValue;
  isEditing: boolean;
  workspaceId: string;
  workspaces: readonly Workspace[];
  fallbackInstance: ScheduleProviderInstanceEntry;
  enabledInstances: readonly ScheduleProviderInstanceEntry[];
  settings: DesktopSettings;
  queryClient: QueryClient;
}): SchedulePromptComposerValue {
  const {
    value,
    isEditing,
    workspaceId,
    workspaces,
    fallbackInstance,
    enabledInstances,
    settings,
    queryClient,
  } = params;
  if (isEditing) {
    return {
      ...value,
      workspaceId,
      worktreeConfig: { mode: "workspace_root" },
    };
  }
  const targetWs = workspaces.find((ws) => ws.id === workspaceId) ?? null;
  const preset = resolveScheduleWorkspaceDefaults({
    workspace: targetWs,
    fallbackInstance,
    enabledInstances,
    settings,
    queryClient,
  });
  return {
    ...value,
    workspaceId,
    worktreeConfig: { mode: "workspace_root" },
    instanceId: preset.instanceId,
    permissionMode: preset.permissionMode,
    modelId: preset.modelId,
    reasoningEffort: preset.reasoningEffort,
  };
}

// Converts persisted `ScheduledTaskWorktreeConfig` into `HomeHeaderControls` selection state.
export function worktreeConfigToSelection(
  config: ScheduledTaskWorktreeConfig,
): HomeWorktreeSelection {
  if (config.mode === "existing_worktree") {
    return {
      enabled: true,
      mode: "existing",
      worktreePath: config.worktreePath,
    };
  }
  if (config.mode === "new_worktree") {
    return {
      enabled: true,
      mode: "new",
      startRef: config.startRef,
      branchName: config.branchName ?? "",
    };
  }
  return { enabled: false };
}

// Converts `HomeHeaderControls` selection state into persisted `ScheduledTaskWorktreeConfig`.
export function selectionToWorktreeConfig(
  selection: HomeWorktreeSelection,
): ScheduledTaskWorktreeConfig {
  if (!selection.enabled) {
    return { mode: "workspace_root" };
  }
  if (selection.mode === "existing") {
    if (!selection.worktreePath) {
      return { mode: "workspace_root" };
    }
    return {
      mode: "existing_worktree",
      worktreePath: selection.worktreePath,
    };
  }
  const trimmed = selection.branchName.trim();
  return {
    mode: "new_worktree",
    startRef: selection.startRef,
    branchName: trimmed.length > 0 ? trimmed : null,
  };
}

// Validates optional custom branch names and structured `@` references before saving a task.
export async function validateScheduleComposerDraft(params: {
  value: SchedulePromptComposerValue;
  applyValidations?: (
    validations: readonly import("@pamu/contracts").WorkspaceReferenceValidation[],
  ) => number;
  t: TFunction;
}): Promise<string | null> {
  const { value, applyValidations, t } = params;
  if (value.worktreeConfig.mode === "new_worktree") {
    const branchCheck = validateWorktreeCustomBranchName(
      value.worktreeConfig.branchName ?? "",
    );
    if (!branchCheck.ok) {
      return branchCheck.reason === "reserved"
        ? t("worktreeFlow.customBranchReserved")
        : branchCheck.reason === "too_long"
          ? t("worktreeFlow.customBranchTooLong")
          : t("worktreeFlow.customBranchInvalidChars");
    }
  }

  const references = value.richDraft?.references ?? [];
  if (references.length > 0 && value.workspaceId) {
    const worktreePath =
      value.worktreeConfig.mode === "existing_worktree"
        ? value.worktreeConfig.worktreePath
        : null;
    await annotateReferencesBeforeSubmit({
      workspaceId: value.workspaceId,
      worktreePath,
      references,
      applyValidations: applyValidations ?? (() => 0),
    });
  }
  return null;
}
