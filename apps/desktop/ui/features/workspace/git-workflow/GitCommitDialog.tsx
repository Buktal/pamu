/**
 * Host-mounted Local Commit dialog with manual multiline commit message,
 * dynamic `stagedOnly` vs `includeUnstaged` scope calculation, identity/conflict warnings,
 * IME-safe `Mod+Enter` submit, "Commit & Push" continuation (inline default-branch confirm with `GitPushDialog` fallback when unknown),
 * partial-success recovery when local commit succeeds but push fails, and failure draft preservation.
 * Exports a pure `GitCommitDialogBody` for direct static-markup tests alongside the modal wrapper.
 */
import type { GitStatusSnapshot, HostPlatform } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  CloudUpload,
  RefreshCw,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppCheckbox } from "@/components/FormField";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import {
  retryCommitPushAndRefreshPullRequest,
  submitCommitAndPushAndRefreshPullRequest,
} from "@/features/workspace/delivery/executionRootDelivery";
import {
  buildWorkingTreeConflictPrompt,
  dispatchGitConflictPromptToActiveThread,
  extractConflictedPathsFromStatus,
  useConflictAgentAvailability,
} from "@/features/workspace/delivery/gitConflictAgentActions";
import { GitBranchSwitcher } from "@/features/workspace/git/GitBranchSwitcher";
import { useWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import type { TranslationKey } from "@/i18n";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { appToast, useSettingsStore } from "@/state";
import {
  GitCommitAmendControls,
  GitCommitMessageField,
  GitCommitPreconditionAlerts,
  GitCommitScopeCard,
} from "./GitCommitAmendControls";

export { GitCommitPreconditionAlerts } from "./GitCommitAmendControls";

import {
  type CommitPushPartialState,
  canCommitAndPush,
  formatPushFailureDetails,
  isCommitTargetDefaultBranch,
  resolvePushFailureCopyKeys,
} from "./gitPushModel";
import {
  type CommitAmendEligibility,
  computeCommitScopeSummary,
  evaluateCommitAmendEligibility,
  evaluateCommitSubmitGuard,
  hasGitIdentity,
  isCompletableGitOperation,
} from "./gitWorkflowModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitCommitDialogBodyProps {
  status: GitStatusSnapshot | null;
  platform: HostPlatform;
  amend?: boolean;
  includeUnstaged: boolean;
  confirmDefaultBranch?: boolean;
  message: string;
  generatingMessage?: boolean;
  generationError?: string | null;
  mutationPending: boolean;
  pushing?: boolean;
  cancellingPush?: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  commitPushPartial?: CommitPushPartialState | null;
  branchSwitcherSlot?: ReactNode;
  conflictAgentDisabled?: boolean;
  conflictAgentTooltip?: string | null;
  dispatchingConflictToAgent?: boolean;
  onMessageChange: (message: string) => void;
  onGenerateMessage?: () => void;
  onCancelGenerateMessage?: () => void;
  onResolveConflictsWithAgent?: () => void;
  onAmendChange?: (amend: boolean) => void;
  onIncludeUnstagedChange: (includeUnstaged: boolean) => void;
  onConfirmDefaultBranchChange?: (confirmed: boolean) => void;
  onSubmit: () => void;
  onSubmitAndPush?: () => void;
  onCancelActivePush?: () => void;
  onRetryCommitPush?: () => void;
  onOpenPushDialogFromPartial?: () => void;
  onCancel: () => void;
}

// Renders the explicit destructive-outline Cancel push button while a Commit & Push transfer is in flight.
function GitCommitCancelPushButton({
  cancellingPush,
  onCancelActivePush,
}: {
  cancellingPush: boolean;
  onCancelActivePush?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant="destructive-outline"
      data-testid="git-commit-cancel-push"
      disabled={cancellingPush}
      onClick={onCancelActivePush}
    >
      {cancellingPush && <AppSpinner />}
      <span>
        {cancellingPush
          ? t("git.pushCancellingAction")
          : t("git.pushCancelActiveAction")}
      </span>
    </Button>
  );
}

