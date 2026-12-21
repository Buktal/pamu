/**
 * Host-mounted Git Push verification dialog.
 * Composes `GitPushDialogSections` with push lifecycle states (loading, preview error,
 * in-flight cancellation, structured failure retry, and post-push one-click Create/View PR continuation).
 */
import type {
  GitPushBranchResult,
  GitPushPreview,
  PullRequestSnapshot,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  GitBranch,
  GitPullRequest,
  Lock,
  RefreshCw,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useWriteLeaseBusy } from "@/features/workspace/git/writeLeaseStore";
import {
  GitPushCommitsSection,
  GitPushDefaultBranchGuard,
  GitPushFailureSection,
  GitPushVerificationCard,
} from "./GitPushDialogSections";
import {
  dispatchOpenPullRequestDialog,
  evaluatePushSubmitGuard,
  type GitPushFailureState,
  isOpenPullRequest,
  resolvePushFailureCopyKeys,
} from "./gitPushModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitPushDialogBodyProps {
  preview: GitPushPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  previewErrorId: string | null;
  selectedRemote: string | null;
  confirmDefaultBranch: boolean;
  writeLeaseBusy: boolean;
  pushing: boolean;
  cancellingPush: boolean;
  pushResult: GitPushBranchResult | null;
  pushFailure: GitPushFailureState | null;
  activeBranchPullRequest: PullRequestSnapshot | null;
  onSelectRemote: (remoteName: string) => void;
  onRefreshPreview: () => void;
  onConfirmDefaultBranchChange: (confirmed: boolean) => void;
  onSwitchToCreateBranch: () => void;
  onSubmit: () => void;
  onCancelActivePush: () => void;
  onOpenPullRequest: () => void;
  onClose: () => void;
}

