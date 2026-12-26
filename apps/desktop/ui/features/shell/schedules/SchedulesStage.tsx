/**
 * Shell composition adapter connecting the isolated `features/schedules` domain
 * to the exact shared `HomeHeaderControls` + `ComposerTray` prompt editor from `HomeView`.
 */

import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import { buildInstanceProviderSettings } from "@/features/providers/providerDescriptorUi";
import {
  readinessBadgeSpec,
  useProviderInstances,
} from "@/features/providers/status";
import {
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
import { useWorkspacesQuery } from "@/features/workspace/useWorkspaces";
import {
  openWorkspaceWithPicker,
  relocateWorkspaceWithPicker,
} from "@/features/workspace/workspaceCommands";
import {
  buildWorkspaceInstanceScopeKey,
  clampGlobalSeedPermissionMode,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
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
    composerEditorRef: React.MutableRefObject<ComposerEditorHandle | null>;
    onOpenProviderSettings: (instanceId: string) => void;
  },
) {
  const { t } = useTranslation();
  const { value, onChange } = slotProps;
  const activeWorkspace =
    slotProps.workspaces.find((ws) => ws.id === value.workspaceId) ?? null;
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const resolvedEntry =
    slotProps.enabledInstances.find(
      (entry) => entry.instance.id === value.instanceId,
    ) ?? slotProps.fallbackInstance;
  const activeShortName = resolvedEntry.instance.displayName;
  const activeBadge = readinessBadgeSpec(resolvedEntry.readiness.kind);
  const worktreeSelection = worktreeConfigToSelection(value.worktreeConfig);
  const existingWorktreePath =
    value.worktreeConfig.mode === "existing_worktree"
      ? value.worktreeConfig.worktreePath
      : null;
  const providerSwitcher: ProviderInstanceSwitchControl = {
    currentInstanceId: resolvedEntry.instance.id,
    options: slotProps.enabledInstances.map((entry) => ({
      instanceId: entry.instance.id,
      displayName: entry.instance.displayName,
      provider: t(entry.meta.shortNameKey),
      providerKind: entry.instance.providerKind,
      accentColor: entry.instance.accentColor,
      dotClass: readinessBadgeSpec(entry.readiness.kind).dotClass,
      defaultModelId: entry.instance.lastModelId,
      defaultReasoningEffort: entry.instance.lastReasoningEffort,
    })),
    disabled: slotProps.disabled,
    onSelectInstance: (option) => {
      onChange({
        ...value,
        instanceId: option.instanceId,
        modelId: option.defaultModelId ?? null,
        reasoningEffort: option.defaultReasoningEffort ?? null,
      });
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
          const targetWs =
            slotProps.workspaces.find((ws) => ws.id === workspaceId) ?? null;
          const wsInstance = targetWs?.defaultInstanceId
            ? slotProps.enabledInstances.find(
                (entry) => entry.instance.id === targetWs.defaultInstanceId,
              )
            : undefined;
          const nextEntry = wsInstance ?? resolvedEntry;
          const nextInstanceId = nextEntry.instance.id;
          const workspaceEfforts =
            useSettingsStore.getState().settings.workspaceReasoningEfforts;
          const scopedEffort =
            workspaceEfforts[
              buildWorkspaceInstanceScopeKey(workspaceId, nextInstanceId)
            ];
          onChange({
            ...value,
            workspaceId,
            worktreeConfig: { mode: "workspace_root" },
            instanceId: nextInstanceId,
            permissionMode: clampGlobalSeedPermissionMode(
              targetWs?.defaultPermissionMode ??
                nextEntry.instance.lastPermissionMode,
            ),
            modelId:
              targetWs?.defaultModelId ??
              nextEntry.instance.lastModelId ??
              null,
            reasoningEffort:
              scopedEffort ?? nextEntry.instance.lastReasoningEffort ?? null,
          });
        }}
        onOpenWorkspacePicker={() => void openWorkspaceWithPicker()}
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
          (value.richDraft.editorStateJson ||
            value.richDraft.references.length > 0)
            ? {
                editorStateJson: value.richDraft.editorStateJson ?? "",
                references: value.richDraft.references,
              }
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
            },
          });
        }}
        onSubmit={() => {}}
        onPermissionModeChange={(permissionMode) => {
          onChange({ ...value, permissionMode });
        }}
        onExecutionSettingsChange={(next) => {
          onChange({
            ...value,
            modelId: next.modelId,
            reasoningEffort: next.reasoningEffort,
          });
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
export function SchedulesStage() {
  const { t } = useTranslation();
  const { workspaces } = useWorkspacesQuery();
  const { enabledInstances, activeInstance } = useProviderInstances();
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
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
      const wsEntry = ws?.defaultInstanceId
        ? enabledInstances.find(
            (entry) => entry.instance.id === ws.defaultInstanceId,
          )
        : undefined;
      const targetEntry = wsEntry ?? activeInstance;
      const workspaceEfforts =
        useSettingsStore.getState().settings.workspaceReasoningEfforts;
      const scopedEffort = workspaceId
        ? workspaceEfforts[
            buildWorkspaceInstanceScopeKey(workspaceId, targetEntry.instance.id)
          ]
        : undefined;
      return {
        instanceId: targetEntry.instance.id,
        permissionMode: clampGlobalSeedPermissionMode(
          ws?.defaultPermissionMode ?? targetEntry.instance.lastPermissionMode,
        ),
        modelId: ws?.defaultModelId ?? targetEntry.instance.lastModelId ?? null,
        reasoningEffort:
          scopedEffort ?? targetEntry.instance.lastReasoningEffort ?? null,
      };
    },
    [activeInstance, enabledInstances, workspaces],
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