interface GitCommitPartialPushPanelProps {
  partial: CommitPushPartialState;
  busy: boolean;
  pushing: boolean;
  cancellingPush: boolean;
  onCancelActivePush?: () => void;
  onRetryCommitPush?: () => void;
  onOpenPushDialogFromPartial?: () => void;
  onClose: () => void;
}

// Renders inline continuation recovery when the local commit succeeded but immediate remote push failed.
function GitCommitPartialPushPanel(props: GitCommitPartialPushPanelProps) {
  const { t } = useTranslation();
  const copyKeys = resolvePushFailureCopyKeys(props.partial.failure.kind);
  const details = useMemo(
    () => formatPushFailureDetails(props.partial.failure),
    [props.partial.failure],
  );

  return (
    <div
      data-testid="git-commit-push-partial-banner"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <AppDialogBody className="flex flex-col gap-3.5 px-5 py-4">
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("git.commitAndPushPartialTitle", {
            shortOid: props.partial.shortOid,
          })}
          description={t("git.commitAndPushPartialDescription")}
          className="rounded-xl py-2.5"
        />

        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          title={t(copyKeys.titleKey)}
          description={t(copyKeys.guidanceKey)}
          className="rounded-xl py-2.5"
        />

        {details && (
          <pre className="m-0 max-h-32 overflow-y-auto rounded-lg bg-surface-recessed px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground">
            {details}
          </pre>
        )}
      </AppDialogBody>

      <AppDialogFooter
        flush={false}
        className="shrink-0 flex-row flex-wrap items-center justify-end gap-2 bg-transparent"
      >
        {props.pushing ? (
          <GitCommitCancelPushButton
            cancellingPush={props.cancellingPush}
            onCancelActivePush={props.onCancelActivePush}
          />
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={props.busy}
            onClick={props.onClose}
          >
            {t("git.pushCloseAction")}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          data-testid="git-commit-partial-open-review"
          disabled={props.busy}
          onClick={props.onOpenPushDialogFromPartial}
        >
          <CloudUpload />
          <span>{t("git.commitAndPushOpenReviewAction")}</span>
        </Button>
        <Button
          type="button"
          data-testid="git-commit-partial-retry-push"
          disabled={props.busy}
          onClick={props.onRetryCommitPush}
        >
          {props.busy ? <AppSpinner /> : <RefreshCw />}
          <span>{t("git.commitAndPushRetryAction")}</span>
        </Button>
      </AppDialogFooter>
    </div>
  );
}

// Renders the Commit dialog footer with Cancel (or Cancel push while pushing), Commit, and Commit & Push actions.
function GitCommitFooterActions({
  amend,
  canSubmit,
  canPush,
  pushDisabledTooltip,
  busy,
  pushing,
  cancellingPush,
  onCancel,
  onCancelActivePush,
  onSubmitAndPush,
}: {
  amend: boolean;
  canSubmit: boolean;
  canPush: boolean;
  pushDisabledTooltip: string | null;
  busy: boolean;
  pushing: boolean;
  cancellingPush: boolean;
  onCancel: () => void;
  onCancelActivePush?: () => void;
  onSubmitAndPush?: () => void;
}) {
  const { t } = useTranslation();
  const commitAndPushDisabled = !canSubmit || !canPush;

  const commitAndPushButton = (
    <Button
      type="button"
      variant="outline"
      data-testid="git-commit-and-push-submit"
      disabled={commitAndPushDisabled}
      onClick={onSubmitAndPush}
    >
      {pushing ? <AppSpinner /> : <CloudUpload />}
      <span>{t("git.commitAndPushAction")}</span>
    </Button>
  );

  return (
    <AppDialogFooter
      flush={false}
      className="shrink-0 flex-row flex-wrap items-center justify-end gap-2"
    >
      <div className="flex items-center gap-2">
        {pushing ? (
          <GitCommitCancelPushButton
            cancellingPush={cancellingPush}
            onCancelActivePush={onCancelActivePush}
          />
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
        )}
        {commitAndPushDisabled && pushDisabledTooltip ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex">{commitAndPushButton}</span>
              }
            />
            <AppTooltipContent side="top">
              <span className="text-sm">{pushDisabledTooltip}</span>
            </AppTooltipContent>
          </Tooltip>
        ) : (
          commitAndPushButton
        )}
        <Button
          type="submit"
          data-testid="git-commit-submit"
          disabled={!canSubmit}
        >
          {busy && !pushing && <AppSpinner />}
          <span>
            {amend ? t("git.commitAmendAction") : t("git.commitConfirmAction")}
          </span>
        </Button>
      </div>
    </AppDialogFooter>
  );
}

