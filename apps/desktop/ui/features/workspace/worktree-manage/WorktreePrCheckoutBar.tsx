/**
 * Flat recessed PR / MR checkout bar embedded inside `ManagedWorktreesDialogBody`.
 * Accepts `#123`, `!45`, plain numbers, or GitHub PR / GitLab MR URLs to fetch, isolate into a
 * new managed worktree, and immediately open a linked chat thread with cancellable execution.
 */

import { cn } from "cn";
import { GitPullRequest, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import {
  MAX_PR_REFERENCE_CHARS,
  validatePullRequestReferenceInput,
} from "@/features/workspace/worktree-creation/worktreeCreationModel";
import { isImeComposing } from "@/lib/shortcuts";

export interface WorktreePrCheckoutBarProps {
  value: string;
  checkingOut: boolean;
  cancelling: boolean;
  errorMessage: string | null;
  disabled: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Renders the flat PR / MR checkout input row, action/cancel button, and inline failure feedback.
export function WorktreePrCheckoutBar({
  value,
  checkingOut,
  cancelling,
  errorMessage,
  disabled,
  onChange,
  onSubmit,
  onCancel,
}: WorktreePrCheckoutBarProps) {
  const { t } = useTranslation();
  const validation = validatePullRequestReferenceInput(value);
  const canSubmit = validation.ok && !disabled && !checkingOut;

  return (
    <div
      data-testid="managed-worktrees-pr-bar"
      className="flex flex-col gap-2 rounded-lg bg-surface-recessed px-3.5 py-2.5"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">
          {t("worktreeManage.prCheckoutLabel")}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("worktreeManage.prCheckoutDescription")}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <Input
          type="text"
          data-testid="managed-worktrees-pr-input"
          value={value}
          maxLength={MAX_PR_REFERENCE_CHARS}
          disabled={disabled || checkingOut}
          spellCheck={false}
          autoComplete="off"
          aria-label={t("worktreeManage.prCheckoutLabel")}
          placeholder={t("worktreeManage.prCheckoutPlaceholder")}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !isImeComposing(event.nativeEvent) &&
              canSubmit
            ) {
              event.preventDefault();
              onSubmit();
            }
          }}
          className={cn(
            "h-8 min-w-0 flex-1 rounded-md border border-input-border bg-input px-2.5 font-mono text-sm text-foreground placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring",
          )}
        />

        {checkingOut ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="managed-worktrees-pr-cancel"
            disabled={cancelling}
            onClick={onCancel}
            className="shrink-0 gap-1.5 rounded-lg"
          >
            {cancelling ? (
              <AppSpinner className="size-3.5" />
            ) : (
              <X className="size-3.5" />
            )}
            <span>
              {cancelling
                ? t("worktreeManage.prCheckoutCancelling")
                : t("worktreeManage.prCheckoutCancel")}
            </span>
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="managed-worktrees-pr-submit"
            disabled={!canSubmit}
            onClick={onSubmit}
            className="shrink-0 gap-1.5 rounded-lg"
          >
            <GitPullRequest className="size-3.5" />
            <span>{t("worktreeManage.prCheckoutAction")}</span>
          </Button>
        )}
      </div>

      {errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          data-testid="managed-worktrees-pr-error"
          description={
            <span className="min-w-0 whitespace-pre-wrap break-words">
              {errorMessage}
            </span>
          }
        />
      )}
    </div>
  );
}
