/**
 * Host-mounted checkpoint restore preview and external-modification conflict resolution modal.
 * Collects current execution-root dirty paths on open and scope switch, groups files into `safe`
 * (checked by default), `external_modified` / `unsaved_in_editor` (unchecked by default with
 * inline conflict reasons and secondary overwrite-confirmation gate), and `unavailable` (disabled),
 * embeds inline dual-mode `<CodeView type="diff" />` inspection, handles TOCTOU preview refreshes,
 * locks dismissal during submission, and exports `CheckpointRestoreDialogBody` for static tests.
 */
import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CheckpointRestorePreviewFile,
  CheckpointRestoreScope,
} from "@pamu/contracts";
import { AlertCircle, AlertTriangle, RefreshCw, Undo2 } from "lucide-react";
import { useEffect, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useThreadProjection } from "@/agent/projection";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { useModalScope } from "@/state";
import {
  RestoreFileGroupSection,
  RestorePreviewFileRow,
} from "./CheckpointRestoreFileList";
import {
  checkpointRestoreDialogStore,
  useCheckpointRestoreDialogStore,
} from "./checkpointRestoreDialogStore";
import {
  canSubmitCheckpointRestore,
  formatCheckpointErrorWithId,
  getRestoreBlockedReasonKey,
  getSelectedConflictPaths,
  groupCheckpointRestoreFiles,
  hasLaterRestorableCheckpoint,
  type ParsedCheckpointError,
} from "./checkpointRestoreModel";

export interface CheckpointRestoreDialogBodyProps {
  scope: CheckpointRestoreScope;
  cumulativeAvailable: boolean;
  preview: CheckpointRestorePreview | null;
  previewLoading: boolean;
  previewError: ParsedCheckpointError | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  submitError: ParsedCheckpointError | null;
  toctouRefreshed: boolean;
  expandedDiffPath: string | null;
  inlineDiffMode: CheckpointDiffMode;
  inlineDiffCache: Record<string, CheckpointDiffResult>;
  inlineDiffLoading: boolean;
  inlineDiffError: string | null;
  onScopeChange: (scope: CheckpointRestoreScope) => void;
  onRetryPreview: () => void;
  onToggleFile: (path: string) => void;
  onSetAllSafeSelected: (checked: boolean) => void;
  onConfirmOverwriteChange: (confirmed: boolean) => void;
  onToggleExpandedDiff: (path: string) => void;
  onInlineDiffModeChange: (mode: CheckpointDiffMode) => void;
  onRetryInlineDiff: () => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Renders the dialog header with title, description, and optional `turn` / `cumulative` scope switcher.
function RestoreDialogHeader({
  scope,
  cumulativeAvailable,
  includedTurnCount,
  submitting,
  onScopeChange,
}: {
  scope: CheckpointRestoreScope;
  cumulativeAvailable: boolean;
  includedTurnCount: number;
  submitting: boolean;
  onScopeChange: (scope: CheckpointRestoreScope) => void;
}) {
  const { t } = useTranslation();
  const showScopeToggle =
    cumulativeAvailable || scope === "cumulative" || includedTurnCount > 1;

  return (
    <DialogHeader className="shrink-0 gap-2 border-b border-border-subtle px-5 py-4 pr-12">
      <div className="flex flex-col gap-1">
        <AppDialogTitle className="text-ui-lg font-semibold">
          {t("checkpoints.restoreDialogTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("checkpoints.restoreDialogDescription")}
        </AppDialogDescription>
      </div>
      {showScopeToggle && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2">
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("checkpoints.restoreScopeLabel")}
            </span>
            <ToggleGroup
              data-testid="checkpoint-restore-scope-toggle"
              value={[scope]}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen === "turn" || chosen === "cumulative") {
                  onScopeChange(chosen);
                }
              }}
              spacing={0}
              className="rounded-lg border border-border-subtle bg-surface p-0.5"
            >
              <ToggleGroupItem
                value="turn"
                disabled={submitting}
                className={cn(
                  "h-6 rounded-md px-2.5 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  scope === "turn" && "bg-selected text-foreground",
                )}
              >
                {t("checkpoints.restoreScopeTurn")}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="cumulative"
                disabled={submitting}
                className={cn(
                  "h-6 rounded-md px-2.5 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  scope === "cumulative" && "bg-selected text-foreground",
                )}
              >
                {t("checkpoints.restoreScopeCumulative")}
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
          {scope === "cumulative" && includedTurnCount > 1 && (
            <span className="text-ui-xs text-muted-foreground">
              {t("checkpoints.restoreScopeCumulativeHint", {
                count: includedTurnCount,
              })}
            </span>
          )}
        </div>
      )}
    </DialogHeader>
  );
}

