/**
 * React hook coordinating same-thread provider switching for `ThreadView`:
 * maps enabled `ProviderInstanceConfig` entries into `ModelPickerPopover` switch options,
 * resolves effective composer provider/model overrides during a staged switch, handles deleted-instance
 * rescue CTA entry, and commits switches atomically (with active-subagent confirmation) before `sendTurn`.
 */

import type {
  ProviderInstanceConfig,
  ProviderLaunchSpec,
  Thread,
} from "@pamu/contracts";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type {
  ProviderInstanceSwitchControl,
  ProviderInstanceSwitchOption,
} from "@/features/threads/composer";
import {
  buildInstanceProviderSettings,
  providerDisplayLabel,
  resolveAccentDotClass,
} from "@/lib/providerDescriptors";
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
  effectiveProviderSettings: ProviderLaunchSpec;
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
  runWithCommittedSwitch: (sendAction: () => Promise<void>) => Promise<void>;
}

// Projects enabled provider instances into switch picker options.
function buildProviderSwitchOptions(
  providerInstancesRecord: Record<string, ProviderInstanceConfig>,
): ProviderInstanceSwitchOption[] {
  return Object.values(providerInstancesRecord)
    .filter((instance) => instance.enabled)
    .map((instance) => ({
      instanceId: instance.id,
      displayName: instance.displayName,
      provider: instance.providerKind,
      dotClass: resolveAccentDotClass(instance.accentColor),
      defaultModelId: instance.lastModelId,
    }));
}

// Resolves effective provider settings for the composer while a staged switch draft is active.
function resolveEffectiveProviderSettings(
  draft: PendingProviderSwitchDraft | null,
  targetConfig: ProviderInstanceConfig | null,
  threadProvider: ProviderLaunchSpec,
): ProviderLaunchSpec {
  if (!draft) return threadProvider;
  if (targetConfig) {
    return buildInstanceProviderSettings(targetConfig);
  }
  return {
    provider: draft.targetProvider,
    instanceId: draft.targetInstanceId,
    executablePath: null,
    serverUrl: null,
    providerConfig: null,
  };
}

// Converts a picker option into the store's target switch descriptor.
function toSwitchTarget(option: ProviderInstanceSwitchOption) {
  return {
    instanceId: option.instanceId,
    displayName: option.displayName,
    provider: option.provider,
    defaultModelId: option.defaultModelId ?? null,
  };
}

// Projects switch picker control props when switching is permitted and at least one instance is enabled.
function buildProviderSwitcherControl(params: {
  isArchived: boolean;
  switchOptions: ProviderInstanceSwitchOption[];
  effectiveInstanceId: string;
  switchBlockedByActivity: boolean;
  disabledReason: string | null;
  onSelectInstance: (option: ProviderInstanceSwitchOption) => void;
}): ProviderInstanceSwitchControl | undefined {
  if (params.isArchived || params.switchOptions.length === 0) return undefined;
  return {
    currentInstanceId: params.effectiveInstanceId,
    options: params.switchOptions,
    disabled: params.switchBlockedByActivity,
    disabledReason: params.disabledReason,
    onSelectInstance: params.onSelectInstance,
  };
}

// Selects one thread's staged switch draft and action dispatchers from `useProviderSwitchStore`.
function useProviderSwitchStoreBinding(threadId: string) {
  const draft = useProviderSwitchStore(
    (state) => state.draftsByThread[threadId] ?? null,
  );
  const startSwitch = useProviderSwitchStore((state) => state.startSwitch);
  const setCarryContext = useProviderSwitchStore(
    (state) => state.setCarryContext,
  );
  const setTargetExecutionSettings = useProviderSwitchStore(
    (state) => state.setTargetExecutionSettings,
  );
  const cancelSwitch = useProviderSwitchStore((state) => state.cancelSwitch);
  const commitSwitch = useProviderSwitchStore((state) => state.commitSwitch);
  return {
    draft,
    startSwitch,
    setCarryContext,
    setTargetExecutionSettings,
    cancelSwitch,
    commitSwitch,
  };
}

