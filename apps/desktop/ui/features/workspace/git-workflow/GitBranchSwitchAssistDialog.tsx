/**
 * Host-mounted 2-step dialog for resolving branch switch overwrite conflicts.
 * Step 1 (`blocked`) lists affected local files with status and `+N / -M` stats;
 * Step 2 (`commit`) collects a manual commit message (IME-safe `Mod+Enter`, draft preserved on error)
 * to commit current changes (`includeUnstaged: true`) and automatically retry the branch switch.
 * Uses `evaluateCommitSubmitGuard` and `GitCommitPreconditionAlerts` as the single commit guard.
 */
import type { GitStatusSnapshot, HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  Lock,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTextarea,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import {
  getGitChangeBadgeMeta,
  splitChangePath,
} from "@/features/workspace/git/gitModel";
import { useWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { useWriteLeaseBusy } from "@/features/workspace/git/writeLeaseStore";
import type { TranslationKey } from "@/i18n";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import { GitCommitPreconditionAlerts } from "./GitCommitDialog";
import {
  computeCommitScopeSummary,
  evaluateCommitSubmitGuard,
  type GitSwitchAssistContext,
  hasGitIdentity,
} from "./gitWorkflowModel";
import {
  gitWorkflowStore,
  type SwitchAssistStep,
  useGitWorkflowStore,
} from "./gitWorkflowStore";

export interface GitBranchSwitchAssistDialogBodyProps {
  step: SwitchAssistStep;
  context: GitSwitchAssistContext;
  status: GitStatusSnapshot | null;
  platform: HostPlatform;
  commitDraft: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  onProceedToCommit: () => void;
  onBackToBlocked: () => void;
  onCommitMessageChange: (message: string) => void;
  onSubmitCommit: () => void;
  onRetrySwitch: () => void;
  onClose: () => void;
}

// Renders Step 1 of the switch-assist dialog listing files that would be overwritten by switching branches.
function SwitchAssistBlockedStep({
  context,
  missingIdentity,
  writeLeaseBusy,
  mutationPending,
  onProceedToCommit,
  onClose,
}: {
  context: GitSwitchAssistContext;
  missingIdentity: boolean;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  onProceedToCommit: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <AppDialogHeader className="shrink-0 gap-1.5 px-5 pt-5 pb-4 pr-12">
        <AppDialogTitle className="text-lg font-medium">
          {t("git.switchAssistBlockedTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {context.overwriteKind === "untracked_changes_would_be_overwritten"
            ? t("git.switchAssistBlockedUntrackedDescription", {
                branch: context.targetBranch,
              })
            : t("git.switchAssistBlockedTrackedDescription", {
                branch: context.targetBranch,
              })}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-4 px-5 pb-5">
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          description={t("git.switchAssistBlockedHelper")}
          className="rounded-xl py-2.5"
        />

        <GitCommitPreconditionAlerts
          writeLeaseBusy={writeLeaseBusy}
          missingIdentity={missingIdentity}
          hasConflicts={false}
          operationInProgress={null}
        />

        <div className="overflow-hidden rounded-xl border border-border-subtle bg-panel">
          <div className="flex items-center justify-between border-b border-border-subtle px-3.5 py-2">
            <span className="text-sm font-medium text-foreground">
              {t("git.switchAssistAffectedFilesLabel")}
            </span>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {t("git.fileCountLabel", {
                count: context.affectedFiles.length,
              })}
            </span>
          </div>

          <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto p-1.5 [scrollbar-gutter:stable]">
            {context.affectedFiles.map((file) => {
              const displayPath = file.workspaceRelativePath ?? file.path;
              const { fileName, parentDir } = splitChangePath(displayPath);
              const badge = getGitChangeBadgeMeta(file.kind);
              return (
                <div
                  key={file.path}
                  className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <WorkspaceFileIcon
                      name={fileName}
                      kind="file"
                      className="size-4 shrink-0"
                    />
                    <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {fileName}
                      </span>
                      {parentDir && (
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          {parentDir}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
                    {file.isBinary ? (
                      <span className="text-subtle-foreground">
                        {t("git.binaryShort")}
                      </span>
                    ) : (
                      <>
                        <span className="text-git-added">
                          +{file.additions}
                        </span>
                        <span className="text-git-deleted">
                          -{file.deletions}
                        </span>
                      </>
                    )}
                    <span
                      className={cn(
                        "w-3.5 text-center font-semibold",
                        badge.colorClass,
                      )}
                    >
                      {badge.letter}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </AppDialogBody>

      <AppDialogFooter flush={false} className="shrink-0">
        <Button
          type="button"
          variant="outline"
          disabled={mutationPending}
          onClick={onClose}
        >
          {t("deleteThreadDialog.cancel")}
        </Button>
        <Button
          type="button"
          data-testid="git-switch-assist-proceed"
          disabled={mutationPending || writeLeaseBusy}
          onClick={onProceedToCommit}
        >
          {t("git.switchAssistProceedCommit")}
        </Button>
      </AppDialogFooter>
    </>
  );
}

// Renders Step 2 of the switch-assist dialog collecting a manual commit message gated by `evaluateCommitSubmitGuard`.
function SwitchAssistCommitStep({
  context,
  status,
  currentBranchDisplay,
  platform,
  commitDraft,
  writeLeaseBusy,
  mutationPending,
  localizedError,
  onBackToBlocked,
  onCommitMessageChange,
  onSubmitCommit,
  onClose,
}: {
  context: GitSwitchAssistContext;
  status: GitStatusSnapshot | null;
  currentBranchDisplay: string;
  platform: HostPlatform;
  commitDraft: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  localizedError: string | null;
  onBackToBlocked: () => void;
  onCommitMessageChange: (message: string) => void;
  onSubmitCommit: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const commitGuard = useMemo(
    () =>
      evaluateCommitSubmitGuard({
        status,
        includeUnstaged: true,
        message: commitDraft,
        writeLeaseBusy,
        pending: mutationPending,
      }),
    [commitDraft, mutationPending, status, writeLeaseBusy],
  );
  const liveScope = useMemo(
    () => computeCommitScopeSummary(status, true),
    [status],
  );
  const summary = status?.summary ?? null;
  const displayFileCount = status
    ? liveScope.fileCount
    : context.totalCommitFileCount;
  const displayAdditions = status
    ? liveScope.totalAdditions
    : context.totalCommitAdditions;
  const displayDeletions = status
    ? liveScope.totalDeletions
    : context.totalCommitDeletions;
  const shortcutHint = platform === "macos" ? "⌘+Enter" : "Ctrl+Enter";

  // Submits the Step 2 manual commit and triggers the automatic branch switch retry.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!commitGuard.canSubmit) return;
    onSubmitCommit();
  };

  // Supports IME-safe Mod+Enter submission directly from the commit message textarea.
  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      isModEnterSubmit(event.nativeEvent, platform) &&
      commitGuard.canSubmit
    ) {
      event.preventDefault();
      onSubmitCommit();
    }
  };

  return (
    <>
      <AppDialogHeader className="shrink-0 gap-1.5 px-5 pt-5 pb-4 pr-12">
        <AppDialogTitle className="text-lg font-medium">
          {t("git.switchAssistCommitTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("git.switchAssistCommitDescription", {
            branch: context.targetBranch,
          })}
        </AppDialogDescription>
      </AppDialogHeader>

      <form
        onSubmit={handleSubmit}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <AppDialogBody className="flex flex-col gap-4 px-5 pb-5">
          <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-sm">
              <span className="text-muted-foreground">
                {t("git.switchAssistRouteLabel")}
              </span>
              <div className="flex min-w-0 items-center gap-1.5 font-mono text-sm text-foreground">
                <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="max-w-44 truncate">
                  {currentBranchDisplay}
                </span>
                <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" />
                <span className="max-w-44 truncate font-medium">
                  {context.targetBranch}
                </span>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-sm">
              <span className="text-muted-foreground">
                {t("git.commitScopeSummaryLabel")}
              </span>
              <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                <span className="text-muted-foreground">
                  {t("git.fileCountLabel", { count: displayFileCount })}
                </span>
                <span className="text-git-added">+{displayAdditions}</span>
                <span className="text-git-deleted">-{displayDeletions}</span>
              </div>
            </div>
          </div>

          <GitCommitPreconditionAlerts
            writeLeaseBusy={writeLeaseBusy}
            missingIdentity={
              summary ? !hasGitIdentity(summary) : context.missingIdentity
            }
            hasConflicts={(summary?.conflictedCount ?? 0) > 0}
            operationInProgress={summary?.operationInProgress ?? null}
          />

          {commitGuard.blockReason === "no_changes" && (
            <p className="m-0 text-xs text-muted-foreground">
              {t("git.commitNoChangesInScope")}
            </p>
          )}

          <FormField>
            <FormFieldLabel
              htmlFor="git-switch-assist-commit-message"
              className="text-sm"
            >
              {t("git.commitMessageLabel")}
            </FormFieldLabel>
            <AppTextarea
              id="git-switch-assist-commit-message"
              data-testid="git-switch-assist-commit-input"
              autoFocus
              value={commitDraft}
              disabled={mutationPending}
              placeholder={t("git.commitMessagePlaceholder")}
              onKeyDown={handleTextareaKeyDown}
              onChange={(event) => onCommitMessageChange(event.target.value)}
              className="field-sizing-fixed min-h-28 rounded-lg border-input-border bg-input text-sm text-foreground placeholder:text-subtle-foreground"
            />
            <FormFieldDescription className="text-xs">
              {t("git.switchAssistCommitHelper", { shortcut: shortcutHint })}
            </FormFieldDescription>
          </FormField>

          {localizedError && (
            <StatusAlert
              tone="destructive"
              data-testid="git-switch-assist-error"
              icon={<AlertCircle />}
              description={
                <span className="whitespace-pre-wrap break-words">
                  {localizedError}
                </span>
              }
              className="rounded-xl py-2.5"
            />
          )}
        </AppDialogBody>

        <AppDialogFooter
          flush={false}
          className="shrink-0 flex-row items-center justify-between sm:justify-between"
        >
          <Button
            type="button"
            variant="ghost"
            disabled={mutationPending}
            onClick={onBackToBlocked}
          >
            <ArrowLeft />
            <span>{t("git.switchAssistBack")}</span>
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={mutationPending}
              onClick={onClose}
            >
              {t("deleteThreadDialog.cancel")}
            </Button>
            <Button
              type="submit"
              data-testid="git-switch-assist-commit-submit"
              disabled={!commitGuard.canSubmit}
            >
              {mutationPending && <AppSpinner />}
              <span>{t("git.switchAssistCommitAndSwitch")}</span>
            </Button>
          </div>
        </AppDialogFooter>
      </form>
    </>
  );
}

// Renders the post-commit retry step when commit succeeded but the automatic branch switch failed.
function SwitchAssistRetryStep({
  context,
  currentBranchDisplay,
  writeLeaseBusy,
  mutationPending,
  localizedError,
  onRetrySwitch,
  onClose,
}: {
  context: GitSwitchAssistContext;
  currentBranchDisplay: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  localizedError: string | null;
  onRetrySwitch: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <AppDialogHeader className="shrink-0 gap-1.5 px-5 pt-5 pb-4 pr-12">
        <AppDialogTitle className="text-lg font-medium">
          {t("git.switchAssistRetryTitle")}
        </AppDialogTitle>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-4 px-5 pb-5">
        <StatusAlert
          tone="success"
          icon={<CheckCircle2 />}
          description={t("git.switchAssistCommitSucceededNotice", {
            branch: context.targetBranch,
          })}
          className="rounded-xl py-2.5"
        />

        <div className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-panel px-3.5 py-2.5 text-sm">
          <span className="text-muted-foreground">
            {t("git.switchAssistRouteLabel")}
          </span>
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-sm text-foreground">
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="max-w-44 truncate">{currentBranchDisplay}</span>
            <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" />
            <span className="max-w-44 truncate font-medium">
              {context.targetBranch}
            </span>
          </div>
        </div>

        {writeLeaseBusy && (
          <StatusAlert
            tone="warning"
            icon={<Lock />}
            description={t("git.errorWriteLeaseBusy")}
            className="rounded-xl py-2.5"
          />
        )}

        {localizedError && (
          <StatusAlert
            tone="destructive"
            data-testid="git-switch-assist-error"
            icon={<AlertCircle />}
            description={
              <span className="whitespace-pre-wrap break-words">
                {localizedError}
              </span>
            }
            className="rounded-xl py-2.5"
          />
        )}
      </AppDialogBody>

      <AppDialogFooter flush={false} className="shrink-0">
        <Button
          type="button"
          variant="outline"
          disabled={mutationPending}
          onClick={onClose}
        >
          {t("deleteThreadDialog.cancel")}
        </Button>
        <Button
          type="button"
          data-testid="git-switch-assist-retry-switch"
          disabled={mutationPending || writeLeaseBusy}
          onClick={onRetrySwitch}
        >
          {mutationPending && <AppSpinner />}
          <span>{t("git.switchAssistRetryAction")}</span>
        </Button>
      </AppDialogFooter>
    </>
  );
}

// Pure step-routed dialog body shared between the portal modal and static-markup tests across locales.
export function GitBranchSwitchAssistDialogBody(
  props: GitBranchSwitchAssistDialogBodyProps,
) {
  const { t } = useTranslation();
  const { step, context, status, errorKey, errorDetail } = props;

  const currentBranchDisplay = context.detachedHead
    ? t("git.detachedHeadLabel", {
        shortOid: context.headOid?.slice(0, 7) ?? "",
      })
    : context.currentBranch || t("git.branchFallbackLabel");
  const missingIdentity = status
    ? !hasGitIdentity(status.summary)
    : context.missingIdentity;
  const localizedError = errorKey
    ? t(errorKey, { branch: context.targetBranch })
    : errorDetail;

  if (step === "blocked") {
    return (
      <SwitchAssistBlockedStep
        context={context}
        missingIdentity={missingIdentity}
        writeLeaseBusy={props.writeLeaseBusy}
        mutationPending={props.mutationPending}
        onProceedToCommit={props.onProceedToCommit}
        onClose={props.onClose}
      />
    );
  }

  if (step === "commit") {
    return (
      <SwitchAssistCommitStep
        context={context}
        status={status}
        currentBranchDisplay={currentBranchDisplay}
        platform={props.platform}
        commitDraft={props.commitDraft}
        writeLeaseBusy={props.writeLeaseBusy}
        mutationPending={props.mutationPending}
        localizedError={localizedError}
        onBackToBlocked={props.onBackToBlocked}
        onCommitMessageChange={props.onCommitMessageChange}
        onSubmitCommit={props.onSubmitCommit}
        onClose={props.onClose}
      />
    );
  }

  return (
    <SwitchAssistRetryStep
      context={context}
      currentBranchDisplay={currentBranchDisplay}
      writeLeaseBusy={props.writeLeaseBusy}
      mutationPending={props.mutationPending}
      localizedError={localizedError}
      onRetrySwitch={props.onRetrySwitch}
      onClose={props.onClose}
    />
  );
}

// Renders the 2-step blocked-branch-switch assistant (`blocked` -> `commit` + automatic retry).
export function GitBranchSwitchAssistDialog() {
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const status = useWorkspaceGitStore((state) => state.status);
  const writeLeaseBusy = useWriteLeaseBusy();
  const step = useGitWorkflowStore((state) => state.switchAssistStep);
  const context = useGitWorkflowStore((state) => state.switchAssistContext);
  const commitDraft = useGitWorkflowStore(
    (state) => state.switchAssistCommitDraft,
  );
  const errorKey = useGitWorkflowStore((state) => state.switchAssistErrorKey);
  const errorDetail = useGitWorkflowStore((state) => state.switchAssistError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);

  const open = step !== null && context !== null;
  const contentTestId =
    step === "blocked"
      ? "git-switch-assist-blocked-dialog"
      : step === "commit"
        ? "git-switch-assist-commit-dialog"
        : "git-switch-assist-retry-dialog";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeSwitchAssistDialog();
        }
      }}
    >
      {step && context && (
        <AppDialogContent
          data-testid={contentTestId}
          showCloseButton={!mutationPending}
          className="flex max-h-[85dvh] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        >
          <GitBranchSwitchAssistDialogBody
            step={step}
            context={context}
            status={status}
            platform={platform}
            commitDraft={commitDraft}
            writeLeaseBusy={writeLeaseBusy}
            mutationPending={mutationPending}
            errorKey={errorKey}
            errorDetail={errorDetail}
            onProceedToCommit={() =>
              gitWorkflowStore.getState().proceedSwitchAssistToCommit()
            }
            onBackToBlocked={() =>
              gitWorkflowStore.getState().backSwitchAssistToBlocked()
            }
            onCommitMessageChange={(next) =>
              gitWorkflowStore.getState().setSwitchAssistCommitMessage(next)
            }
            onSubmitCommit={() =>
              void gitWorkflowStore.getState().submitSwitchAssistCommit()
            }
            onRetrySwitch={() =>
              void gitWorkflowStore.getState().retrySwitchAssistBranch()
            }
            onClose={() =>
              gitWorkflowStore.getState().closeSwitchAssistDialog()
            }
          />
        </AppDialogContent>
      )}
    </Dialog>
  );
}
