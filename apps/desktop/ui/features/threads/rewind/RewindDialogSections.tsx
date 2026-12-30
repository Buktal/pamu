/**
 * Presentational sub-sections for the unified non-destructive rewind dialog:
 * mode selector cards with capability-aware disabled reasons, Git destination
 * selector (`current_root` / `new_worktree`), and sticky footer with conflict
 * overwrite confirmation, `"Load prompt only"` fallback, and primary submit CTA.
 */

import type {
  CheckpointRestorePreview,
  ForkThreadTarget,
} from "@pamu/contracts";
import {
  AlertTriangle,
  FileCode2,
  GitBranch,
  History,
  MessageSquareText,
  Undo2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppDialogFooter } from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { RestoreOverwriteConfirmGate } from "@/features/threads/checkpoints/CheckpointRestoreDialog";
import { getSelectedConflictPaths } from "@/features/threads/checkpoints/checkpointRestoreModel";
import type { TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  canSubmitRewind,
  type RewindAvailability,
  type RewindConversationUnavailableReason,
  type RewindFilesUnavailableReason,
  type RewindMode,
} from "./rewindModel";

// Maps conversation unavailability reasons to localized explanation keys.
function getConversationUnavailableKey(
  reason: RewindConversationUnavailableReason,
): TranslationKey {
  switch (reason) {
    case "unsupported_provider":
      return "thread.rewindConversationUnsupported";
    case "active_turn":
      return "thread.rewindBlockedActiveTurn";
    case "active_compaction":
      return "thread.rewindBlockedActiveCompaction";
    case "pending_interaction":
      return "thread.rewindBlockedPendingInteraction";
    case "missing_native_session":
      return "thread.rewindBlockedMissingSession";
    case "missing_provider_instance":
      return "thread.rewindBlockedMissingProvider";
    case "incomplete_preceding_turn":
      return "thread.rewindBlockedIncompleteTurn";
  }
}

// Maps file-restore unavailability reasons to localized explanation keys.
function getFilesUnavailableKey(
  reason: RewindFilesUnavailableReason,
): TranslationKey {
  switch (reason) {
    case "not_git_repo":
      return "thread.rewindFilesNotGitRepo";
    case "no_restorable_checkpoint":
      return "thread.rewindFilesNoCheckpoint";
    case "active_turn":
      return "thread.rewindBlockedActiveTurn";
    case "pending_interaction":
      return "thread.rewindBlockedPendingInteraction";
    case "restore_in_progress":
      return "thread.rewindBlockedRestoreInProgress";
  }
}

// Renders the three recovery mode options (`conversation_and_files`, `conversation_only`, `files_only`).
export function RewindModeSelector({
  mode,
  availability,
  submitting,
  onModeChange,
}: {
  mode: RewindMode;
  availability: RewindAvailability;
  submitting: boolean;
  onModeChange: (mode: RewindMode) => void;
}) {
  const { t } = useTranslation();
  const options: Array<{
    value: RewindMode;
    title: string;
    description: string;
    disabled: boolean;
    icon: React.ReactNode;
  }> = [
    {
      value: "conversation_and_files",
      title: t("thread.rewindModeConversationAndFiles"),
      description: t("thread.rewindModeConversationAndFilesDesc"),
      disabled: submitting || !availability.conversationAndFilesAllowed,
      icon: <History className="size-4 shrink-0" />,
    },
    {
      value: "conversation_only",
      title: t("thread.rewindModeConversationOnly"),
      description: t("thread.rewindModeConversationOnlyDesc"),
      disabled: submitting || !availability.conversationAllowed,
      icon: <MessageSquareText className="size-4 shrink-0" />,
    },
    {
      value: "files_only",
      title: t("thread.rewindModeFilesOnly"),
      description: t("thread.rewindModeFilesOnlyDesc"),
      disabled: submitting || !availability.filesAllowed,
      icon: <FileCode2 className="size-4 shrink-0" />,
    },
  ];

  return (
    <div className="flex flex-col gap-2.5">
      <div
        role="radiogroup"
        aria-label={t("thread.rewindModeLabel")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {options.map((option) => {
          const selected = mode === option.value;
          return (
            <Pressable
              key={option.value}
              role="radio"
              aria-checked={selected}
              data-testid={`rewind-mode-${option.value}`}
              disabled={option.disabled}
              onClick={() => onModeChange(option.value)}
              className={cn(
                "flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors",
                selected
                  ? "border-primary bg-primary/5 text-foreground"
                  : "border-border-subtle bg-surface text-foreground hover:bg-surface-muted",
                option.disabled &&
                  "cursor-not-allowed opacity-50 hover:bg-surface",
              )}
            >
              <div className="flex items-center gap-1.5 text-sm font-medium">
                {option.icon}
                <span>{option.title}</span>
              </div>
              <span className="text-xs leading-snug text-muted-foreground">
                {option.description}
              </span>
            </Pressable>
          );
        })}
      </div>

      {availability.conversationUnavailableReason && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          data-testid="rewind-conversation-unavailable-reason"
          description={t(
            getConversationUnavailableKey(
              availability.conversationUnavailableReason,
            ),
          )}
        />
      )}

      {!availability.filesAllowed &&
        availability.filesUnavailableReason &&
        availability.filesUnavailableReason !== "not_git_repo" &&
        !availability.conversationUnavailableReason && (
          <p
            data-testid="rewind-files-unavailable-hint"
            className="text-xs text-muted-foreground"
          >
            {t(getFilesUnavailableKey(availability.filesUnavailableReason))}
          </p>
        )}
    </div>
  );
}

