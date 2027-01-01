/**
 * Scope summary card and Amend-last-commit toggle + pushed-HEAD warning
 * controls used inside `GitCommitDialog`.
 */
import { cn } from "cn";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AppCheckbox } from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import type {
  CommitAmendEligibility,
  CommitScopeSummary,
} from "./gitWorkflowModel";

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