// Renders the inline secondary overwrite-confirmation checkbox required whenever conflict files are selected.
function RestoreOverwriteConfirmGate({
  conflictCount,
  checked,
  submitting,
  onCheckedChange,
}: {
  conflictCount: number;
  checked: boolean;
  submitting: boolean;
  onCheckedChange: (confirmed: boolean) => void;
}) {
  const { t } = useTranslation();
  const checkboxId = useId();
  if (conflictCount === 0) return null;

  return (
    <label
      htmlFor={checkboxId}
      data-testid="checkpoint-restore-overwrite-gate"
      className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-warning bg-warning-surface px-3 py-2.5 text-ui-sm text-warning-surface-foreground"
    >
      <Checkbox
        id={checkboxId}
        data-testid="checkpoint-restore-overwrite-checkbox"
        checked={checked}
        disabled={submitting}
        onCheckedChange={(next) => onCheckedChange(Boolean(next))}
        className="mt-0.5"
      />
      <span className="leading-snug">
        {t("checkpoints.restoreOverwriteConfirmLabel", {
          count: conflictCount,
        })}
      </span>
    </label>
  );
}

// Renders the sticky dialog footer with inline secondary conflict-overwrite confirmation and action buttons.
function RestoreDialogFooter({
  preview,
  selectedPaths,
  confirmOverwriteConflicts,
  submitting,
  loading,
  onConfirmOverwriteChange,
  onCancel,
  onSubmit,
}: {
  preview: CheckpointRestorePreview | null;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  loading: boolean;
  onConfirmOverwriteChange: (confirmed: boolean) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const selectedConflictCount = preview
    ? getSelectedConflictPaths(preview.files, selectedPaths).length
    : 0;
  const selectableCount = preview
    ? preview.files.filter((file) => file.classification !== "unavailable")
        .length
    : 0;
  const canSubmit = canSubmitCheckpointRestore({
    preview,
    selectedPaths,
    confirmOverwriteConflicts,
    submitting,
    loading,
  });

  return (
    <div className="flex shrink-0 flex-col gap-3 border-t border-border-subtle bg-panel px-5 py-3.5">
      <RestoreOverwriteConfirmGate
        conflictCount={selectedConflictCount}
        checked={confirmOverwriteConflicts}
        submitting={submitting}
        onCheckedChange={onConfirmOverwriteChange}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-ui-xs text-muted-foreground tabular-nums">
          {preview
            ? t("checkpoints.restoreSelectionSummary", {
                selected: selectedPaths.size,
                total: selectableCount,
              })
            : ""}
        </span>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={onCancel}
          >
            {t("checkpoints.restoreCancel")}
          </Button>
          <Button
            type="button"
            variant={selectedConflictCount > 0 ? "destructive" : "default"}
            size="sm"
            data-testid="checkpoint-restore-submit-button"
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("checkpoints.restoreSubmittingAction")}</span>
              </>
            ) : (
              <>
                <Undo2 data-icon="inline-start" />
                <span>
                  {selectedPaths.size > 0
                    ? t("checkpoints.restoreConfirmAction", {
                        count: selectedPaths.size,
                      })
                    : t("checkpoints.restoreConfirmActionEmpty")}
                </span>
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

// Renders top status alerts (TOCTOU refresh notice, blocked reason, submit failure with Pamu Error ID).
function RestoreDialogAlerts({
  toctouRefreshed,
  preview,
  submitError,
}: {
  toctouRefreshed: boolean;
  preview: CheckpointRestorePreview | null;
  submitError: ParsedCheckpointError | null;
}) {
  const { t } = useTranslation();
  const submitErrorIdText = submitError?.errorId
    ? t("checkpoints.restoreErrorIdLabel", { errorId: submitError.errorId })
    : null;

  return (
    <>
      {toctouRefreshed && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          data-testid="checkpoint-restore-toctou-notice"
          title={t("checkpoints.restoreToctouNoticeTitle")}
          description={t("checkpoints.restoreToctouNoticeDescription")}
        />
      )}

      {preview?.blockedReason && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          data-testid="checkpoint-restore-blocked-alert"
          description={t(getRestoreBlockedReasonKey(preview.blockedReason))}
        />
      )}

      {submitError && (
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          data-testid="checkpoint-restore-submit-error"
          title={t("checkpoints.restoreErrorTitle")}
          description={formatCheckpointErrorWithId(
            submitError.message,
            submitErrorIdText,
          )}
        />
      )}
    </>
  );
}