// Renders action buttons matching the active push lifecycle state (pushing, succeeded, or pre-push/retry).
function GitPushDialogFooter({
  preview,
  pushing,
  cancellingPush,
  pushResult,
  pushFailure,
  activeBranchPullRequest,
  canSubmit,
  onCancelActivePush,
  onOpenPullRequest,
  onSubmit,
  onClose,
}: {
  preview: GitPushPreview | null;
  pushing: boolean;
  cancellingPush: boolean;
  pushResult: GitPushBranchResult | null;
  pushFailure: GitPushFailureState | null;
  activeBranchPullRequest: PullRequestSnapshot | null;
  canSubmit: boolean;
  onCancelActivePush: () => void;
  onOpenPullRequest: () => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  if (pushResult?.ok) {
    const openPr = isOpenPullRequest(activeBranchPullRequest)
      ? activeBranchPullRequest
      : null;
    return (
      <DialogFooter className="mx-0 mb-0 flex-row items-center justify-end gap-2 border-0 bg-transparent p-0 pt-2">
        <Button type="button" variant="secondary" onClick={onClose}>
          {t("git.pushCloseAction")}
        </Button>
        <Button
          type="button"
          data-testid="git-push-open-pr"
          onClick={onOpenPullRequest}
        >
          <GitPullRequest />
          <span>
            {openPr
              ? t("git.pushViewPrAction", { number: openPr.number })
              : t("git.pushOpenPrAction")}
          </span>
        </Button>
      </DialogFooter>
    );
  }

  if (pushing) {
    return (
      <DialogFooter className="mx-0 mb-0 flex-row items-center justify-end gap-2 border-0 bg-transparent p-0 pt-2">
        <Button
          type="button"
          variant="destructive-outline"
          data-testid="git-push-cancel-active"
          disabled={cancellingPush}
          onClick={onCancelActivePush}
        >
          {cancellingPush && <Spinner />}
          <span>
            {cancellingPush
              ? t("git.pushCancellingAction")
              : t("git.pushCancelActiveAction")}
          </span>
        </Button>
        <Button type="button" disabled data-testid="git-push-submit">
          <Spinner />
          <span>{t("git.pushingAction")}</span>
        </Button>
      </DialogFooter>
    );
  }

  const submitLabel = pushFailure
    ? t("git.pushRetryAction")
    : preview?.setUpstream
      ? t("git.pushPublishConfirmAction")
      : t("git.pushConfirmAction");

  return (
    <DialogFooter className="mx-0 mb-0 flex-row items-center justify-end gap-2 border-0 bg-transparent p-0 pt-2">
      <Button type="button" variant="secondary" onClick={onClose}>
        {t("deleteThreadDialog.cancel")}
      </Button>
      <Button
        type="button"
        data-testid="git-push-submit"
        disabled={!canSubmit}
        onClick={onSubmit}
      >
        <CloudUpload />
        <span>{submitLabel}</span>
      </Button>
    </DialogFooter>
  );
}

// Renders the post-push success banner showing branch/remote destination and any new upstream tracking.
function GitPushSuccessBanner({
  pushResult,
  preview,
}: {
  pushResult: GitPushBranchResult;
  preview: GitPushPreview | null;
}) {
  const { t } = useTranslation();

  return (
    <StatusAlert
      tone="success"
      data-testid="git-push-success"
      icon={<CheckCircle2 />}
      title={t("git.pushSuccessTitle")}
      description={
        <div className="flex flex-col gap-1">
          <span>
            {t("git.pushSuccessDescription", {
              localBranch: pushResult.localBranch ?? preview?.localBranch ?? "",
              remote: pushResult.remoteName ?? preview?.remoteName ?? "",
              targetBranch:
                pushResult.targetBranch ?? preview?.targetBranch ?? "",
            })}
          </span>
          {pushResult.setUpstream && pushResult.upstreamBranch && (
            <span className="font-mono text-xs">
              {t("git.pushSuccessUpstreamNote", {
                upstream: pushResult.upstreamBranch,
              })}
            </span>
          )}
        </div>
      }
      className="rounded-xl py-3"
    />
  );
}

// Renders preview loading, preview error, unavailable state, or push-success banners.
function GitPushOutcomeBanners({
  preview,
  previewLoading,
  previewError,
  previewErrorId,
  pushResult,
  onRefreshPreview,
  onSwitchToCreateBranch,
}: {
  preview: GitPushPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  previewErrorId: string | null;
  pushResult: GitPushBranchResult | null;
  onRefreshPreview: () => void;
  onSwitchToCreateBranch: () => void;
}) {
  const { t } = useTranslation();
  const unavailableCopy =
    preview && !preview.available
      ? resolvePushFailureCopyKeys(preview.failureKind ?? "unknown")
      : null;

  return (
    <>
      {previewLoading && !preview && (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border-subtle bg-panel py-8 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>{t("git.pushPreviewLoading")}</span>
        </div>
      )}

      {previewError && !preview && (
        <StatusAlert
          tone="destructive"
          data-testid="git-push-preview-error"
          icon={<AlertCircle />}
          title={t("git.pushPreviewErrorTitle")}
          description={
            previewErrorId
              ? `${previewError} (${previewErrorId})`
              : previewError
          }
          className="rounded-xl py-2.5"
          action={
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onRefreshPreview}
            >
              <RefreshCw />
              <span>{t("git.pushPreviewRetry")}</span>
            </Button>
          }
        />
      )}

      {preview && !preview.available && unavailableCopy && (
        <StatusAlert
          tone="warning"
          data-testid="git-push-unavailable"
          icon={<AlertTriangle />}
          title={t(unavailableCopy.titleKey)}
          description={preview.message ?? t(unavailableCopy.guidanceKey)}
          className="rounded-xl py-2.5"
          action={
            preview.failureKind === "detached_head" ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onSwitchToCreateBranch}
              >
                <GitBranch />
                <span>{t("git.createBranchAction")}</span>
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onRefreshPreview}
              >
                <RefreshCw />
                <span>{t("git.pushPreviewRetry")}</span>
              </Button>
            )
          }
        />
      )}

      {pushResult?.ok && (
        <GitPushSuccessBanner pushResult={pushResult} preview={preview} />
      )}
    </>
  );
}

