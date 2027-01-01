/**
 * Scope summary card, precondition warning alerts, AI-assisted commit message field,
 * and Amend-last-commit controls used inside `GitCommitDialog` and `GitBranchSwitchAssistDialog`.
 */
import type { GitOperationInProgress } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, AlertTriangle, Send, Sparkles } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  AppCheckbox,
  AppTextarea,
  FormField,
  FormFieldLabel,
} from "@/components/FormField";
import { GuardedActionButton } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  type CommitAmendEligibility,
  type CommitScopeSummary,
  isCompletableGitOperation,
} from "./gitWorkflowModel";

// Renders precondition warning alerts shared across commit workflows (identity, conflicts, Git op).
export function GitCommitPreconditionAlerts({
  missingIdentity,
  hasConflicts,
  operationInProgress,
  conflictAgentDisabled = false,
  conflictAgentTooltip = null,
  dispatchingConflictToAgent = false,
  onResolveConflictsWithAgent,
}: {
  missingIdentity: boolean;
  hasConflicts: boolean;
  operationInProgress: GitOperationInProgress | null;
  conflictAgentDisabled?: boolean;
  conflictAgentTooltip?: string | null;
  dispatchingConflictToAgent?: boolean;
  onResolveConflictsWithAgent?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {missingIdentity && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          description={t("git.commitIdentityMissing")}
          className="rounded-xl py-2.5"
        />
      )}

      {hasConflicts && (
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          description={t("git.errorConflictsPresent")}
          className="rounded-xl py-2.5"
          action={
            onResolveConflictsWithAgent ? (
              <GuardedActionButton
                type="button"
                variant="outline"
                size="xs"
                data-testid="git-commit-resolve-conflicts-agent"
                disabled={conflictAgentDisabled}
                disabledReason={conflictAgentTooltip}
                tooltipSide="top"
                onClick={onResolveConflictsWithAgent}
              >
                {dispatchingConflictToAgent ? (
                  <AppSpinner className="size-3" />
                ) : (
                  <Send data-icon="inline-start" />
                )}
                <span>
                  {dispatchingConflictToAgent
                    ? t("git.conflictSendingToAgentAction")
                    : t("git.conflictSendToAgentAction")}
                </span>
              </GuardedActionButton>
            ) : undefined
          }
        />
      )}

      {operationInProgress !== null &&
        !isCompletableGitOperation(operationInProgress) && (
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            description={t("git.errorOperationInProgress")}
            className="rounded-xl py-2.5"
          />
        )}

      {!hasConflicts &&
        operationInProgress !== null &&
        isCompletableGitOperation(operationInProgress) && (
          <StatusAlert
            tone="info"
            data-testid="git-commit-completing-op-notice"
            icon={<AlertCircle />}
            description={t("git.commitCompletingOperationNotice", {
              operation: operationInProgress.replace("_", "-"),
            })}
            className="rounded-xl py-2.5"
          />
        )}
    </>
  );
}

// Renders the multiline commit message textarea with an inline AI generate/cancel button and error alert.
export function GitCommitMessageField({
  message,
  shortcutHint,
  busy,
  hasChangesToSummarize,
  generatingMessage = false,
  generationError = null,
  onTextareaKeyDown,
  onMessageChange,
  onGenerateMessage,
  onCancelGenerateMessage,
}: {
  message: string;
  shortcutHint: string;
  busy: boolean;
  hasChangesToSummarize: boolean;
  generatingMessage?: boolean;
  generationError?: string | null;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onMessageChange: (message: string) => void;
  onGenerateMessage?: () => void;
  onCancelGenerateMessage?: () => void;
}) {
  const { t } = useTranslation();
  const hasDraft = message.trim().length > 0;
  const generateDisabled =
    !generatingMessage && (busy || !hasChangesToSummarize);
  const generateLabel = generatingMessage
    ? t("git.commitCancelGenerationAction")
    : hasDraft
      ? t("git.commitRegenerateMessageAction")
      : t("git.commitGenerateMessageAction");
  const disabledReason =
    !generatingMessage && !hasChangesToSummarize
      ? t("git.commitGenerateDisabledNoChanges")
      : null;

  return (
    <FormField>
      <div className="flex items-center justify-between gap-2">
        <FormFieldLabel htmlFor="git-local-commit-message" className="text-sm">
          {t("git.commitMessageLabel")}
        </FormFieldLabel>
        {onGenerateMessage && (
          <GuardedActionButton
            type="button"
            variant="outline"
            size="xs"
            data-testid="git-commit-generate-button"
            aria-label={
              generatingMessage
                ? t("git.commitCancelGenerationAria")
                : generateLabel
            }
            disabled={generateDisabled}
            disabledReason={disabledReason}
            tooltipSide="top"
            onClick={
              generatingMessage
                ? (onCancelGenerateMessage ?? onGenerateMessage)
                : onGenerateMessage
            }
          >
            {generatingMessage ? (
              <AppSpinner className="size-3" />
            ) : (
              <Sparkles data-icon="inline-start" />
            )}
            <span>{generateLabel}</span>
          </GuardedActionButton>
        )}
      </div>
      <AppTextarea
        id="git-local-commit-message"
        data-testid="git-commit-message-input"
        autoFocus
        value={message}
        disabled={busy || generatingMessage}
        placeholder={t("git.commitMessagePlaceholder")}
        onKeyDown={onTextareaKeyDown}
        onChange={(event) => onMessageChange(event.target.value)}
        className="field-sizing-fixed min-h-28 rounded-lg border-input-border bg-input text-sm text-foreground placeholder:text-subtle-foreground"
      />
      <span
        role={generatingMessage ? "status" : undefined}
        className={
          generatingMessage
            ? "text-xs text-muted-foreground"
            : "font-mono text-xs text-subtle-foreground"
        }
      >
        {generatingMessage
          ? t("git.commitGeneratingMessageAction")
          : t("git.commitShortcutHint", { shortcut: shortcutHint })}
      </span>
      {generationError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          data-testid="git-commit-generate-error"
          icon={<AlertCircle />}
          description={generationError}
          className="rounded-lg"
        />
      )}
    </FormField>
  );
}

