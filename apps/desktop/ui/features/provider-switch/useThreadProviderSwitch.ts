/**
 * React hook coordinating same-thread provider switching for `ThreadView`:
 * maps enabled `ProviderInstanceConfig` entries into `ModelPickerPopover` switch options,
 * resolves effective composer provider/model overrides during a staged switch, handles deleted-instance
 * rescue CTA entry, and commits switches atomically (with active-subagent confirmation) before `sendTurn`.
 */

import type { ProviderSettings, Thread } from "@pamu/contracts";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
  ProviderInstanceSwitchControl,
  ProviderInstanceSwitchOption,
} from "@/features/composer";
import {
  buildInstanceProviderSettings,
  resolveAccentDotClass,
} from "@/features/providers";
import { useSettingsStore } from "@/state";
import {
  type PendingProviderSwitchDraft,
  useProviderSwitchStore,
} from "./providerSwitchStore";

export interface UseThreadProviderSwitchParams {
  thread: Thread;
  isArchived: boolean;
  isInstanceDeleted: boolean;
  switchBlockedByActivity: boolean;
}

export interface ThreadProviderSwitchBinding {
  draft: PendingProviderSwitchDraft | null;
  effectiveInstanceId: string;
  effectiveProviderSettings: ProviderSettings;
  effectiveProviderLabel: string;
  effectiveModelId: string | null;
  effectiveReasoningEffort: string | null;
  providerSwitcher: ProviderInstanceSwitchControl | undefined;
  canStartRepairSwitch: boolean;
  startRepairSwitch: () => void;
  handleToggleCarryContext: (carry: boolean) => void;
  handleUndoSwitch: () => void;
  handleExecutionSettingsOverride: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => boolean;
  runWithCommittedSwitch: (
    sendAction: () => Promise<void>,
    options?: { forceCancelSubagents?: boolean },
  ) => Promise<void>;
  dismissSubagentConfirm: () => void;
}