// Creates memoized interaction and commit handlers for staged cross-provider switching.
function useProviderSwitchCallbacks(params: {
  threadId: string;
  currentInstanceId: string;
  isInstanceDeleted: boolean;
  draft: PendingProviderSwitchDraft | null;
  switchOptions: readonly ProviderInstanceSwitchOption[];
  startSwitch: ReturnType<typeof useProviderSwitchStoreBinding>["startSwitch"];
  setTargetExecutionSettings: ReturnType<
    typeof useProviderSwitchStoreBinding
  >["setTargetExecutionSettings"];
  cancelSwitch: ReturnType<
    typeof useProviderSwitchStoreBinding
  >["cancelSwitch"];
  commitSwitch: ReturnType<
    typeof useProviderSwitchStoreBinding
  >["commitSwitch"];
}) {
  const {
    threadId,
    currentInstanceId,
    isInstanceDeleted,
    draft,
    switchOptions,
    startSwitch,
    setTargetExecutionSettings,
    cancelSwitch,
    commitSwitch,
  } = params;

  const handleSelectInstance = useCallback(
    (option: ProviderInstanceSwitchOption) => {
      if (option.instanceId === currentInstanceId && !isInstanceDeleted) {
        cancelSwitch(threadId);
        return;
      }
      void startSwitch(threadId, toSwitchTarget(option), {
        isRepairMode: isInstanceDeleted,
      });
    },
    [cancelSwitch, currentInstanceId, isInstanceDeleted, startSwitch, threadId],
  );

  const startRepairSwitch = useCallback(() => {
    const candidate = switchOptions[0];
    if (candidate) {
      void startSwitch(threadId, toSwitchTarget(candidate), {
        isRepairMode: true,
      });
    }
  }, [startSwitch, switchOptions, threadId]);

  const handleExecutionSettingsOverride = useCallback(
    (next: { modelId: string | null; reasoningEffort: string | null }) => {
      if (!draft) return false;
      setTargetExecutionSettings(threadId, next);
      return true;
    },
    [draft, setTargetExecutionSettings, threadId],
  );

  const runWithCommittedSwitch = useCallback(
    async (sendAction: () => Promise<void>) => {
      if (useProviderSwitchStore.getState().draftsByThread[threadId]) {
        try {
          await commitSwitch(threadId);
        } catch {
          return;
        }
      }
      await sendAction();
    },
    [commitSwitch, threadId],
  );

  return {
    handleSelectInstance,
    startRepairSwitch,
    handleExecutionSettingsOverride,
    runWithCommittedSwitch,
  };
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
  const {
    draft,
    startSwitch,
    setCarryContext,
    setTargetExecutionSettings,
    cancelSwitch,
    commitSwitch,
  } = useProviderSwitchStoreBinding(thread.id);

  const switchOptions = useMemo(
    () => buildProviderSwitchOptions(providerInstancesRecord),
    [providerInstancesRecord],
  );
  const currentInstanceId = thread.instanceId ?? thread.provider.provider;
  const effectiveInstanceId = draft?.targetInstanceId ?? currentInstanceId;
  const targetConfig = draft
    ? (providerInstancesRecord[draft.targetInstanceId] ?? null)
    : null;
  const effectiveProviderSettings = useMemo(
    () =>
      resolveEffectiveProviderSettings(draft, targetConfig, thread.provider),
    [draft, targetConfig, thread.provider],
  );

  const {
    handleSelectInstance,
    startRepairSwitch,
    handleExecutionSettingsOverride,
    runWithCommittedSwitch,
  } = useProviderSwitchCallbacks({
    threadId: thread.id,
    currentInstanceId,
    isInstanceDeleted,
    draft,
    switchOptions,
    startSwitch,
    setTargetExecutionSettings,
    cancelSwitch,
    commitSwitch,
  });

  const disabledReason = switchBlockedByActivity
    ? t("providerSwitch.switchBlockedActiveTurn")
    : null;
  const providerSwitcher = useMemo(
    () =>
      buildProviderSwitcherControl({
        isArchived,
        switchOptions,
        effectiveInstanceId,
        switchBlockedByActivity,
        disabledReason,
        onSelectInstance: handleSelectInstance,
      }),
    [
      disabledReason,
      effectiveInstanceId,
      handleSelectInstance,
      isArchived,
      switchBlockedByActivity,
      switchOptions,
    ],
  );

  return {
    draft,
    effectiveInstanceId,
    effectiveProviderSettings,
    effectiveProviderLabel:
      draft?.targetDisplayName ??
      (thread.instanceDisplayName?.trim() ||
        providerDisplayLabel(thread.provider.provider)),
    effectiveModelId: draft ? draft.targetModelId : thread.modelId,
    effectiveReasoningEffort: draft
      ? draft.targetReasoningEffort
      : thread.reasoningEffort,
    providerSwitcher,
    canStartRepairSwitch:
      isInstanceDeleted && !isArchived && switchOptions.length > 0 && !draft,
    startRepairSwitch,
    handleToggleCarryContext: (carry) => void setCarryContext(thread.id, carry),
    handleUndoSwitch: () => cancelSwitch(thread.id),
    handleExecutionSettingsOverride,
    runWithCommittedSwitch,
  };
}
