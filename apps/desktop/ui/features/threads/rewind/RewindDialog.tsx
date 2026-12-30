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
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import {
  RestoreDialogAlerts,
  RestoreDialogPreviewContent,
} from "@/features/threads/checkpoints/CheckpointRestoreDialog";
import { RestorePreviewFileRow } from "@/features/threads/checkpoints/CheckpointRestoreFileList";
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
import type { RewindAvailability, RewindMode } from "./rewindModel";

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
      props.scope === "cumulative" ||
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
      className="flex max-h-[85vh] min-h-0 flex-col overflow-hidden"
    >
      <DialogHeader className="shrink-0 gap-1 border-b border-border-subtle px-5 py-4 pr-12">
        <AppDialogTitle className="text-lg font-semibold">
          {t("thread.rewindDialogTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("thread.rewindDialogDescription")}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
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
      </div>

      <RewindDialogFooter
        mode={props.mode}
        availability={props.availability}
        preview={props.preview}
        previewLoading={props.previewLoading}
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
  const availability = state.availability;
  const cpTurnId = availability?.restorableCheckpoint?.turnId ?? null;
  const shouldLoadPreview =
    state.open &&
    state.mode !== "conversation_only" &&
    cpTurnId !== null &&
    state.preview === null &&
    !state.previewLoading &&
    state.previewError === null;

  useEffect(() => {
    if (!shouldLoadPreview) return;
    void rewindDialogStore.getState().loadPreview();
  }, [shouldLoadPreview]);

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
          target={state.target}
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
