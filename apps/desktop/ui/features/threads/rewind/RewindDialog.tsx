/**
 * Host-mounted unified non-destructive rewind dialog reachable from both user-turn
 * edit controls and checkpoint restore cards. Combines recovery mode selection,
 * Git destination choice, embedded cumulative checkpoint restore preview with
 * TOCTOU conflict protection, and `"Load prompt only"` fallback.
 */

import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CheckpointRestorePreviewFile,
  CheckpointRestoreScope,
  ForkThreadTarget,
} from "@pamu/contracts";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Dialog } from "@/components/ui/dialog";
import {
  RestoreDialogAlerts,
  RestoreDialogPreviewContent,
} from "@/features/threads/checkpoints/CheckpointRestoreDialog";
import { RestorePreviewFileRow } from "@/features/threads/checkpoints/CheckpointRestoreFileList";
import {
  isCheckpointRestoreActiveForRoot,
  useCheckpointRestoreDialogStore,
} from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import {
  hasLaterRestorableCheckpoint,
  type ParsedCheckpointError,
} from "@/features/threads/checkpoints/checkpointRestoreModel";
import {
  RewindDestinationSection,
  RewindDialogFooter,
  RewindModeSelector,
} from "./RewindDialogSections";
import { rewindDialogStore, useRewindDialogStore } from "./rewindDialogStore";
import {
  evaluateRewindAvailability,
  type RewindAvailability,
  type RewindMode,
} from "./rewindModel";