// Renders the grouped `safe`, `conflicts`, and `unavailable` preview lists with safe-group bulk toggle.
function RestoreDialogFileGroups({
  preview,
  selectedPaths,
  submitting,
  onSetAllSafeSelected,
  renderRow,
}: {
  preview: CheckpointRestorePreview;
  selectedPaths: ReadonlySet<string>;
  submitting: boolean;
  onSetAllSafeSelected: (checked: boolean) => void;
  renderRow: (file: CheckpointRestorePreviewFile) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const grouped = useMemo(
    () => groupCheckpointRestoreFiles(preview.files),
    [preview.files],
  );
  const allSafeSelected =
    grouped.safe.length > 0 &&
    grouped.safe.every((file) => selectedPaths.has(file.path));

  return (
    <>
      <RestoreFileGroupSection
        testId="checkpoint-restore-group-safe"
        title={t("checkpoints.restoreGroupSafeTitle", {
          count: grouped.safe.length,
        })}
        hint={t("checkpoints.restoreGroupSafeHint")}
        tone="neutral"
        files={grouped.safe}
        headerAction={
          grouped.safe.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={submitting}
              onClick={() => onSetAllSafeSelected(!allSafeSelected)}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              {allSafeSelected
                ? t("checkpoints.restoreClearSafe")
                : t("checkpoints.restoreSelectAllSafe")}
            </Button>
          ) : undefined
        }
        renderRow={renderRow}
      />

      <RestoreFileGroupSection
        testId="checkpoint-restore-group-conflicts"
        title={t("checkpoints.restoreGroupConflictsTitle", {
          count: grouped.conflicts.length,
        })}
        hint={t("checkpoints.restoreGroupConflictsHint")}
        tone="warning"
        files={grouped.conflicts}
        renderRow={renderRow}
      />

      <RestoreFileGroupSection
        testId="checkpoint-restore-group-unavailable"
        title={t("checkpoints.restoreGroupUnavailableTitle", {
          count: grouped.unavailable.length,
        })}
        hint={t("checkpoints.restoreGroupUnavailableHint")}
        tone="neutral"
        files={grouped.unavailable}
        renderRow={renderRow}
      />
    </>
  );
}

// Renders the loading, preview-error, grouped file list, or empty-preview body state.
function RestoreDialogPreviewContent(props: {
  preview: CheckpointRestorePreview | null;
  previewLoading: boolean;
  previewError: ParsedCheckpointError | null;
  selectedPaths: ReadonlySet<string>;
  submitting: boolean;
  onRetryPreview: () => void;
  onSetAllSafeSelected: (checked: boolean) => void;
  renderRow: (file: CheckpointRestorePreviewFile) => React.ReactNode;
}) {
  const { t } = useTranslation();
  if (props.previewLoading) {
    return (
      <div
        data-testid="checkpoint-restore-loading"
        className="flex min-h-40 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <span>{t("checkpoints.restoreLoadingPreview")}</span>
      </div>
    );
  }
  if (props.previewError) {
    const errorIdText = props.previewError.errorId
      ? t("checkpoints.restoreErrorIdLabel", {
          errorId: props.previewError.errorId,
        })
      : null;
    return (
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        data-testid="checkpoint-restore-preview-error"
        title={t("checkpoints.restorePreviewErrorTitle")}
        description={formatCheckpointErrorWithId(
          props.previewError.message,
          errorIdText,
        )}
        action={
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="checkpoint-restore-preview-retry"
            onClick={props.onRetryPreview}
          >
            <RefreshCw />
            <span>{t("checkpoints.restorePreviewRetry")}</span>
          </Button>
        }
      />
    );
  }
  if (props.preview && props.preview.files.length > 0) {
    return (
      <RestoreDialogFileGroups
        preview={props.preview}
        selectedPaths={props.selectedPaths}
        submitting={props.submitting}
        onSetAllSafeSelected={props.onSetAllSafeSelected}
        renderRow={props.renderRow}
      />
    );
  }
  return (
    <p className="py-8 text-center text-ui-sm text-muted-foreground">
      {t("checkpoints.restoreEmptyPreview")}
    </p>
  );
}

