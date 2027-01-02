/**
 * Main-stage progress and 3-way failure recovery view rendered while a new managed Worktree is
 * being created from HomeView.
 * Shows the user's first prompt bubble, live creation phase & collapsible Git output, cancel action,
 * and on failure/cancellation offers Retry, Continue in main workspace, and Discard & restore draft.
 */

import { cn } from "cn";
import {
  AlertTriangle,
  ChevronRight,
  FolderGit2,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import { SettingsCard } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { THREAD_CONTENT_AXIS_CLASS } from "@/lib/utils";
import type { PendingWorktreeCreationState } from "./worktreeCreationModel";

export interface WorktreeCreationStageProps {
  creation: PendingWorktreeCreationState;
  busyAction: boolean;
  onCancel: () => void;
  onCancelSetup?: () => void;
  onSkipSetupWait?: () => void;
  onRetry: () => void;
  onContinueMain: () => void;
  onDiscardDraft: () => void;
}

// Resolves the i18n key corresponding to the current worktree creation phase.
function creationStageTitleKey(
  phase: PendingWorktreeCreationState["phase"],
  isPrCheckout: boolean,
):
  | "worktreeFlow.creationFailedTitle"
  | "worktreeFlow.creationCancelledTitle"
  | "worktreeFlow.creationRunningSetupTitle"
  | "worktreeFlow.creationStartingSessionTitle"
  | "worktreeFlow.creationPrTitle"
  | "worktreeFlow.creationCreatingTitle" {
  switch (phase) {
    case "failed":
      return "worktreeFlow.creationFailedTitle";
    case "cancelled":
      return "worktreeFlow.creationCancelledTitle";
    case "running_setup":
      return "worktreeFlow.creationRunningSetupTitle";
    case "starting_session":
      return "worktreeFlow.creationStartingSessionTitle";
    case "creating":
      return isPrCheckout
        ? "worktreeFlow.creationPrTitle"
        : "worktreeFlow.creationCreatingTitle";
  }
}

// Renders the phase status icon, localized title, and Cancel/Skip triggers for active phases.
function WorktreeCreationHeader({
  creation,
  isTerminalFailure,
  onCancel,
  onCancelSetup,
  onSkipSetupWait,
}: {
  creation: PendingWorktreeCreationState;
  isTerminalFailure: boolean;
  onCancel: () => void;
  onCancelSetup?: () => void;
  onSkipSetupWait?: () => void;
}) {
  const { t } = useTranslation();
  const title = t(
    creationStageTitleKey(creation.phase, Boolean(creation.prReference)),
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {isTerminalFailure ? (
          <AlertTriangle className="size-4 shrink-0 text-destructive-surface-foreground" />
        ) : creation.phase === "starting_session" ? (
          <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <AppSpinner className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="text-base font-medium text-foreground">{title}</span>
      </div>

      {creation.phase === "creating" && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="worktree-creation-cancel"
          disabled={creation.cancelling}
          onClick={onCancel}
          className="gap-1.5"
        >
          {creation.cancelling ? (
            <AppSpinner className="size-3" />
          ) : (
            <X className="size-3" />
          )}
          <span>
            {creation.cancelling
              ? t("worktreeFlow.creationCancellingAction")
              : t("worktreeFlow.creationCancelAction")}
          </span>
        </Button>
      )}

      {creation.phase === "running_setup" && (
        <div className="flex items-center gap-1.5">
          {onSkipSetupWait && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="worktree-setup-skip-wait"
              onClick={onSkipSetupWait}
            >
              {t("worktreeFlow.setupSkipWaitAction")}
            </Button>
          )}
          {onCancelSetup && (
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              data-testid="worktree-setup-cancel"
              disabled={Boolean(creation.cancellingSetup)}
              onClick={onCancelSetup}
              className="gap-1.5"
            >
              {creation.cancellingSetup && <AppSpinner className="size-3" />}
              <span>
                {creation.cancellingSetup
                  ? t("worktreeFlow.creationCancellingAction")
                  : t("worktreeFlow.setupCancelAction")}
              </span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// Renders collapsible raw Git command output captured during worktree creation.
function WorktreeCreationOutputSection({
  output,
  expanded,
  onToggle,
}: {
  output: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5">
      <Pressable
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="inline-flex w-fit cursor-pointer items-center gap-1 rounded-md text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3.5 transition-transform",
            expanded && "rotate-90",
          )}
        />
        <span>
          {expanded
            ? t("worktreeFlow.creationHideOutput")
            : t("worktreeFlow.creationShowOutput")}
        </span>
      </Pressable>
      <Collapsible open={expanded}>
        <SmoothCollapsibleContent>
          <pre className="max-h-56 overflow-auto rounded-lg border border-border-subtle bg-surface px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground">
            {output}
          </pre>
        </SmoothCollapsibleContent>
      </Collapsible>
    </div>
  );
}

// Renders structured error details and the 3-way recovery buttons after creation failure or cancellation.
function WorktreeCreationRecoveryFooter({
  creation,
  busyAction,
  onRetry,
  onContinueMain,
  onDiscardDraft,
}: {
  creation: PendingWorktreeCreationState;
  busyAction: boolean;
  onRetry: () => void;
  onContinueMain: () => void;
  onDiscardDraft: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3 border-t border-border-subtle pt-3">
      {creation.errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          title={creation.errorMessage}
          description={
            creation.errorId ? (
              <span className="font-mono text-xs">
                {t("worktreeFlow.creationErrorIdLabel", {
                  errorId: creation.errorId,
                })}
              </span>
            ) : undefined
          }
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          data-testid="worktree-creation-retry"
          disabled={busyAction}
          onClick={onRetry}
          className="gap-1.5"
        >
          <RotateCcw />
          <span>{t("worktreeFlow.creationRetryAction")}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="worktree-creation-continue-main"
          disabled={busyAction}
          onClick={onContinueMain}
        >
          {t("worktreeFlow.creationContinueMainAction")}
        </Button>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="worktree-creation-discard"
          disabled={busyAction}
          onClick={onDiscardDraft}
        >
          {t("worktreeFlow.creationDiscardDraftAction")}
        </Button>
      </div>
    </div>
  );
}

// Renders the centered Worktree creation progress card and 3-way failure recovery stage.
export function WorktreeCreationStage({
  creation,
  busyAction,
  onCancel,
  onCancelSetup,
  onSkipSetupWait,
  onRetry,
  onContinueMain,
  onDiscardDraft,
}: WorktreeCreationStageProps) {
  const { t } = useTranslation();
  const isTerminalFailure =
    creation.phase === "failed" || creation.phase === "cancelled";
  const [outputExpanded, setOutputExpanded] = useState(isTerminalFailure);
  const hasOutput = creation.output.trim().length > 0;
  useEffect(() => {
    if (isTerminalFailure && hasOutput) {
      setOutputExpanded(true);
    }
  }, [hasOutput, isTerminalFailure]);
  const displayBranch = creation.resolvedBranchName ?? creation.branchName;

  return (
    <div
      data-testid="worktree-creation-stage"
      data-phase={creation.phase}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <div
        className={cn(
          THREAD_CONTENT_AXIS_CLASS,
          "flex flex-col gap-6 px-6 py-8",
        )}
      >
        {creation.promptText.trim().length > 0 && (
          <div className="flex justify-end">
            <div className="max-w-xl rounded-xl rounded-tr-xs bg-message-user px-4 py-2.5 text-base whitespace-pre-wrap break-words text-message-user-foreground">
              {creation.promptText}
            </div>
          </div>
        )}

        <SettingsCard divided={false} className="gap-3 p-4">
          <WorktreeCreationHeader
            creation={creation}
            isTerminalFailure={isTerminalFailure}
            onCancel={onCancel}
            onCancelSetup={onCancelSetup}
            onSkipSetupWait={onSkipSetupWait}
          />

          {creation.phase === "running_setup" && (
            <p className="m-0 text-xs text-muted-foreground">
              {t("worktreeFlow.creationRunningSetupHint")}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="rounded-md bg-surface px-2 py-0.5 font-mono">
              {creation.workspace.name}
            </span>
            {creation.prReference && (
              <span
                data-testid="worktree-creation-pr-ref"
                className="rounded-md bg-surface px-2 py-0.5 font-mono"
              >
                {t("worktreeFlow.creationPrRefMeta", {
                  ref: creation.prReference,
                })}
              </span>
            )}
            {creation.startRef && (
              <span className="rounded-md bg-surface px-2 py-0.5 font-mono">
                {t("worktreeFlow.creationStartRefMeta", {
                  ref: creation.startRef,
                })}
              </span>
            )}
            {displayBranch && (
              <span className="rounded-md bg-surface px-2 py-0.5 font-mono">
                {t("worktreeFlow.creationBranchMeta", {
                  branch: displayBranch,
                })}
              </span>
            )}
          </div>

          {hasOutput && (
            <WorktreeCreationOutputSection
              output={creation.output}
              expanded={outputExpanded}
              onToggle={() => setOutputExpanded((prev) => !prev)}
            />
          )}

          {isTerminalFailure && (
            <WorktreeCreationRecoveryFooter
              creation={creation}
              busyAction={busyAction}
              onRetry={onRetry}
              onContinueMain={onContinueMain}
              onDiscardDraft={onDiscardDraft}
            />
          )}
        </SettingsCard>
      </div>
    </div>
  );
}