// Coordinates staged cross-provider switching, deleted-instance rescue, and atomic pre-send commit.
export function useThreadProviderSwitch({
  thread,
  isArchived,
  isInstanceDeleted,
  switchBlockedByActivity,
}: UseThreadProviderSwitchParams): ThreadProviderSwitchBinding {
  const { t } = useTranslation();
  const providerInstancesRecord = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const draft = useProviderSwitchStore(
    (state) => state.draftsByThread[thread.id] ?? null,
  );
  const startSwitch = useProviderSwitchStore((state) => state.startSwitch);
  const setCarryContext = useProviderSwitchStore(
    (state) => state.setCarryContext,
  );
  const setTargetExecutionSettings = useProviderSwitchStore(
    (state) => state.setTargetExecutionSettings,
  );
  const setSubagentConfirmOpen = useProviderSwitchStore(
    (state) => state.setSubagentConfirmOpen,
  );
  const cancelSwitch = useProviderSwitchStore((state) => state.cancelSwitch);
  const commitSwitch = useProviderSwitchStore((state) => state.commitSwitch);

  const enabledInstances = useMemo(
    () =>
      Object.values(providerInstancesRecord).filter(
        (instance) => instance.enabled,
      ),
    [providerInstancesRecord],
  );

  const switchOptions = useMemo<ProviderInstanceSwitchOption[]>(
    () =>
      enabledInstances.map((instance) => ({
        instanceId: instance.id,
        displayName: instance.displayName,
        provider: instance.driver,
        dotClass: resolveAccentDotClass(instance.accentColor),
        defaultModelId: instance.lastModelId,
      })),
    [enabledInstances],
  );

  const currentInstanceId = thread.instanceId ?? thread.provider.provider;
  const effectiveInstanceId = draft?.targetInstanceId ?? currentInstanceId;

  const targetConfig = draft
    ? (providerInstancesRecord[draft.targetInstanceId] ?? null)
    : null;
  const effectiveProviderSettings = useMemo(() => {
    if (!draft) return thread.provider;
    if (targetConfig) {
      return buildInstanceProviderSettings(targetConfig);
    }
    return {
      provider: draft.targetProvider,
      instanceId: draft.targetInstanceId,
      executablePath: null,
      serverUrl: null,
      driverConfig: null,
    };
  }, [draft, targetConfig, thread.provider]);

  const effectiveProviderLabel =
    draft?.targetDisplayName ??
    thread.instanceDisplayName?.trim() ??
    thread.provider.provider;
  const effectiveModelId = draft ? draft.targetModelId : thread.modelId;
  const effectiveReasoningEffort = draft
    ? draft.targetReasoningEffort
    : thread.reasoningEffort;

  // Stages or clears a switch draft when the user picks an instance in `ModelPickerPopover`.
  const handleSelectInstance = useCallback(
    (option: ProviderInstanceSwitchOption) => {
      if (option.instanceId === currentInstanceId && !isInstanceDeleted) {
        cancelSwitch(thread.id);
        return;
      }
      void startSwitch(
        thread.id,
        {
          instanceId: option.instanceId,
          displayName: option.displayName,
          provider: option.provider,
          defaultModelId: option.defaultModelId ?? null,
        },
        { isRepairMode: isInstanceDeleted },
      );
    },
    [
      cancelSwitch,
      currentInstanceId,
      isInstanceDeleted,
      startSwitch,
      thread.id,
    ],
  );

  const providerSwitcher = useMemo<
    ProviderInstanceSwitchControl | undefined
  >(() => {
    if (isArchived || switchOptions.length === 0) return undefined;
    return {
      currentInstanceId: effectiveInstanceId,
      options: switchOptions,
      disabled: switchBlockedByActivity,
      disabledReason: switchBlockedByActivity
        ? t("providerSwitch.switchBlockedActiveTurn")
        : null,
      onSelectInstance: handleSelectInstance,
    };
  }, [
    effectiveInstanceId,
    handleSelectInstance,
    isArchived,
    switchBlockedByActivity,
    switchOptions,
    t,
  ]);

  // Starts rescue mode for a deleted-instance thread targeting the first enabled provider instance.
  const startRepairSwitch = useCallback(() => {
    const candidate = switchOptions[0];
    if (!candidate) return;
    void startSwitch(
      thread.id,
      {
        instanceId: candidate.instanceId,
        displayName: candidate.displayName,
        provider: candidate.provider,
        defaultModelId: candidate.defaultModelId ?? null,
      },
      { isRepairMode: true },
    );
  }, [startSwitch, switchOptions, thread.id]);

  // Redirects model/effort selections to the staged draft while a provider switch is pending.
  const handleExecutionSettingsOverride = useCallback(
    (next: { modelId: string | null; reasoningEffort: string | null }) => {
      if (!draft) return false;
      setTargetExecutionSettings(thread.id, next);
      return true;
    },
    [draft, setTargetExecutionSettings, thread.id],
  );

  // Commits any pending provider switch (gating on active subagents) immediately before dispatching `sendAction`.
  const runWithCommittedSwitch = useCallback(
    async (
      sendAction: () => Promise<void>,
      options?: { forceCancelSubagents?: boolean },
    ) => {
      const activeDraft =
        useProviderSwitchStore.getState().draftsByThread[thread.id];
      if (!activeDraft) {
        await sendAction();
        return;
      }
      const activeSubs = activeDraft.preview?.activeSubagentCount ?? 0;
      if (activeSubs > 0 && !options?.forceCancelSubagents) {
        setSubagentConfirmOpen(thread.id, true);
        return;
      }
      setSubagentConfirmOpen(thread.id, false);
      try {
        await commitSwitch(thread.id, {
          forceCancelSubagents: options?.forceCancelSubagents ?? false,
        });
      } catch {
        return;
      }
      await sendAction();
    },
    [commitSwitch, setSubagentConfirmOpen, thread.id],
  );

  return {
    draft,
    effectiveInstanceId,
    effectiveProviderSettings,
    effectiveProviderLabel,
    effectiveModelId,
    effectiveReasoningEffort,
    providerSwitcher,
    canStartRepairSwitch:
      isInstanceDeleted && !isArchived && switchOptions.length > 0 && !draft,
    startRepairSwitch,
    handleToggleCarryContext: (carry) => void setCarryContext(thread.id, carry),
    handleUndoSwitch: () => cancelSwitch(thread.id),
    handleExecutionSettingsOverride,
    runWithCommittedSwitch,
    dismissSubagentConfirm: () => setSubagentConfirmOpen(thread.id, false),
  };
}
