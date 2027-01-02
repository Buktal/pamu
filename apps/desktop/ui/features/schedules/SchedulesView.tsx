/**
 * Root view for the local scheduled tasks workbench inside the main shell stage.
 * Switches cleanly between the task list and the push-in editor/history detail screen,
 * accepting an injected shared prompt composer slot from `features/shell/schedules/`.
 */

import type { Workspace } from "@pamu/contracts";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SettingsPageContainer } from "@/components/SettingsLayout";
import { ScheduleEditorSection } from "./ScheduleEditorSection";
import { SchedulesListSection } from "./SchedulesListSection";
import type {
  ScheduleBreadcrumbItem,
  SchedulePromptComposerProps,
  SchedulePromptComposerValue,
} from "./schedulesModel";
import { useSchedulesController } from "./useScheduleEditorState";

export interface SchedulesViewProps {
  workspaces: readonly Workspace[];
  defaultWorkspaceId: string | null;
  defaultInstanceId: string;
  defaultModelId: string | null;
  defaultReasoningEffort: string | null;
  resetNonce?: number;
  onBreadcrumbChange?: (
    items: readonly ScheduleBreadcrumbItem[] | null,
  ) => void;
  resolveWorkspaceDefaults?: (workspaceId: string | null) => {
    instanceId: string;
    permissionMode: import("@pamu/contracts").PermissionMode;
    modelId: string | null;
    reasoningEffort: string | null;
  };
  renderPromptComposer: (props: SchedulePromptComposerProps) => ReactNode;
  validateComposerBeforeSave?: (
    value: SchedulePromptComposerValue,
  ) => Promise<string | null>;
  onOpenThread: (threadId: string, workspaceId: string) => void;
}

// Primary scheduled tasks view combining list management, editor configuration, run history, and deletion dialog.
export function SchedulesView(props: SchedulesViewProps) {
  const { t } = useTranslation();
  const ctrl = useSchedulesController({
    defaultWorkspaceId: props.defaultWorkspaceId,
    defaultInstanceId: props.defaultInstanceId,
    defaultModelId: props.defaultModelId,
    defaultReasoningEffort: props.defaultReasoningEffort,
    resetNonce: props.resetNonce,
    onBreadcrumbChange: props.onBreadcrumbChange,
    resolveWorkspaceDefaults: props.resolveWorkspaceDefaults,
    validateComposerBeforeSave: props.validateComposerBeforeSave,
  });

  return (
    <div
      data-testid="schedules-view"
      className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-6 py-7 [scrollbar-gutter:stable]"
    >
      <SettingsPageContainer>
        {ctrl.editorDraft ? (
          <ScheduleEditorSection
            draft={ctrl.editorDraft}
            activeTask={ctrl.activeTask}
            editorNonce={ctrl.editorNonce}
            detailTab={ctrl.detailTab}
            runs={ctrl.runs}
            runsLoading={ctrl.runsLoading}
            formError={ctrl.formError}
            isDirty={ctrl.isDirty}
            saving={ctrl.saving}
            running={
              ctrl.activeTask !== null &&
              (ctrl.runningTaskId === ctrl.activeTask.id ||
                ctrl.activeTask.lastRunStatus === "running")
            }
            renderPromptComposer={props.renderPromptComposer}
            onChangeDraft={ctrl.setEditorDraft}
            onDismissError={() => ctrl.setFormError(null)}
            onChangeDetailTab={ctrl.setDetailTab}
            onBack={ctrl.closeEditor}
            onSave={() => void ctrl.handleSave()}
            onRunNow={(task) => void ctrl.handleRunNow(task)}
            onOpenThread={props.onOpenThread}
          />
        ) : (
          <SchedulesListSection
            tasks={ctrl.tasks}
            filteredTasks={ctrl.filteredTasks}
            enabledCount={ctrl.enabledCount}
            workspaces={props.workspaces}
            loading={ctrl.loading}
            refreshing={ctrl.refreshing}
            showCloseToTrayWarning={ctrl.showCloseToTrayWarning}
            searchQuery={ctrl.searchQuery}
            workspaceFilter={ctrl.workspaceFilter}
            statusFilter={ctrl.statusFilter}
            runningTaskId={ctrl.runningTaskId}
            togglingTaskIds={ctrl.togglingTaskIds}
            onSearchChange={ctrl.setSearchQuery}
            onWorkspaceFilterChange={ctrl.setWorkspaceFilter}
            onStatusFilterChange={ctrl.setStatusFilter}
            onRefresh={ctrl.refresh}
            onCreate={() => ctrl.openCreate()}
            onCreateFromTemplate={(tpl) => ctrl.openCreate(tpl)}
            onEdit={ctrl.openEdit}
            onToggle={ctrl.handleToggle}
            onRunNow={ctrl.handleRunNow}
            onRequestDelete={ctrl.setPendingDelete}
            onEnableCloseToTray={() => void ctrl.handleEnableCloseToTray()}
          />
        )}
      </SettingsPageContainer>

      <ConfirmDialog
        open={ctrl.pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !ctrl.deleting) ctrl.setPendingDelete(null);
        }}
        tone="destructive"
        locked={ctrl.deleting}
        busy={ctrl.deleting}
        title={t("schedules.deleteDialogTitle")}
        description={t("schedules.deleteDialogDescription", {
          title: ctrl.pendingDelete?.title ?? "",
        })}
        contentTestId="schedules-delete-dialog"
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={ctrl.deleting}
              onClick={() => ctrl.setPendingDelete(null)}
            >
              {t("schedules.deleteCancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="schedules-confirm-delete-button"
              disabled={ctrl.deleting}
              onClick={() => void ctrl.handleConfirmDelete()}
            >
              {t("schedules.deleteConfirm")}
            </Button>
          </>
        }
      />
    </div>
  );
}
