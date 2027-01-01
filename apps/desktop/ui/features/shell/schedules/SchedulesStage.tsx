/**
 * Shell composition adapter connecting the isolated `features/schedules` domain
 * to the exact shared `HomeHeaderControls` + `ComposerTray` prompt editor from `HomeView`.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import {
  buildInstanceProviderSettings,
  resolveInstanceSwitcherLabel,
} from "@/features/providers/providerDescriptorUi";
import {
  readinessBadgeSpec,
  useProviderInstances,
} from "@/features/providers/status";
import {
  type ScheduleBreadcrumbItem,
  type SchedulePromptComposerProps,
  type SchedulePromptComposerValue,
  SchedulesView,
} from "@/features/schedules";
import { HomeHeaderControls } from "@/features/shell/home/HomeHeaderControls";
import {
  type ComposerEditorHandle,
  ComposerTray,
  type ProviderInstanceSwitchControl,
} from "@/features/threads/composer";
import { openAddRepositoryDialog } from "@/features/workspace/add-repository";
import { useWorkspacesQuery } from "@/features/workspace/useWorkspaces";
import { relocateWorkspaceWithPicker } from "@/features/workspace/workspaceCommands";
import {
  hasRichDraftTokens,
  persistStickyWorkspaceAndProviderPresets,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  applyScheduleWorkspaceSwitch,
  resolveScheduleWorkspaceDefaults,
  selectionToWorktreeConfig,
  validateScheduleComposerDraft,
  worktreeConfigToSelection,
} from "./useScheduleComposerController";

// Renders the shared double-layered Home composer tray wired to a scheduled task draft.
function ScheduleSharedComposerSlot(
  slotProps: SchedulePromptComposerProps & {
    workspaces: ReturnType<typeof useWorkspacesQuery>["workspaces"];
    enabledInstances: ReturnType<
      typeof useProviderInstances
    >["enabledInstances"];
    fallbackInstance: ReturnType<typeof useProviderInstances>["activeInstance"];
    hostActionsAvailable: boolean;
    composerEditorRef: React.RefObject<ComposerEditorHandle | null>;
    onOpenProviderSettings: (instanceId: string) => void;
  },
) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { value, isEditing, onChange } = slotProps;
  const activeWorkspace =
    slotProps.workspaces.find((ws) => ws.id === value.workspaceId) ?? null;
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const resolvedEntry =
    slotProps.enabledInstances.find(
      (entry) => entry.instance.id === value.instanceId,
    ) ?? slotProps.fallbackInstance;
  const settings = useSettingsStore((state) => state.settings);
  const allEnabled = slotProps.enabledInstances.map((entry) => entry.instance);
  const activeShortName =
    resolvedEntry.instance.displayName.trim() ||
    resolveInstanceSwitcherLabel(
      resolvedEntry.instance,
      allEnabled,
      t(resolvedEntry.meta.shortNameKey),
    ).label;
  const activeBadge = readinessBadgeSpec(resolvedEntry.readiness.kind);
  const worktreeSelection = worktreeConfigToSelection(value.worktreeConfig);
  const existingWorktreePath =
    value.worktreeConfig.mode === "existing_worktree"
      ? value.worktreeConfig.worktreePath
      : null;
  const shouldPersistCreatePresets =
    !isEditing && slotProps.hostActionsAvailable;
  const providerSwitcher: ProviderInstanceSwitchControl = {
    currentInstanceId: resolvedEntry.instance.id,
    options: slotProps.enabledInstances.map((entry) => {
      const preset = resolveScheduleWorkspaceDefaults({
        workspace: activeWorkspace,
        fallbackInstance: entry,
        enabledInstances: slotProps.enabledInstances,
        targetInstanceId: entry.instance.id,
        settings,
        queryClient,
      });
      return {
        instanceId: entry.instance.id,
        displayName:
          entry.instance.displayName.trim() ||
          resolveInstanceSwitcherLabel(
            entry.instance,
            allEnabled,
            t(entry.meta.shortNameKey),
          ).label,
        provider: t(entry.meta.shortNameKey),
        providerKind: entry.instance.providerKind,
        accentColor: entry.instance.accentColor,
        dotClass: readinessBadgeSpec(entry.readiness.kind).dotClass,
        defaultModelId: preset.modelId,
        defaultReasoningEffort: preset.reasoningEffort,
      };
    }),
    disabled: slotProps.disabled,
    onSelectInstance: (option) => {
      const nextModelId = option.defaultModelId ?? null;
      const nextReasoningEffort = option.defaultReasoningEffort ?? null;
      onChange({
        ...value,
        instanceId: option.instanceId,
        modelId: nextModelId,
        reasoningEffort: nextReasoningEffort,
      });
      if (shouldPersistCreatePresets) {
        void persistStickyWorkspaceAndProviderPresets({
          workspaceId: value.workspaceId,
          instanceId: option.instanceId,
          modelId: nextModelId,
          permissionMode: value.permissionMode,
          reasoningEffort: nextReasoningEffort,
          updateWorkspace: true,
          updateProviderModelAndEffort: true,
          queryClient,
        });
      }
    },
  };

  return (
    <div className="relative flex w-full flex-col rounded-2xl bg-surface shadow-composer-soft">
      <HomeHeaderControls
        workspaces={slotProps.workspaces}
        activeWorkspace={activeWorkspace}
        workspaceMissing={workspaceMissing}
        hostActionsAvailable={slotProps.hostActionsAvailable}
        activeInstance={resolvedEntry}
        activeShortName={activeShortName}
        needsSetup={false}
        noticeVisible={false}
        noticeText=""
        worktreeSelection={worktreeSelection}
        worktreeDisabled={slotProps.disabled}
        onChangeWorktreeSelection={(next) => {
          onChange({
            ...value,
            worktreeConfig: selectionToWorktreeConfig(next),
          });
        }}
        onSelectWorkspace={(workspaceId) => {
          onChange(
            applyScheduleWorkspaceSwitch({
              value,
              isEditing,
              workspaceId,
              workspaces: slotProps.workspaces,
              fallbackInstance: resolvedEntry,
              enabledInstances: slotProps.enabledInstances,
              settings: useSettingsStore.getState().settings,
              queryClient,
            }),
          );
        }}
        onOpenWorkspacePicker={() => openAddRepositoryDialog()}
        onRelocateWorkspace={(id) => void relocateWorkspaceWithPicker(id)}
        onOpenProviderSettings={slotProps.onOpenProviderSettings}
      />

      <ComposerTray
        editorKey={slotProps.editorKey}
        editorRef={slotProps.composerEditorRef}
        workspacePath={existingWorktreePath ?? activeWorkspace?.path ?? null}
        workspaceId={activeWorkspace?.id ?? null}
        worktreePath={existingWorktreePath}
        workspaceAvailable={Boolean(activeWorkspace?.available)}
        providerSettings={buildInstanceProviderSettings(resolvedEntry.instance)}
        providerCapabilities={resolvedEntry.capabilities}
        allowCompactCommand={false}
        providerLabel={activeShortName}
        providerDotClass={activeBadge.dotClass}
        permissionMode={value.permissionMode}
        modelId={value.modelId}
        reasoningEffort={value.reasoningEffort}
        draft={value.prompt}
        richDraft={
          value.richDraft &&
          (value.richDraft.editorStateJson.length > 0 ||
            hasRichDraftTokens(value.richDraft))
            ? value.richDraft
            : null
        }
        placeholder={slotProps.placeholder}
        ariaLabel={slotProps.ariaLabel}
        minRows={2}
        submitOnEnter={false}
        referenceInserterEnabled
        plusDisabled={slotProps.disabled}
        permissionDisabled={slotProps.disabled}
        modelDisabled={slotProps.disabled}
        shortcutsEnabled={false}
        providerSwitcher={providerSwitcher}
        className="relative flex flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
        errorMessage={slotProps.errorMessage}
        errorTestId="schedule-composer-error"
        errorPaddingClassName="pb-2"
        onDismissError={slotProps.onDismissError}
        onDraftChange={(change) => {
          onChange({
            ...value,
            prompt: change.text,
            richDraft: {
              editorStateJson: change.editorStateJson,
              references: change.references,
              ...(change.skills.length > 0 ? { skills: change.skills } : {}),
            },
          });
        }}
        onSubmit={() => {}}
        onPermissionModeChange={(permissionMode) => {
          onChange({ ...value, permissionMode });
          if (shouldPersistCreatePresets) {
            void persistStickyWorkspaceAndProviderPresets({
              workspaceId: value.workspaceId,
              instanceId: resolvedEntry.instance.id,
              modelId: value.modelId,
              permissionMode,
              updateWorkspace: true,
              updateProviderPermission: true,
              queryClient,
            });
          }
        }}
        onExecutionSettingsChange={(next) => {
          onChange({
            ...value,
            modelId: next.modelId,
            reasoningEffort: next.reasoningEffort,
          });
          if (shouldPersistCreatePresets) {
            void persistStickyWorkspaceAndProviderPresets({
              workspaceId: value.workspaceId,
              instanceId: resolvedEntry.instance.id,
              modelId: next.modelId,
              permissionMode: value.permissionMode,
              reasoningEffort: next.reasoningEffort,
              updateWorkspace: next.modelId !== value.modelId,
              updateProviderModelAndEffort: true,
              queryClient,
            });
          }
        }}
        onOpenProviderSettings={() =>
          slotProps.onOpenProviderSettings(resolvedEntry.instance.id)
        }
        submitControl={null}
      />
    </div>
  );
}

// Shell stage mounting `SchedulesView` with the shared `HomeView` composer and thread jump navigation.
export function SchedulesStage({
  onBreadcrumbChange,
}: {
  onBreadcrumbChange?: (
    items: readonly ScheduleBreadcrumbItem[] | null,
  ) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { workspaces } = useWorkspacesQuery();
  const { enabledInstances, activeInstance } = useProviderInstances();
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const schedulesResetNonce = useNavigationStore(
    (state) => state.schedulesResetNonce,
  );
  const selectThread = useNavigationStore((state) => state.selectThread);
  const openProviderSettings = useNavigationStore(
    (state) => state.openProviderSettings,
  );
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const hostActionsAvailable = isDesktopHost();

  const validateComposerBeforeSave = useCallback(
    (value: SchedulePromptComposerValue) =>
      validateScheduleComposerDraft({
        value,
        applyValidations: (validations) =>
          composerEditorRef.current?.applyReferenceValidations(validations) ??
          0,
        t,
      }),
    [t],
  );

  const resolveWorkspaceDefaults = useCallback(
    (workspaceId: string | null) => {
      const ws = workspaceId
        ? (workspaces.find((item) => item.id === workspaceId) ?? null)
        : null;
      return resolveScheduleWorkspaceDefaults({
        workspace: ws,
        fallbackInstance: activeInstance,
        enabledInstances,
        settings: useSettingsStore.getState().settings,
        queryClient,
      });
    },
    [activeInstance, enabledInstances, queryClient, workspaces],
  );

  return (
    <SchedulesView
      workspaces={workspaces}
      defaultWorkspaceId={activeWorkspaceId ?? workspaces[0]?.id ?? null}
      defaultInstanceId={activeInstance.instance.id}
      defaultModelId={activeInstance.instance.lastModelId ?? null}
      defaultReasoningEffort={
        activeInstance.instance.lastReasoningEffort ?? null
      }
      resetNonce={schedulesResetNonce}
      onBreadcrumbChange={onBreadcrumbChange}
      resolveWorkspaceDefaults={resolveWorkspaceDefaults}
      validateComposerBeforeSave={validateComposerBeforeSave}
      onOpenThread={(threadId, workspaceId) =>
        selectThread(threadId, workspaceId)
      }
      renderPromptComposer={(slotProps) => (
        <ScheduleSharedComposerSlot
          {...slotProps}
          workspaces={workspaces}
          enabledInstances={enabledInstances}
          fallbackInstance={activeInstance}
          hostActionsAvailable={hostActionsAvailable}
          composerEditorRef={composerEditorRef}
          onOpenProviderSettings={openProviderSettings}
        />
      )}
    />
  );
}
