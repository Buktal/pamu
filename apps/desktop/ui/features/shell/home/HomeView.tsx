/**
 * Renders the centered home workbench canvas.
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer with workspace/branch
 * and multi-provider controls powered by the shared `ComposerTray`, and starter prompt chips.
 */

import type { PermissionMode, ProviderLaunchSpec } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { updateWorkspaceDefaults } from "@/agent/client";
import { isDesktopHost } from "@/agent/shell";
import { BrandWatermark } from "@/components/BrandMark";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import { ComposerExtensionsButton } from "@/features/extensions";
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
  ComposerTray,
  HOME_ATTACHMENT_SCOPE,
  type ProviderInstanceSwitchControl,
  resolveProviderSeedExecutionSettings,
  useComposerAttachments,
} from "@/features/threads/composer";

import {
  openWorkspaceWithPicker,
  relocateWorkspaceWithPicker,
  useActiveWorkspace,
  useWorkspaceCommandBusy,
  useWorkspacesQuery,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspace";
import {
  useHomeWorktreeState,
  WorktreeCreationStage,
} from "@/features/workspace/worktree-creation";
import { appToast, useNavigationStore, useSettingsStore } from "@/state";
import { HomeHeaderControls } from "./HomeHeaderControls";
import { HomeStarterChips } from "./HomeStarterChips";
import { greetingKeyForHour, useAdaptiveGreeting } from "./useAdaptiveGreeting";
import { useHomeSubmission } from "./useHomeSubmission";

interface HomeExecutionOverride {
  modelId: string | null;
  reasoningEffort: string | null;
}

// Primary workspace home stage hosting the greeting, layered composer, and quick starter pills.
export function HomeView() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const selectWorkspace = useNavigationStore((state) => state.selectWorkspace);
  const settings = useSettingsStore((state) => state.settings);
  const openProviderSettings = useSettingsStore(
    (state) => state.openProviderSettings,
  );

  const { enabledInstances, activeInstance, selectDefaultInstance } =
    useProviderInstances();
  const { workspaces } = useWorkspacesQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const isBusy = useWorkspaceCommandBusy();
  const hostActionsAvailable = isDesktopHost();

  const [draft, setDraft] = useState("");
  const [richDraft, setRichDraft] = useState<ComposerRichDraftPayload | null>(
    null,
  );
  const [composerRestoreNonce, setComposerRestoreNonce] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [permissionOverrides, setPermissionOverrides] = useState<
    Record<string, PermissionMode>
  >({});
  const [executionOverrides, setExecutionOverrides] = useState<
    Record<string, HomeExecutionOverride>
  >({});
  const [workspaceInstanceOverrides, setWorkspaceInstanceOverrides] = useState<
    Record<string, string>
  >({});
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

  const worktreeState = useHomeWorktreeState({
    activeWorkspaceId: activeWorkspace?.id ?? null,
    onClearSubmittedHomeDraft: handleClearSubmittedWorktreeDraft,
    onClearSubmittedHomeAttachments: handleClearSubmittedWorktreeAttachments,
    onRestoreHomeDraft: handleRestoreWorktreeDraft,
    onHandoffFailedSubmission: handoffFailedHomeSubmission,
  });

  const selectedExistingWorktreePath =
    worktreeState.worktreeSelection.enabled &&
    worktreeState.worktreeSelection.mode === "existing"
      ? worktreeState.worktreeSelection.worktreePath
      : null;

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

  // Persists workspace-scoped default instance/model/permission presets back to SQLite.
  const persistWorkspacePreset = useCallback(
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

  const activeProviderSettings = useMemo<ProviderLaunchSpec>(
    () => buildInstanceProviderSettings(resolvedActiveInstance.instance),
    [resolvedActiveInstance.instance],
  );

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: resolvedActiveInstance.instance.driver,
    capabilities: resolvedActiveInstance.capabilities,
    workspacePath:
      selectedExistingWorktreePath ?? activeWorkspace?.path ?? null,
    workspaceId: activeWorkspace?.id ?? null,
    worktreePath: selectedExistingWorktreePath,
    editorRef: composerEditorRef,
    disabled: isSubmitting,
  });
  clearAttachmentsRef.current = attachments.clearSubmittedAttachments;

  const hasDraft =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;
  const busy = isBusy || isSubmitting;
  const fallbackGreetingKey = greetingKeyForHour(new Date().getHours());
  const adaptiveGreeting = useAdaptiveGreeting(t(fallbackGreetingKey));
  const greetingText = t(adaptiveGreeting.greetingKey);
  const activeBadge = readinessBadgeSpec(resolvedActiveInstance.readiness.kind);
  const switcherDisplay = resolveInstanceSwitcherLabel(
    resolvedActiveInstance.instance,
    enabledInstances.map((entry) => entry.instance),
    t(resolvedActiveInstance.meta.shortNameKey),
  );
  const activeShortName = switcherDisplay.label;
  const providerSwitcher = useMemo<ProviderInstanceSwitchControl>(() => {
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
  }, [
    activeInstanceId,
    activeWorkspace,
    busy,
    enabledInstances,
    persistWorkspacePreset,
    selectDefaultInstance,
    t,
  ]);
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const needsSetup =
    !resolvedActiveInstance.instance.enabled ||
    resolvedActiveInstance.readiness.kind === "cli-missing" ||
    resolvedActiveInstance.readiness.kind === "path-invalid" ||
    resolvedActiveInstance.readiness.kind === "cli-unavailable" ||
    resolvedActiveInstance.readiness.kind === "unauthenticated";

  const noticeText = workspaceMissing
    ? t("home.workspaceMissingNotice")
    : needsSetup
      ? t("home.providerSetupRequiredNotice", { name: activeShortName })
      : resolvedActiveInstance.readiness.kind === "checking"
        ? t("home.providerCheckingNotice", { name: activeShortName })
        : resolvedActiveInstance.readiness.kind === "auth-unknown"
          ? t("home.providerAuthUnknownNotice", { name: activeShortName })
          : t("home.workspaceNotSelectedNotice", { name: activeShortName });

  const handleCreateOrPrompt = useHomeSubmission({
    busy,
    canSubmitAttachments: attachments.guard.canSubmit,
    activeWorkspace,
    hostActionsAvailable,
    needsSetup,
    hasDraft,
    draft,
    richDraft,
    instanceId: activeInstanceId,
    permissionMode: selectedPermissionMode,
    modelId: selectedModelId,
    reasoningEffort: selectedReasoningEffort,
    worktreeSelection: worktreeState.worktreeSelection,
    submitGuardRef,
    composerEditorRef,
    clearSubmittedAttachments: attachments.clearSubmittedAttachments,
    onStartNewWorktreeCreation: worktreeState.startNewWorktreeCreation,
    setDraft,
    setRichDraft,
    setComposerError,
    setNoticeVisible,
    setIsSubmitting,
  });

  if (worktreeState.pendingCreation) {
    return (
      <WorktreeCreationStage
        creation={worktreeState.pendingCreation}
        busyAction={worktreeState.creationActionBusy}
        onCancel={worktreeState.cancelPendingCreation}
        onRetry={worktreeState.retryPendingCreation}
        onContinueMain={() =>
          void worktreeState.continuePendingInMainWorkspace()
        }
        onDiscardDraft={worktreeState.discardPendingCreationAndRestoreDraft}
      />
    );
  }

  return (
    <div
      data-testid="home-view"
      className="relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6"
    >
      <div
        aria-hidden="true"
        className="min-h-[52px] w-full shrink basis-[29dvh]"
      />

      <div
        ref={adaptiveGreeting.containerRef}
        className="relative z-10 flex w-full max-w-2xl flex-col items-center"
      >
        <div className="relative mb-10 flex w-full flex-col items-center justify-center sm:mb-8">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-1/2 -mt-12 aspect-square w-[min(64vw,21rem)] -translate-x-1/2 -translate-y-1/2"
          >
            <BrandWatermark className="size-full" />
          </div>
          <h1
            ref={adaptiveGreeting.headingRef}
            data-testid="home-greeting"
            className="pamu-home-greeting relative z-10 w-full px-4 text-center font-medium text-foreground"
          >
            {greetingText}
          </h1>
        </div>

        <div className="relative flex w-full flex-col rounded-2xl bg-surface shadow-composer-soft">
          <HomeHeaderControls
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            workspaceMissing={workspaceMissing}
            hostActionsAvailable={hostActionsAvailable}
            activeInstance={resolvedActiveInstance}
            activeShortName={activeShortName}
            needsSetup={needsSetup}
            noticeVisible={noticeVisible}
            noticeText={noticeText}
            worktreeSelection={worktreeState.worktreeSelection}
            worktreeDisabled={busy}
            onChangeWorktreeSelection={(next) => {
              worktreeState.setWorktreeSelection(next);
              if (composerError) setComposerError(null);
            }}
            onSelectWorkspace={(id) => {
              selectWorkspace(id);
              setNoticeVisible(false);
            }}
            onOpenWorkspacePicker={() => void openWorkspaceWithPicker()}
            onRelocateWorkspace={(id) => void relocateWorkspaceWithPicker(id)}
            onOpenProviderSettings={openProviderSettings}
          />

          <ComposerTray
            editorKey={`home-composer-${composerRestoreNonce}`}
            editorRef={composerEditorRef}
            workspacePath={
              selectedExistingWorktreePath ?? activeWorkspace?.path ?? null
            }
            workspaceId={activeWorkspace?.id ?? null}
            worktreePath={selectedExistingWorktreePath}
            workspaceAvailable={Boolean(activeWorkspace?.available)}
            providerSettings={activeProviderSettings}
            providerCapabilities={resolvedActiveInstance.capabilities}
            providerLabel={activeShortName}
            providerDotClass={activeBadge.dotClass}
            permissionMode={selectedPermissionMode}
            modelId={selectedModelId}
            reasoningEffort={selectedReasoningEffort}
            draft={draft}
            richDraft={richDraft}
            placeholder={t("home.composerPlaceholder")}
            ariaLabel={t("home.composerLabel")}
            minRows={2}
            referenceInserterEnabled
            plusDisabled={busy}
            permissionDisabled={busy}
            modelDisabled={busy}
            attachments={attachments}
            providerSwitcher={providerSwitcher}
            className="relative flex flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
            topNotices={
              noticeVisible && needsSetup ? (
                <div className="border-b border-border-subtle pb-2 text-xs text-warning">
                  {noticeText}
                </div>
              ) : null
            }
            errorMessage={composerError}
            errorTestId="home-composer-error"
            errorPaddingClassName="pb-2"
            onDismissError={() => setComposerError(null)}
            onDraftChange={(change) => {
              setDraft(change.text);
              setRichDraft({
                editorStateJson: change.editorStateJson,
                references: change.references,
              });
              submitGuardRef.current.onDraftChanged(change.text);
              if (noticeVisible) setNoticeVisible(false);
              if (composerError && !change.hasInvalidReferences) {
                setComposerError(null);
              }
            }}
            onSubmit={() => {
              if (hasDraft) void handleCreateOrPrompt();
            }}
            onPermissionModeChange={(nextMode) => {
              setPermissionOverrides((prev) => ({
                ...prev,
                [overrideScopeKey]: nextMode,
              }));
              persistWorkspacePreset({ permissionMode: nextMode });
            }}
            onExecutionSettingsChange={(next) => {
              setExecutionOverrides((prev) => ({
                ...prev,
                [overrideScopeKey]: next,
              }));
              persistWorkspacePreset({ modelId: next.modelId });
            }}
            onOpenProviderSettings={() =>
              openProviderSettings(activeInstanceId)
            }
            extensionsControl={
              <ComposerExtensionsButton
                workspaceId={activeWorkspace?.id ?? null}
                worktreePath={selectedExistingWorktreePath}
                providerInstanceId={
                  activeProviderSettings.instanceId ??
                  activeProviderSettings.provider
                }
                providerDriver={activeProviderSettings.provider}
                disabled={busy}
              />
            }
            submitControl={
              <Button
                type="button"
                size="icon"
                aria-label={
                  hasDraft ? t("home.send") : t("home.createEmptyThread")
                }
                disabled={
                  busy ||
                  workspaceMissing ||
                  !attachments.guard.canSubmit ||
                  (!activeWorkspace && !hasDraft)
                }
                onClick={() => void handleCreateOrPrompt()}
                className="shrink-0 rounded-full"
              >
                {busy ? <Spinner /> : <ArrowUp />}
              </Button>
            }
          />
        </div>

        <HomeStarterChips
          className="mt-6"
          onSelectPrompt={(prompt) => {
            setDraft(prompt);
            composerEditorRef.current?.setText(prompt);
            setNoticeVisible(false);
          }}
          onOpenSettings={() => setActiveView("settings")}
        />
      </div>

      <div aria-hidden="true" className="min-h-[16px] flex-1 shrink-0" />
    </div>
  );
}