// Pure dialog body for checkpoint restore preview & conflict confirmation, exported for static tests.
export function CheckpointRestoreDialogBody(
  props: CheckpointRestoreDialogBodyProps,
) {
  const { preview, previewLoading, previewError, selectedPaths, submitting } =
    props;

  const renderRow = (file: CheckpointRestorePreviewFile) => (
    <RestorePreviewFileRow
      key={file.path}
      file={file}
      scope={props.scope}
      checked={selectedPaths.has(file.path)}
      submitting={submitting}
      expanded={props.expandedDiffPath === file.path}
      inlineDiffMode={props.inlineDiffMode}
      inlineDiffCache={props.inlineDiffCache}
      inlineDiffLoading={props.inlineDiffLoading}
      inlineDiffError={props.inlineDiffError}
      onToggleFile={props.onToggleFile}
      onToggleExpandedDiff={props.onToggleExpandedDiff}
      onInlineDiffModeChange={props.onInlineDiffModeChange}
      onRetryInlineDiff={props.onRetryInlineDiff}
    />
  );

  return (
    <div
      data-testid="checkpoint-restore-dialog-body"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <RestoreDialogHeader
        scope={props.scope}
        cumulativeAvailable={props.cumulativeAvailable}
        includedTurnCount={preview?.includedTurnIds.length ?? 0}
        submitting={submitting}
        onScopeChange={props.onScopeChange}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
        <RestoreDialogAlerts
          toctouRefreshed={props.toctouRefreshed}
          preview={preview}
          submitError={props.submitError}
        />

        <RestoreDialogPreviewContent
          preview={preview}
          previewLoading={previewLoading}
          previewError={previewError}
          selectedPaths={selectedPaths}
          submitting={submitting}
          onRetryPreview={props.onRetryPreview}
          onSetAllSafeSelected={props.onSetAllSafeSelected}
          renderRow={renderRow}
        />
      </div>

      <RestoreDialogFooter
        preview={preview}
        selectedPaths={selectedPaths}
        confirmOverwriteConflicts={props.confirmOverwriteConflicts}
        submitting={submitting}
        loading={previewLoading}
        onConfirmOverwriteChange={props.onConfirmOverwriteChange}
        onCancel={props.onCancel}
        onSubmit={props.onSubmit}
      />
    </div>
  );
}

// Store-connected checkpoint restore dialog mounted once at the shell root (`ShellDialogsHost`).
export function CheckpointRestoreDialog() {
  const { t } = useTranslation();
  const state = useCheckpointRestoreDialogStore((store) => store);
  useModalScope("checkpoint-restore-dialog", state.open);

  const threadId = state.request?.threadId ?? null;
  const turnId = state.request?.turnId ?? null;
  const executionRoot = state.request?.executionRoot ?? "";
  const projection = useThreadProjection(threadId);
  const cumulativeAvailable = useMemo(() => {
    if (!turnId || !executionRoot) return false;
    return hasLaterRestorableCheckpoint(
      projection?.snapshot?.turns ?? [],
      turnId,
      executionRoot,
    );
  }, [executionRoot, projection?.snapshot?.turns, turnId]);

  // Fetches a fresh restore preview whenever the dialog opens for a target `(threadId, turnId)`.
  useEffect(() => {
    if (!state.open || !threadId || !turnId) return;
    void checkpointRestoreDialogStore.getState().loadPreview();
  }, [state.open, threadId, turnId]);

  return (
    <Dialog
      open={state.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) state.requestClose();
      }}
    >
      <AppDialogContent
        showCloseButton={!state.submitting}
        aria-label={t("checkpoints.restoreDialogAriaLabel")}
        className="flex h-[min(82vh,46rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <CheckpointRestoreDialogBody
          scope={state.request?.scope ?? "turn"}
          cumulativeAvailable={cumulativeAvailable}
          preview={state.preview}
          previewLoading={state.previewLoading}
          previewError={state.previewError}
          selectedPaths={state.selectedPaths}
          confirmOverwriteConflicts={state.confirmOverwriteConflicts}
          submitting={state.submitting}
          submitError={state.submitError}
          toctouRefreshed={state.toctouRefreshed}
          expandedDiffPath={state.expandedDiffPath}
          inlineDiffMode={state.inlineDiffMode}
          inlineDiffCache={state.inlineDiffCache}
          inlineDiffLoading={state.inlineDiffLoading}
          inlineDiffError={state.inlineDiffError}
          onScopeChange={(scope) => void state.setScope(scope)}
          onRetryPreview={() => void state.loadPreview()}
          onToggleFile={(path) => state.toggleFileSelection(path)}
          onSetAllSafeSelected={(checked) => state.setAllSafeSelected(checked)}
          onConfirmOverwriteChange={(confirmed) =>
            state.setConfirmOverwriteConflicts(confirmed)
          }
          onToggleExpandedDiff={(path) =>
            void state.toggleExpandedDiffPath(path)
          }
          onInlineDiffModeChange={(mode) => void state.setInlineDiffMode(mode)}
          onRetryInlineDiff={() => void state.retryInlineDiff()}
          onSubmit={() => void state.submitRestore()}
          onCancel={() => state.requestClose()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