// Renders the scope card, message textarea, include-unstaged/amend toggles, and error alert inside the commit form.
function GitCommitFormInputs({
  amend,
  amendEligibility,
  includeUnstaged,
  defaultBranchName,
  confirmDefaultBranch,
  completingOp,
  message,
  generatingMessage,
  generationError,
  shortcutHint,
  busy,
  scope,
  localizedError,
  onTextareaKeyDown,
  onMessageChange,
  onGenerateMessage,
  onCancelGenerateMessage,
  onAmendChange,
  onIncludeUnstagedChange,
  onConfirmDefaultBranchChange,
}: {
  amend: boolean;
  amendEligibility: CommitAmendEligibility;
  includeUnstaged: boolean;
  defaultBranchName: string | null;
  confirmDefaultBranch: boolean;
  completingOp: boolean;
  message: string;
  generatingMessage?: boolean;
  generationError?: string | null;
  shortcutHint: string;
  busy: boolean;
  scope: ReturnType<typeof computeCommitScopeSummary>;
  localizedError: string | null;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onMessageChange: (message: string) => void;
  onGenerateMessage?: () => void;
  onCancelGenerateMessage?: () => void;
  onAmendChange?: (amend: boolean) => void;
  onIncludeUnstagedChange: (includeUnstaged: boolean) => void;
  onConfirmDefaultBranchChange?: (confirmed: boolean) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <GitCommitMessageField
        message={message}
        shortcutHint={shortcutHint}
        busy={busy}
        hasChangesToSummarize={amend || scope.fileCount > 0}
        generatingMessage={generatingMessage}
        generationError={generationError}
        onTextareaKeyDown={onTextareaKeyDown}
        onMessageChange={onMessageChange}
        onGenerateMessage={onGenerateMessage}
        onCancelGenerateMessage={onCancelGenerateMessage}
      />

      <label
        htmlFor="git-commit-include-unstaged"
        className={cn(
          "flex items-center justify-between gap-3 border-t border-border-subtle pt-3 text-sm transition-colors",
          busy || !scope.hasUnstaged
            ? "cursor-default text-muted-foreground"
            : "cursor-pointer text-foreground",
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <AppCheckbox
            id="git-commit-include-unstaged"
            data-testid="git-commit-include-unstaged"
            checked={includeUnstaged}
            disabled={busy || !scope.hasUnstaged}
            onCheckedChange={(checked) =>
              onIncludeUnstagedChange(Boolean(checked))
            }
          />
          <span className="truncate font-medium">
            {t("git.commitIncludeUnstaged")}
          </span>
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          {t("git.commitUnstagedBadge", { count: scope.unstagedCount })}
        </span>
      </label>

      <GitCommitAmendControls
        amend={amend}
        eligibility={amendEligibility}
        busy={busy}
        onAmendChange={onAmendChange}
      />

      {!amend && scope.fileCount === 0 && !completingOp && (
        <p className="m-0 text-xs text-muted-foreground">
          {t("git.commitNoChangesInScope")}
        </p>
      )}

      {defaultBranchName && onConfirmDefaultBranchChange && (
        <label
          htmlFor="git-commit-confirm-default-branch"
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-surface-foreground"
        >
          <AppCheckbox
            id="git-commit-confirm-default-branch"
            data-testid="git-commit-confirm-default-branch"
            checked={confirmDefaultBranch}
            disabled={busy}
            onCheckedChange={(checked) =>
              onConfirmDefaultBranchChange(Boolean(checked))
            }
            className="mt-0.5"
          />
          <span className="leading-snug">
            {t("git.commitConfirmDefaultBranchLabel", {
              branch: defaultBranchName,
            })}
          </span>
        </label>
      )}

      {localizedError && (
        <StatusAlert
          tone="destructive"
          data-testid="git-commit-error"
          icon={<AlertCircle />}
          description={
            <span className="whitespace-pre-wrap wrap-break-word">
              {localizedError}
            </span>
          }
          className="rounded-xl py-2.5"
        />
      )}
    </>
  );
}

// Renders the interactive commit form body (scope card, precondition alerts, inputs, and footer).
function GitCommitDialogForm(props: {
  dialogProps: GitCommitDialogBodyProps;
  busy: boolean;
  pushing: boolean;
  cancellingPush: boolean;
}) {
  const { t } = useTranslation();
  const { dialogProps, busy, pushing, cancellingPush } = props;
  const scope = useMemo(
    () =>
      computeCommitScopeSummary(
        dialogProps.status,
        dialogProps.includeUnstaged,
      ),
    [dialogProps.includeUnstaged, dialogProps.status],
  );
  const amend = Boolean(dialogProps.amend);
  const summary = dialogProps.status?.summary ?? null;
  const amendEligibility = useMemo(
    () => evaluateCommitAmendEligibility(summary),
    [summary],
  );
  const guard = useMemo(
    () =>
      evaluateCommitSubmitGuard({
        status: dialogProps.status,
        includeUnstaged: dialogProps.includeUnstaged,
        message: dialogProps.message,
        pending: busy || Boolean(dialogProps.generatingMessage),
        amend,
      }),
    [
      amend,
      busy,
      dialogProps.generatingMessage,
      dialogProps.includeUnstaged,
      dialogProps.message,
      dialogProps.status,
    ],
  );

  const onDefaultBranch = isCommitTargetDefaultBranch(summary);
  const confirmDefaultBranch = Boolean(dialogProps.confirmDefaultBranch);
  const amendBlocksPush = amend && amendEligibility.isHeadPushed;
  const canPush =
    !amendBlocksPush &&
    canCommitAndPush(summary) &&
    (!onDefaultBranch || confirmDefaultBranch);
  const pushDisabledTooltip = amendBlocksPush
    ? t("git.commitAmendPushedWarning")
    : summary?.detachedHead
      ? t("git.commitAndPushDisabledDetached")
      : (summary?.remotes.length ?? 0) === 0
        ? t("git.commitAndPushDisabledNoRemote")
        : onDefaultBranch && !confirmDefaultBranch
          ? t("git.commitAndPushDisabledDefaultBranch")
          : null;
  const shortcutHint =
    dialogProps.platform === "macos" ? "⌘+Enter" : "Ctrl+Enter";
  const localizedError = dialogProps.errorKey
    ? t(dialogProps.errorKey)
    : dialogProps.errorDetail;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!guard.canSubmit) return;
    dialogProps.onSubmit();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      isModEnterSubmit(event.nativeEvent, dialogProps.platform) &&
      guard.canSubmit
    ) {
      event.preventDefault();
      dialogProps.onSubmit();
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <AppDialogBody className="flex flex-col gap-4 px-5 py-4">
        <GitCommitScopeCard
          amend={amend}
          includeUnstaged={dialogProps.includeUnstaged}
          scope={scope}
        />
        <GitCommitPreconditionAlerts
          missingIdentity={summary !== null && !hasGitIdentity(summary)}
          hasConflicts={(summary?.conflictedCount ?? 0) > 0}
          operationInProgress={summary?.operationInProgress ?? null}
          conflictAgentDisabled={dialogProps.conflictAgentDisabled}
          conflictAgentTooltip={dialogProps.conflictAgentTooltip}
          dispatchingConflictToAgent={dialogProps.dispatchingConflictToAgent}
          onResolveConflictsWithAgent={dialogProps.onResolveConflictsWithAgent}
        />
        <GitCommitFormInputs
          amend={amend}
          amendEligibility={amendEligibility}
          includeUnstaged={dialogProps.includeUnstaged}
          defaultBranchName={
            onDefaultBranch ? (summary?.currentBranch ?? null) : null
          }
          confirmDefaultBranch={confirmDefaultBranch}
          completingOp={isCompletableGitOperation(
            summary?.operationInProgress ?? null,
          )}
          message={dialogProps.message}
          generatingMessage={dialogProps.generatingMessage}
          generationError={dialogProps.generationError}
          shortcutHint={shortcutHint}
          busy={busy}
          scope={scope}
          localizedError={localizedError}
          onTextareaKeyDown={handleTextareaKeyDown}
          onMessageChange={dialogProps.onMessageChange}
          onGenerateMessage={dialogProps.onGenerateMessage}
          onCancelGenerateMessage={dialogProps.onCancelGenerateMessage}
          onAmendChange={dialogProps.onAmendChange}
          onIncludeUnstagedChange={dialogProps.onIncludeUnstagedChange}
          onConfirmDefaultBranchChange={
            dialogProps.onConfirmDefaultBranchChange
          }
        />
      </AppDialogBody>
      <GitCommitFooterActions
        amend={amend}
        canSubmit={guard.canSubmit}
        canPush={canPush}
        pushDisabledTooltip={pushDisabledTooltip}
        busy={busy}
        pushing={pushing}
        cancellingPush={cancellingPush}
        onCancel={dialogProps.onCancel}
        onCancelActivePush={dialogProps.onCancelActivePush}
        onSubmitAndPush={dialogProps.onSubmitAndPush}
      />
    </form>
  );
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function GitCommitDialogBody(props: GitCommitDialogBodyProps) {
  const { t } = useTranslation();
  const pushing = props.pushing ?? false;
  const cancellingPush = props.cancellingPush ?? false;
  const commitPushPartial = props.commitPushPartial ?? null;
  const busy = props.mutationPending || pushing;

  return (
    <>
      <AppDialogHeader flush>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AppDialogTitle className="text-xl font-semibold">
            {t("git.commitDialogTitle")}
          </AppDialogTitle>
          {props.branchSwitcherSlot}
        </div>
        <AppDialogDescription>
          {t("git.commitDialogDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      {commitPushPartial ? (
        <GitCommitPartialPushPanel
          partial={commitPushPartial}
          busy={busy}
          pushing={pushing}
          cancellingPush={cancellingPush}
          onCancelActivePush={props.onCancelActivePush}
          onRetryCommitPush={props.onRetryCommitPush}
          onOpenPushDialogFromPartial={props.onOpenPushDialogFromPartial}
          onClose={props.onCancel}
        />
      ) : (
        <GitCommitDialogForm
          dialogProps={props}
          busy={busy}
          pushing={pushing}
          cancellingPush={cancellingPush}
        />
      )}
    </>
  );
}

// Renders the shared local Git Commit dialog mounted by `ExecutionRootDeliveryHost`.
export function GitCommitDialog() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const status = useWorkspaceGitStore((state) => state.status);
  const gitWorkspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const workflowWorkspaceId = useGitWorkflowStore((state) => state.workspaceId);
  const [dispatchingConflict, setDispatchingConflict] = useState(false);
  const conflictAvailability = useConflictAgentAvailability({
    dispatching: dispatchingConflict,
    targetWorkspaceId: workflowWorkspaceId ?? gitWorkspaceId,
  });

  const open = useGitWorkflowStore((state) => state.commitDialogOpen);
  const amend = useGitWorkflowStore((state) => state.commitAmend);
  const includeUnstaged = useGitWorkflowStore(
    (state) => state.commitIncludeUnstaged,
  );
  const confirmDefaultBranch = useGitWorkflowStore(
    (state) => state.commitConfirmDefaultBranch,
  );
  const message = useGitWorkflowStore((state) => state.commitMessageDraft);
  const generatingMessage = useGitWorkflowStore(
    (state) => state.commitGeneratingMessage,
  );
  const generationError = useGitWorkflowStore(
    (state) => state.commitGenerationError,
  );
  const errorKey = useGitWorkflowStore((state) => state.commitErrorKey);
  const errorDetail = useGitWorkflowStore((state) => state.commitError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
  const pushing = useGitWorkflowStore((state) => state.pushing);
  const cancellingPush = useGitWorkflowStore((state) => state.cancellingPush);
  const commitPushPartial = useGitWorkflowStore(
    (state) => state.commitPushPartial,
  );
  const locked = mutationPending || pushing;

  const handleResolveConflictsWithAgent = () => {
    if (!status || dispatchingConflict) return;
    const prompt = buildWorkingTreeConflictPrompt({
      operationInProgress: status.summary.operationInProgress,
      currentBranch: status.summary.currentBranch,
      conflictedFiles: extractConflictedPathsFromStatus(status),
    });
    setDispatchingConflict(true);
    void dispatchGitConflictPromptToActiveThread({
      prompt,
      fallbackError: String(t("git.conflictSendToAgentFailed")),
      targetWorkspaceId: workflowWorkspaceId ?? gitWorkspaceId,
    })
      .then((ok) => {
        if (ok) {
          appToast.success(String(t("git.conflictSendToAgentSuccess")));
          gitWorkflowStore.getState().closeCommitDialog();
        }
      })
      .finally(() => setDispatchingConflict(false));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !locked) {
          gitWorkflowStore.getState().closeCommitDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-commit-dialog"
        showCloseButton={!locked}
        className="flex max-h-[85dvh] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <GitCommitDialogBody
          status={status}
          platform={platform}
          amend={amend}
          includeUnstaged={includeUnstaged}
          confirmDefaultBranch={confirmDefaultBranch}
          message={message}
          generatingMessage={generatingMessage}
          generationError={generationError}
          mutationPending={mutationPending}
          pushing={pushing}
          cancellingPush={cancellingPush}
          errorKey={errorKey}
          errorDetail={errorDetail}
          commitPushPartial={commitPushPartial}
          branchSwitcherSlot={<GitBranchSwitcher variant="dialog" />}
          conflictAgentDisabled={conflictAvailability.disabled}
          conflictAgentTooltip={
            conflictAvailability.reasonKey
              ? t(conflictAvailability.reasonKey)
              : null
          }
          dispatchingConflictToAgent={dispatchingConflict}
          onMessageChange={(next) =>
            gitWorkflowStore.getState().setCommitMessage(next)
          }
          onGenerateMessage={() =>
            void gitWorkflowStore.getState().generateCommitMessage()
          }
          onCancelGenerateMessage={() =>
            void gitWorkflowStore.getState().cancelCommitMessageGeneration()
          }
          onResolveConflictsWithAgent={handleResolveConflictsWithAgent}
          onAmendChange={(next) =>
            gitWorkflowStore.getState().setCommitAmend(next)
          }
          onIncludeUnstagedChange={(next) =>
            gitWorkflowStore.getState().setCommitIncludeUnstaged(next)
          }
          onConfirmDefaultBranchChange={(next) =>
            gitWorkflowStore.getState().setCommitConfirmDefaultBranch(next)
          }
          onSubmit={() => void gitWorkflowStore.getState().submitCommit()}
          onSubmitAndPush={() =>
            void submitCommitAndPushAndRefreshPullRequest()
          }
          onCancelActivePush={() =>
            void gitWorkflowStore.getState().cancelActivePush()
          }
          onRetryCommitPush={() => void retryCommitPushAndRefreshPullRequest()}
          onOpenPushDialogFromPartial={() =>
            void gitWorkflowStore.getState().openPushDialogFromCommitPartial()
          }
          onCancel={() =>
            gitWorkflowStore.getState().closeCommitDialog({ clearDraft: true })
          }
        />
      </AppDialogContent>
    </Dialog>
  );
}
