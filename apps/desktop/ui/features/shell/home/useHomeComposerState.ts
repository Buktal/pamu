/**
 * Orchestrates HomeView composer state, workspace-scoped execution presets, provider switcher
 * options, attachment staging, Worktree selection, and first-turn submission wiring.
 */

import type {
  PermissionMode,
  ProviderLaunchSpec,
  Workspace,
} from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { updateWorkspaceDefaults } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import {
  buildInstanceProviderSettings,
  readinessBadgeSpec,
  resolveInstanceSwitcherLabel,
  useProviderInstances,
} from "@/features/providers";
import {
  handoffFailedHomeSubmission,
  TurnSubmitGuard,
} from "@/features/threads";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  HOME_ATTACHMENT_SCOPE,
  type ProviderInstanceSwitchControl,
  resolveProviderSeedExecutionSettings,
  useComposerAttachments,
} from "@/features/threads/composer";
import {
  useActiveWorkspace,
  useWorkspaceCommandBusy,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspace";
import { useHomeWorktreeState } from "@/features/workspace/worktree-creation";
import { appToast, useNavigationStore, useSettingsStore } from "@/state";
import { greetingKeyForHour, useAdaptiveGreeting } from "./useAdaptiveGreeting";
import { useHomeSubmission } from "./useHomeSubmission";

type HomeTranslator = TFunction;
type EnabledProviderEntries = ReturnType<
  typeof useProviderInstances
>["enabledInstances"];
type ActiveProviderEntry = ReturnType<
  typeof useProviderInstances
>["activeInstance"];

interface HomeExecutionOverride {
  modelId: string | null;
  reasoningEffort: string | null;
}

// Determines whether the active provider instance still requires setup or authentication.
function isProviderSetupRequired(entry: ActiveProviderEntry): boolean {
  return (
    !entry.instance.enabled ||
    entry.readiness.kind === "cli-missing" ||
    entry.readiness.kind === "path-invalid" ||
    entry.readiness.kind === "cli-unavailable" ||
    entry.readiness.kind === "unauthenticated"
  );
}

// Resolves the inline Home composer notice message for missing workspace or provider readiness states.
function resolveHomeNoticeText(params: {
  workspaceMissing: boolean;
  needsSetup: boolean;
  readinessKind: ActiveProviderEntry["readiness"]["kind"];
  activeShortName: string;
  t: HomeTranslator;
}): string {
  const { workspaceMissing, needsSetup, readinessKind, activeShortName, t } =
    params;
  if (workspaceMissing) return t("home.workspaceMissingNotice");
  if (needsSetup) {
    return t("home.providerSetupRequiredNotice", { name: activeShortName });
  }
  if (readinessKind === "checking") {
    return t("home.providerCheckingNotice", { name: activeShortName });
  }
  if (readinessKind === "auth-unknown") {
    return t("home.providerAuthUnknownNotice", { name: activeShortName });
  }
  return t("home.workspaceNotSelectedNotice", { name: activeShortName });
}

// Builds the Home provider instance switcher options and selection handler.
function buildHomeProviderSwitcher(params: {
  activeInstanceId: string;
  activeWorkspace: Workspace | null;
  busy: boolean;
  enabledInstances: EnabledProviderEntries;
  persistWorkspacePreset: (patch: {
    instanceId?: string;
    modelId?: string | null;
    permissionMode?: PermissionMode;
  }) => void;
  selectDefaultInstance: (instanceId: string) => Promise<void>;
  setWorkspaceInstanceOverrides: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
  t: HomeTranslator;
}): ProviderInstanceSwitchControl {
  const {
    activeInstanceId,
    activeWorkspace,
    busy,
    enabledInstances,
    persistWorkspacePreset,
    selectDefaultInstance,
    setWorkspaceInstanceOverrides,
    t,
  } = params;
  const allEnabled = enabledInstances.map((entry) => entry.instance);
  return {
    currentInstanceId: activeInstanceId,
    options: enabledInstances.map((entry) => {
      const display = resolveInstanceSwitcherLabel(
        entry.instance,
        allEnabled,
        t(entry.meta.shortNameKey),
      );
      return {
        instanceId: entry.instance.id,
        displayName: display.label,
        provider: t(entry.meta.shortNameKey),
        dotClass: readinessBadgeSpec(entry.readiness.kind).dotClass,
        defaultModelId: entry.instance.lastModelId,
      };
    }),
    disabled: busy,
    onSelectInstance: (option) => {
      if (activeWorkspace) {
        setWorkspaceInstanceOverrides((prev) => ({
          ...prev,
          [activeWorkspace.id]: option.instanceId,
        }));
        persistWorkspacePreset({
          instanceId: option.instanceId,
          modelId: null,
        });
      } else {
        void selectDefaultInstance(option.instanceId);
      }
    },
  };
}

// Resolves effective provider instance, permission mode, model, and reasoning effort for a workspace.
function resolveWorkspaceExecutionDefaults(params: {
  activeWorkspace: Workspace | null;
  activeInstance: ActiveProviderEntry;
  enabledInstances: EnabledProviderEntries;
  settings: ReturnType<typeof useSettingsStore.getState>["settings"];
  workspaceInstanceOverrides: Record<string, string>;
  permissionOverrides: Record<string, PermissionMode>;
  executionOverrides: Record<string, HomeExecutionOverride>;
}) {
  const {
    activeWorkspace,
    activeInstance,
    enabledInstances,
    settings,
    workspaceInstanceOverrides,
    permissionOverrides,
    executionOverrides,
  } = params;
  const activeWorkspaceKey = activeWorkspace?.id ?? "";
  const workspacePreferredInstanceId =
    workspaceInstanceOverrides[activeWorkspaceKey] ??
    activeWorkspace?.defaultInstanceId ??
    null;
  const resolvedActiveInstance =
    (workspacePreferredInstanceId
      ? enabledInstances.find(
          (entry) => entry.instance.id === workspacePreferredInstanceId,
        )
      : undefined) ?? activeInstance;
  const activeInstanceId = resolvedActiveInstance.instance.id;
  const overrideScopeKey = `${activeWorkspaceKey}:${activeInstanceId}`;
  const seedDefaults = resolveProviderSeedExecutionSettings(
    settings,
    activeInstanceId,
  );
  const workspaceMatchesInstance =
    !activeWorkspace?.defaultInstanceId ||
    activeWorkspace.defaultInstanceId === activeInstanceId;
  const selectedPermissionMode =
    permissionOverrides[overrideScopeKey] ??
    activeWorkspace?.defaultPermissionMode ??
    seedDefaults.permissionMode;
  const executionOverride = executionOverrides[overrideScopeKey];
  const selectedModelId =
    executionOverride !== undefined
      ? executionOverride.modelId
      : workspaceMatchesInstance && activeWorkspace?.defaultModelId
        ? activeWorkspace.defaultModelId
        : seedDefaults.modelId;
  const selectedReasoningEffort =
    executionOverride !== undefined
      ? executionOverride.reasoningEffort
      : seedDefaults.reasoningEffort;

  return {
    resolvedActiveInstance,
    activeInstanceId,
    overrideScopeKey,
    selectedPermissionMode,
    selectedModelId,
    selectedReasoningEffort,
  };
}

// Persists workspace-scoped default instance, model, and permission presets back to SQLite.
function usePersistWorkspacePreset(params: {
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  activeInstanceId: string;
  selectedModelId: string | null;
  selectedPermissionMode: PermissionMode;
}) {
  const {
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId,
    selectedModelId,
    selectedPermissionMode,
  } = params;
  const queryClient = useQueryClient();

  return useCallback(
    (patch: {
      instanceId?: string;
      modelId?: string | null;
      permissionMode?: PermissionMode;
    }) => {
      if (!activeWorkspace || !hostActionsAvailable) return;
      void updateWorkspaceDefaults({
        workspaceId: activeWorkspace.id,
        defaultInstanceId: patch.instanceId ?? activeInstanceId,
        defaultModelId:
          patch.modelId !== undefined ? patch.modelId : selectedModelId,
        defaultPermissionMode: patch.permissionMode ?? selectedPermissionMode,
      })
        .then(() =>
          queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        )
        .catch((error) => {
          appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
        });
    },
    [
      activeInstanceId,
      activeWorkspace,
      hostActionsAvailable,
      queryClient,
      selectedModelId,
      selectedPermissionMode,
    ],
  );
}

// Manages workspace-scoped provider instance, model, reasoning, and permission overrides with SQLite persistence.
function useHomeExecutionPresets(params: {
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  busy: boolean;
  t: HomeTranslator;
}) {
  const { activeWorkspace, hostActionsAvailable, busy, t } = params;
  const settings = useSettingsStore((state) => state.settings);
  const { enabledInstances, activeInstance, selectDefaultInstance } =
    useProviderInstances();

  const [permissionOverrides, setPermissionOverrides] = useState<
    Record<string, PermissionMode>
  >({});
  const [executionOverrides, setExecutionOverrides] = useState<
    Record<string, HomeExecutionOverride>
  >({});
  const [workspaceInstanceOverrides, setWorkspaceInstanceOverrides] = useState<
    Record<string, string>
  >({});

  const {
    resolvedActiveInstance,
    activeInstanceId,
    overrideScopeKey,
    selectedPermissionMode,
    selectedModelId,
    selectedReasoningEffort,
  } = resolveWorkspaceExecutionDefaults({
    activeWorkspace,
    activeInstance,
    enabledInstances,
    settings,
    workspaceInstanceOverrides,
    permissionOverrides,
    executionOverrides,
  });

  const persistWorkspacePreset = usePersistWorkspacePreset({
    activeWorkspace,
    hostActionsAvailable,
    activeInstanceId,
    selectedModelId,
    selectedPermissionMode,
  });

  const activeProviderSettings = useMemo<ProviderLaunchSpec>(
    () => buildInstanceProviderSettings(resolvedActiveInstance.instance),
    [resolvedActiveInstance.instance],
  );
  const activeBadge = readinessBadgeSpec(resolvedActiveInstance.readiness.kind);
  const activeShortName = resolveInstanceSwitcherLabel(
    resolvedActiveInstance.instance,
    enabledInstances.map((entry) => entry.instance),
    t(resolvedActiveInstance.meta.shortNameKey),
  ).label;
  const providerSwitcher = useMemo(
    () =>
      buildHomeProviderSwitcher({
        activeInstanceId,
        activeWorkspace,
        busy,
        enabledInstances,
        persistWorkspacePreset,
        selectDefaultInstance,
        setWorkspaceInstanceOverrides,
        t,
      }),
    [
      activeInstanceId,
      activeWorkspace,
      busy,
      enabledInstances,
      persistWorkspacePreset,
      selectDefaultInstance,
      t,
    ],
  );

  return {
    resolvedActiveInstance,
    activeInstanceId,
    activeProviderSettings,
    activeBadge,
    activeShortName,
    selectedPermissionMode,
    selectedModelId,
    selectedReasoningEffort,
    providerSwitcher,
    handlePermissionModeChange: (nextMode: PermissionMode) => {
      setPermissionOverrides((prev) => ({
        ...prev,
        [overrideScopeKey]: nextMode,
      }));
      persistWorkspacePreset({ permissionMode: nextMode });
    },
    handleExecutionSettingsChange: (next: HomeExecutionOverride) => {
      setExecutionOverrides((prev) => ({
        ...prev,
        [overrideScopeKey]: next,
      }));
      persistWorkspacePreset({ modelId: next.modelId });
    },
  };
}

// Owns local Home composer draft, error/notice banners, refs, and Worktree draft handoff callbacks.
function useHomeDraftState() {
  const [draft, setDraft] = useState("");
  const [richDraft, setRichDraft] = useState<ComposerRichDraftPayload | null>(
    null,
  );
  const [composerRestoreNonce, setComposerRestoreNonce] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const clearAttachmentsRef = useRef<() => void>(() => {});

  // Clears Home text and rich draft immediately on handoff while retaining attachments until sendTurn succeeds.
  const handleClearSubmittedWorktreeDraft = useCallback(() => {
    setDraft("");
    setRichDraft(null);
    setComposerError(null);
    composerEditorRef.current?.clear();
    setNoticeVisible(false);
  }, []);

  // Releases submitted Home attachments only after the first turn actually dispatches cleanly.
  const handleClearSubmittedWorktreeAttachments = useCallback(() => {
    clearAttachmentsRef.current();
  }, []);

  // Restores a discarded Worktree launch's prompt and rich tokens back into HomeView's composer.
  const handleRestoreWorktreeDraft = useCallback(
    (promptText: string, nextRichDraft: ComposerRichDraftPayload | null) => {
      setDraft(promptText);
      setRichDraft(nextRichDraft);
      setComposerError(null);
      setComposerRestoreNonce((nonce) => nonce + 1);
    },
    [],
  );

  return {
    draft,
    setDraft,
    richDraft,
    setRichDraft,
    composerRestoreNonce,
    composerError,
    setComposerError,
    noticeVisible,
    setNoticeVisible,
    isSubmitting,
    setIsSubmitting,
    submitGuardRef,
    composerEditorRef,
    clearAttachmentsRef,
    handleClearSubmittedWorktreeDraft,
    handleClearSubmittedWorktreeAttachments,
    handleRestoreWorktreeDraft,
  };
}

// Derives adaptive greeting text, workspace availability flags, and setup notice messaging for HomeView.
function useHomeGreetingAndNotice(params: {
  activeWorkspace: Workspace | null;
  resolvedActiveInstance: ActiveProviderEntry;
  activeShortName: string;
  t: HomeTranslator;
}) {
  const { activeWorkspace, resolvedActiveInstance, activeShortName, t } =
    params;
  const fallbackGreetingKey = greetingKeyForHour(new Date().getHours());
  const adaptiveGreeting = useAdaptiveGreeting(t(fallbackGreetingKey));
  const greetingText = t(adaptiveGreeting.greetingKey);
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const needsSetup = isProviderSetupRequired(resolvedActiveInstance);
  const noticeText = resolveHomeNoticeText({
    workspaceMissing,
    needsSetup,
    readinessKind: resolvedActiveInstance.readiness.kind,
    activeShortName,
    t,
  });

  return {
    adaptiveGreeting,
    greetingText,
    workspaceMissing,
    needsSetup,
    noticeText,
  };
}

// Aggregates HomeView workspace, greeting, draft, attachments, Worktree, and submission state.
export function useHomeComposerState() {
  const { t } = useTranslation();
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const selectWorkspace = useNavigationStore((state) => state.selectWorkspace);
  const openProviderSettings = useNavigationStore(
    (state) => state.openProviderSettings,
  );
  const { workspaces } = useWorkspacesQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const isBusy = useWorkspaceCommandBusy();
  const hostActionsAvailable = isDesktopHost();

  const draftState = useHomeDraftState();
  const worktreeState = useHomeWorktreeState({
    activeWorkspaceId: activeWorkspace?.id ?? null,
    onClearSubmittedHomeDraft: draftState.handleClearSubmittedWorktreeDraft,
    onClearSubmittedHomeAttachments:
      draftState.handleClearSubmittedWorktreeAttachments,
    onRestoreHomeDraft: draftState.handleRestoreWorktreeDraft,
    onHandoffFailedSubmission: handoffFailedHomeSubmission,
  });

  const selectedExistingWorktreePath =
    worktreeState.worktreeSelection.enabled &&
    worktreeState.worktreeSelection.mode === "existing"
      ? worktreeState.worktreeSelection.worktreePath
      : null;
  const busy = isBusy || draftState.isSubmitting;
  const presets = useHomeExecutionPresets({
    activeWorkspace,
    hostActionsAvailable,
    busy,
    t,
  });

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: presets.resolvedActiveInstance.instance.providerKind,
    capabilities: presets.resolvedActiveInstance.capabilities,
    workspacePath:
      selectedExistingWorktreePath ?? activeWorkspace?.path ?? null,
    workspaceId: activeWorkspace?.id ?? null,
    worktreePath: selectedExistingWorktreePath,
    editorRef: draftState.composerEditorRef,
    disabled: draftState.isSubmitting,
  });
  draftState.clearAttachmentsRef.current =
    attachments.clearSubmittedAttachments;

  const hasDraft =
    draftState.draft.trim().length > 0 ||
    (draftState.richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;
  const status = useHomeGreetingAndNotice({
    activeWorkspace,
    resolvedActiveInstance: presets.resolvedActiveInstance,
    activeShortName: presets.activeShortName,
    t,
  });

  const handleCreateOrPrompt = useHomeSubmission({
    busy,
    canSubmitAttachments: attachments.guard.canSubmit,
    activeWorkspace,
    hostActionsAvailable,
    needsSetup: status.needsSetup,
    hasDraft,
    draft: draftState.draft,
    richDraft: draftState.richDraft,
    instanceId: presets.activeInstanceId,
    permissionMode: presets.selectedPermissionMode,
    modelId: presets.selectedModelId,
    reasoningEffort: presets.selectedReasoningEffort,
    worktreeSelection: worktreeState.worktreeSelection,
    submitGuardRef: draftState.submitGuardRef,
    composerEditorRef: draftState.composerEditorRef,
    clearSubmittedAttachments: attachments.clearSubmittedAttachments,
    onStartNewWorktreeCreation: worktreeState.startNewWorktreeCreation,
    setDraft: draftState.setDraft,
    setRichDraft: draftState.setRichDraft,
    setComposerError: draftState.setComposerError,
    setNoticeVisible: draftState.setNoticeVisible,
    setIsSubmitting: draftState.setIsSubmitting,
  });

  return {
    setActiveView,
    selectWorkspace,
    openProviderSettings,
    workspaces,
    activeWorkspace,
    hostActionsAvailable,
    ...draftState,
    worktreeState,
    selectedExistingWorktreePath,
    attachments,
    hasDraft,
    busy,
    ...status,
    handleCreateOrPrompt,
    ...presets,
  };
}