// Renders the Git execution-root destination selector (`current_root` vs `new_worktree`).
export function RewindDestinationSection({
  mode,
  target,
  isGitRepo,
  isFirstTurn,
  submitting,
  onTargetChange,
}: {
  mode: RewindMode;
  target: ForkThreadTarget;
  isGitRepo: boolean;
  isFirstTurn: boolean;
  submitting: boolean;
  onTargetChange: (target: ForkThreadTarget) => void;
}) {
  const { t } = useTranslation();
  if (mode === "files_only") return null;

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface-muted/40 px-3.5 py-2.5">
      {isGitRepo && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <GitBranch className="size-3.5 text-muted-foreground" />
            <span>{t("thread.rewindDestinationLabel")}</span>
          </div>
          <SegmentedControl
            value={target}
            onValueChange={onTargetChange}
            size="xs"
            testId="rewind-destination-toggle"
            ariaLabel={t("thread.rewindDestinationLabel")}
            options={[
              {
                value: "current_root",
                label: t("thread.rewindDestinationCurrentRoot"),
                disabled: submitting,
              },
              {
                value: "new_worktree",
                label: t("thread.rewindDestinationNewWorktree"),
                disabled: submitting,
              },
            ]}
          />
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {isFirstTurn
          ? t("thread.rewindFirstTurnHint")
          : t("thread.rewindNonDestructiveHint")}
      </p>
    </div>
  );
}

// Renders the sticky dialog footer with overwrite confirmation, `"Load prompt only"`, Cancel, and primary Submit CTA.
export function RewindDialogFooter({
  mode,
  availability,
  preview,
  previewLoading,
  selectedPaths,
  confirmOverwriteConflicts,
  submitting,
  hasLoadPromptOnly,
  onConfirmOverwriteChange,
  onLoadPromptOnly,
  onCancel,
  onSubmit,
}: {
  mode: RewindMode;
  availability: RewindAvailability;
  preview: CheckpointRestorePreview | null;
  previewLoading: boolean;
  selectedPaths: ReadonlySet<string>;
  confirmOverwriteConflicts: boolean;
  submitting: boolean;
  hasLoadPromptOnly: boolean;
  onConfirmOverwriteChange: (confirmed: boolean) => void;
  onLoadPromptOnly: () => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const involvesFiles = mode !== "conversation_only";
  const selectedConflictCount =
    involvesFiles && preview
      ? getSelectedConflictPaths(preview.files, selectedPaths).length
      : 0;
  const canSubmit = canSubmitRewind({
    mode,
    availability,
    preview,
    selectedPaths,
    confirmOverwriteConflicts,
    submitting,
    previewLoading,
  });

  const submitLabel =
    mode === "files_only"
      ? t("thread.rewindSubmitFilesOnly")
      : mode === "conversation_and_files"
        ? t("thread.rewindSubmitConversationAndFiles")
        : t("thread.rewindSubmitConversationOnly");

  return (
    <AppDialogFooter className="mx-0 mb-0 shrink-0 flex-col items-stretch gap-3 bg-transparent px-5 py-3.5 sm:flex-col sm:justify-start">
      {involvesFiles && (
        <RestoreOverwriteConfirmGate
          conflictCount={selectedConflictCount}
          checked={confirmOverwriteConflicts}
          submitting={submitting}
          onCheckedChange={onConfirmOverwriteChange}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {hasLoadPromptOnly && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="rewind-load-prompt-only-button"
              disabled={submitting}
              onClick={onLoadPromptOnly}
              className="text-muted-foreground hover:text-foreground"
            >
              {t("thread.rewindLoadPromptOnly")}
            </Button>
          )}
        </div>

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
            data-testid="rewind-submit-button"
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {submitting ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("thread.rewindSubmitting")}</span>
              </>
            ) : (
              <>
                <Undo2 data-icon="inline-start" />
                <span>{submitLabel}</span>
              </>
            )}
          </Button>
        </div>
      </div>
    </AppDialogFooter>
  );
}