// Renders pre-push verification card, status warnings, outgoing commits, and default-branch guard.
function GitPushReadyContent({
  preview,
  selectedRemote,
  confirmDefaultBranch,
  writeLeaseBusy,
  disabled,
  onSelectRemote,
  onConfirmDefaultBranchChange,
  onSwitchToCreateBranch,
}: {
  preview: GitPushPreview;
  selectedRemote: string | null;
  confirmDefaultBranch: boolean;
  writeLeaseBusy: boolean;
  disabled: boolean;
  onSelectRemote: (remoteName: string) => void;
  onConfirmDefaultBranchChange: (confirmed: boolean) => void;
  onSwitchToCreateBranch: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <GitPushVerificationCard
        preview={preview}
        selectedRemote={selectedRemote}
        disabled={disabled}
        onSelectRemote={onSelectRemote}
      />

      {writeLeaseBusy && (
        <StatusAlert
          tone="warning"
          icon={<Lock />}
          description={t("git.errorWriteLeaseBusy")}
          className="rounded-xl py-2.5"
        />
      )}

      {preview.behindCount > 0 && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          description={t("git.pushBehindWarning", {
            count: preview.behindCount,
          })}
          className="rounded-xl py-2.5"
        />
      )}

      {preview.dirty && (
        <StatusAlert
          tone="neutral"
          description={t("git.pushDirtyNotice")}
          className="rounded-xl py-2"
        />
      )}

      <GitPushCommitsSection preview={preview} />

      {preview.isDefaultBranch && preview.localBranch && (
        <GitPushDefaultBranchGuard
          branchName={preview.localBranch}
          confirmed={confirmDefaultBranch}
          disabled={disabled}
          onConfirmedChange={onConfirmDefaultBranchChange}
          onSwitchToCreateBranch={onSwitchToCreateBranch}
        />
      )}
    </>
  );
}

// Pure dialog body shared between the host-mounted Push modal and static-markup unit tests.
export function GitPushDialogBody(props: GitPushDialogBodyProps) {
  const { t } = useTranslation();

  const guard = useMemo(
    () =>
      evaluatePushSubmitGuard({
        preview: props.preview,
        confirmDefaultBranch: props.confirmDefaultBranch,
        writeLeaseBusy: props.writeLeaseBusy,
        pushing: props.pushing,
        previewLoading: props.previewLoading,
      }),
    [
      props.confirmDefaultBranch,
      props.preview,
      props.previewLoading,
      props.pushing,
      props.writeLeaseBusy,
    ],
  );

  return (
    <>
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <AppDialogTitle className="flex items-center gap-2 text-lg font-medium">
          <CloudUpload className="size-4 text-muted-foreground" />
          <span>{t("git.pushDialogTitle")}</span>
        </AppDialogTitle>
        <AppDialogDescription>
          {props.preview?.setUpstream
            ? t("git.pushDialogDescriptionPublish")
            : t("git.pushDialogDescriptionTracked")}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3.5 px-6 pb-6">
        <GitPushOutcomeBanners
          preview={props.preview}
          previewLoading={props.previewLoading}
          previewError={props.previewError}
          previewErrorId={props.previewErrorId}
          pushResult={props.pushResult}
          onRefreshPreview={props.onRefreshPreview}
          onSwitchToCreateBranch={props.onSwitchToCreateBranch}
        />

        {props.preview?.available && !props.pushResult?.ok && (
          <GitPushReadyContent
            preview={props.preview}
            selectedRemote={props.selectedRemote}
            confirmDefaultBranch={props.confirmDefaultBranch}
            writeLeaseBusy={props.writeLeaseBusy}
            disabled={props.pushing || props.previewLoading}
            onSelectRemote={props.onSelectRemote}
            onConfirmDefaultBranchChange={props.onConfirmDefaultBranchChange}
            onSwitchToCreateBranch={props.onSwitchToCreateBranch}
          />
        )}

        {props.pushing && (
          <StatusAlert
            tone="info"
            data-testid="git-push-in-progress"
            icon={<Spinner />}
            title={t("git.pushInProgressTitle")}
            description={t("git.pushInProgressDescription")}
            className="rounded-xl py-2.5"
          />
        )}

        {props.pushFailure && !props.pushing && (
          <GitPushFailureSection failure={props.pushFailure} />
        )}

        <GitPushDialogFooter
          preview={props.preview}
          pushing={props.pushing}
          cancellingPush={props.cancellingPush}
          pushResult={props.pushResult}
          pushFailure={props.pushFailure}
          activeBranchPullRequest={props.activeBranchPullRequest}
          canSubmit={guard.canSubmit}
          onCancelActivePush={props.onCancelActivePush}
          onOpenPullRequest={props.onOpenPullRequest}
          onSubmit={props.onSubmit}
          onClose={props.onClose}
        />
      </div>
    </>
  );
}