// Renders the commit scope summary card (staged-only, include-unstaged, or amend mode).
export function GitCommitScopeCard({
  amend,
  includeUnstaged,
  scope,
}: {
  amend: boolean;
  includeUnstaged: boolean;
  scope: CommitScopeSummary;
}) {
  const { t } = useTranslation();
  const label = amend
    ? scope.fileCount === 0
      ? t("git.commitScopeAmendMessageOnlyLabel")
      : t("git.commitScopeAmendLabel")
    : includeUnstaged
      ? t("git.commitScopeAllLabel")
      : t("git.commitScopeStagedOnlyLabel");

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-surface-recessed px-3.5 py-2.5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <span className="text-xs text-muted-foreground">
          {t("git.commitScopeCountsBreakdown", {
            staged: scope.stagedCount,
            unstaged: scope.unstagedCount,
          })}
        </span>
      </div>
      <div
        data-testid="git-commit-scope-stats"
        className="flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums"
      >
        <span className="text-muted-foreground">
          {t("git.fileCountLabel", { count: scope.fileCount })}
        </span>
        <span className="text-git-added">+{scope.totalAdditions}</span>
        <span className="text-git-deleted">-{scope.totalDeletions}</span>
      </div>
    </div>
  );
}

// Renders the "Amend last commit" toggle, disabled reason hint, and pushed-HEAD warning.
export function GitCommitAmendControls({
  amend,
  eligibility,
  busy,
  onAmendChange,
}: {
  amend: boolean;
  eligibility: CommitAmendEligibility;
  busy: boolean;
  onAmendChange?: (amend: boolean) => void;
}) {
  const { t } = useTranslation();
  const disabled = busy || !eligibility.canAmend || !onAmendChange;

  return (
    <div className="flex flex-col gap-2">
      <label
        htmlFor="git-commit-amend"
        className={cn(
          "flex items-center justify-between gap-3 border-t border-border-subtle pt-3 text-sm transition-colors",
          disabled
            ? "cursor-default text-muted-foreground"
            : "cursor-pointer text-foreground",
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <AppCheckbox
            id="git-commit-amend"
            data-testid="git-commit-amend"
            checked={amend}
            disabled={disabled}
            onCheckedChange={(checked) => onAmendChange?.(Boolean(checked))}
          />
          <span className="truncate font-medium">
            {t("git.commitAmendLabel")}
          </span>
        </span>
      </label>

      {!eligibility.canAmend && eligibility.disabledReasonKey && (
        <p
          data-testid="git-commit-amend-disabled-reason"
          className="m-0 text-xs text-muted-foreground"
        >
          {t(eligibility.disabledReasonKey)}
        </p>
      )}

      {amend && eligibility.isHeadPushed && (
        <StatusAlert
          tone="warning"
          data-testid="git-commit-amend-pushed-warning"
          icon={<AlertTriangle />}
          description={t("git.commitAmendPushedWarning")}
          className="rounded-xl py-2.5"
        />
      )}
    </div>
  );
}