export interface RewindDialogBodyProps {
  mode: RewindMode;
  target: ForkThreadTarget;
  scope: CheckpointRestoreScope;
  availability: RewindAvailability;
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
  hasLoadPromptOnly: boolean;
  onModeChange: (mode: RewindMode) => void;
  onTargetChange: (target: ForkThreadTarget) => void;
  onScopeChange: (scope: CheckpointRestoreScope) => void;
  onRetryPreview: () => void;
  onToggleFile: (path: string) => void;
  onSetAllSafeSelected: (checked: boolean) => void;
  onConfirmOverwriteChange: (confirmed: boolean) => void;
  onToggleExpandedDiff: (path: string) => void;
  onInlineDiffModeChange: (mode: CheckpointDiffMode) => void;
  onRetryInlineDiff: () => void;
  onLoadPromptOnly: () => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Pure presentational dialog body exported for static SSR/markup tests.
export function RewindDialogBody(props: RewindDialogBodyProps) {
  const { t } = useTranslation();
  const involvesFiles = props.mode !== "conversation_only";
  const showFilesOnlyScopeToggle =
    props.mode === "files_only" &&
    (props.cumulativeAvailable ||
      (props.preview?.includedTurnIds.length ?? 0) > 1);
  const renderRow = (file: CheckpointRestorePreviewFile) => (
    <RestorePreviewFileRow
      key={file.path}
      file={file}
      scope={props.scope}
      checked={props.selectedPaths.has(file.path)}
      submitting={props.submitting}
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
      data-testid="rewind-dialog-body"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <AppDialogHeader flush className="shrink-0 gap-1">
        <AppDialogTitle>{t("thread.rewindDialogTitle")}</AppDialogTitle>
        <AppDialogDescription>
          {t("thread.rewindDialogDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-3.5 px-5 py-4 [scrollbar-gutter:auto]">
        <RewindModeSelector
          mode={props.mode}
          availability={props.availability}
          submitting={props.submitting}
          onModeChange={props.onModeChange}
        />

        <RewindDestinationSection
          mode={props.mode}
          target={props.target}
          isGitRepo={props.availability.isGitRepo}
          isFirstTurn={props.availability.isFirstTurn}
          currentRootBlockedByRestore={
            props.mode === "conversation_and_files" &&
            props.availability.filesUnavailableReason === "restore_in_progress"
          }
          submitting={props.submitting}
          onTargetChange={props.onTargetChange}
        />

        {showFilesOnlyScopeToggle && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t("checkpoints.restoreScopeLabel")}
            </span>
            <SegmentedControl
              value={props.scope}
              onValueChange={props.onScopeChange}
              size="xs"
              testId="rewind-files-scope-toggle"
              ariaLabel={t("checkpoints.restoreScopeLabel")}
              options={[
                {
                  value: "turn",
                  label: t("checkpoints.restoreScopeTurn"),
                  disabled: props.submitting,
                },
                {
                  value: "cumulative",
                  label: t("checkpoints.restoreScopeCumulative"),
                  disabled: props.submitting,
                },
              ]}
            />
          </div>
        )}

        <RestoreDialogAlerts
          toctouRefreshed={props.toctouRefreshed}
          preview={involvesFiles ? props.preview : null}
          submitError={props.submitError}
          ignoreRestoreInProgress={
            props.mode === "conversation_and_files" &&
            props.target === "new_worktree" &&
            props.availability.filesUnavailableReason === "restore_in_progress"
          }
        />

        {involvesFiles && (
          <RestoreDialogPreviewContent
            preview={props.preview}
            previewLoading={props.previewLoading}
            previewError={props.previewError}
            selectedPaths={props.selectedPaths}
            submitting={props.submitting}
            onRetryPreview={props.onRetryPreview}
            onSetAllSafeSelected={props.onSetAllSafeSelected}
            renderRow={renderRow}
          />
        )}
      </AppDialogBody>

      <RewindDialogFooter
        mode={props.mode}
        target={props.target}
        scope={props.scope}
        availability={props.availability}
        preview={props.preview}
        previewLoading={props.previewLoading}
        previewError={props.previewError}
        selectedPaths={props.selectedPaths}
        confirmOverwriteConflicts={props.confirmOverwriteConflicts}
        submitting={props.submitting}
        hasLoadPromptOnly={props.hasLoadPromptOnly}
        onConfirmOverwriteChange={props.onConfirmOverwriteChange}
        onLoadPromptOnly={props.onLoadPromptOnly}
        onCancel={props.onCancel}
        onSubmit={props.onSubmit}
      />
    </div>
  );
}

// Host-mounted dialog bound to `rewindDialogStore`.
export function RewindDialog() {
  const state = useRewindDialogStore((store) => store);
  const request = state.request;
  const rootRestoreInProgress = useCheckpointRestoreDialogStore((store) =>
    request
      ? isCheckpointRestoreActiveForRoot(store, request.executionRoot)
      : false,
  );
  const restoreBlocksRequestRoot = rootRestoreInProgress && !state.submitting;
  const availability = useMemo(
    () =>
      request
        ? evaluateRewindAvailability({
            ...request,
            restoreInProgress: restoreBlocksRequestRoot,
          })
        : state.availability,
    [request, restoreBlocksRequestRoot, state.availability],
  );
  const cpTurnId = availability?.restorableCheckpoint?.turnId ?? null;
  const shouldLoadPreview =
    state.open &&
    state.mode !== "conversation_only" &&
    cpTurnId !== null &&
    state.preview === null &&
    !state.previewLoading &&
    state.previewError === null;
  const shouldForceNewWorktree = Boolean(
    state.open &&
      !state.submitting &&
      availability?.isGitRepo &&
      availability.filesUnavailableReason === "restore_in_progress" &&
      state.mode === "conversation_and_files" &&
      state.target === "current_root",
  );

  useEffect(() => {
    if (!shouldLoadPreview) return;
    void rewindDialogStore.getState().loadPreview();
  }, [shouldLoadPreview]);

  useEffect(() => {
    if (!shouldForceNewWorktree) return;
    rewindDialogStore.getState().setTarget("new_worktree");
  }, [shouldForceNewWorktree]);

  if (!state.open || !request || !availability) {
    return null;
  }

  const cumulativeAvailable = cpTurnId
    ? hasLaterRestorableCheckpoint(
        request.turns,
        cpTurnId,
        request.executionRoot,
      )
    : false;

  return (
    <Dialog
      open={state.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          rewindDialogStore.getState().requestClose();
        }
      }}
    >
      <AppDialogContent
        showCloseButton={!state.submitting}
        className="flex max-h-[min(82dvh,46rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <RewindDialogBody
          mode={state.mode}
          target={shouldForceNewWorktree ? "new_worktree" : state.target}
          scope={state.scope}
          availability={availability}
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
          hasLoadPromptOnly={Boolean(request.onLoadPromptOnly)}
          onModeChange={(mode) => rewindDialogStore.getState().setMode(mode)}
          onTargetChange={(target) =>
            rewindDialogStore.getState().setTarget(target)
          }
          onScopeChange={(scope) => {
            void rewindDialogStore.getState().setScope(scope);
          }}
          onRetryPreview={() => {
            void rewindDialogStore.getState().loadPreview();
          }}
          onToggleFile={(path) =>
            rewindDialogStore.getState().toggleFileSelection(path)
          }
          onSetAllSafeSelected={(checked) =>
            rewindDialogStore.getState().setAllSafeSelected(checked)
          }
          onConfirmOverwriteChange={(confirmed) =>
            rewindDialogStore.getState().setConfirmOverwriteConflicts(confirmed)
          }
          onToggleExpandedDiff={(path) => {
            void rewindDialogStore.getState().toggleExpandedDiffPath(path);
          }}
          onInlineDiffModeChange={(mode) => {
            void rewindDialogStore.getState().setInlineDiffMode(mode);
          }}
          onRetryInlineDiff={() => {
            void rewindDialogStore.getState().retryInlineDiff();
          }}
          onLoadPromptOnly={() => rewindDialogStore.getState().loadPromptOnly()}
          onSubmit={() => {
            void rewindDialogStore.getState().submitRewind();
          }}
          onCancel={() => rewindDialogStore.getState().requestClose()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