// Renders the shared controlled Git Push dialog mounted inside `GitWorkflowHost`.
export function GitPushDialog() {
  const writeLeaseBusy = useWriteLeaseBusy();
  const open = useGitWorkflowStore((state) => state.pushDialogOpen);
  const preview = useGitWorkflowStore((state) => state.pushPreview);
  const previewLoading = useGitWorkflowStore(
    (state) => state.pushPreviewLoading,
  );
  const previewError = useGitWorkflowStore((state) => state.pushPreviewError);
  const previewErrorId = useGitWorkflowStore(
    (state) => state.pushPreviewErrorId,
  );
  const selectedRemote = useGitWorkflowStore((state) => state.selectedRemote);
  const confirmDefaultBranch = useGitWorkflowStore(
    (state) => state.confirmDefaultBranch,
  );
  const pushing = useGitWorkflowStore((state) => state.pushing);
  const cancellingPush = useGitWorkflowStore((state) => state.cancellingPush);
  const pushResult = useGitWorkflowStore((state) => state.pushResult);
  const pushFailure = useGitWorkflowStore((state) => state.pushFailure);
  const activeBranchPullRequest = useGitWorkflowStore(
    (state) => state.activeBranchPullRequest,
  );
  const workspaceId = useGitWorkflowStore((state) => state.workspaceId);
  const worktreePath = useGitWorkflowStore((state) => state.worktreePath);

  // Dispatches the decoupled PR dialog or status-popover open event after push and closes the push modal.
  const handleOpenPullRequest = () => {
    const branchName = pushResult?.localBranch ?? preview?.localBranch ?? null;
    const preferStatusPopover = isOpenPullRequest(activeBranchPullRequest);
    gitWorkflowStore.getState().closePushDialog();
    dispatchOpenPullRequestDialog({
      workspaceId,
      worktreePath,
      branchName,
      preferStatusPopover,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pushing) {
          gitWorkflowStore.getState().closePushDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-push-dialog"
        showCloseButton={!pushing}
        className="max-w-lg gap-0 overflow-hidden p-0"
      >
        <GitPushDialogBody
          preview={preview}
          previewLoading={previewLoading}
          previewError={previewError}
          previewErrorId={previewErrorId}
          selectedRemote={selectedRemote}
          confirmDefaultBranch={confirmDefaultBranch}
          writeLeaseBusy={writeLeaseBusy}
          pushing={pushing}
          cancellingPush={cancellingPush}
          pushResult={pushResult}
          pushFailure={pushFailure}
          activeBranchPullRequest={activeBranchPullRequest}
          onSelectRemote={(remote) =>
            void gitWorkflowStore.getState().selectPushRemote(remote)
          }
          onRefreshPreview={() =>
            void gitWorkflowStore.getState().refreshPushPreview()
          }
          onConfirmDefaultBranchChange={(confirmed) =>
            gitWorkflowStore.getState().setConfirmDefaultBranch(confirmed)
          }
          onSwitchToCreateBranch={() =>
            gitWorkflowStore.getState().switchFromPushToCreateBranch()
          }
          onSubmit={() => void gitWorkflowStore.getState().submitPush()}
          onCancelActivePush={() =>
            void gitWorkflowStore.getState().cancelActivePush()
          }
          onOpenPullRequest={handleOpenPullRequest}
          onClose={() => gitWorkflowStore.getState().closePushDialog()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
