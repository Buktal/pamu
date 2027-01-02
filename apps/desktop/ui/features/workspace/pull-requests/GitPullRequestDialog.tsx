/**
 * Shell-mounted Pull Request creation and existing-PR continuation dialog.
 * Automatically runs `preparePullRequest` on open, locks dismissal while submitting,
 * hands off seamlessly to `GitPushDialog` when unpushed, and exports pure `GitPullRequestDialogBody`.
 */
import type {
  CommandFailureCode,
  CreatePullRequestResult,
  PreparePullRequestResult,
} from "@pamu/contracts";
import {
  AlertCircle,
  ExternalLink,
  Eye,
  GitPullRequest,
  RefreshCw,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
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
  handoffFromPullRequestToPush,
  openPullRequestStatusInChangesPane,
  pushAndCreatePullRequestAndRefreshGit,
} from "@/features/workspace/delivery/executionRootDelivery";
import { appToast } from "@/state";
import {
  GitPullRequestBranchGuards,
  GitPullRequestCreateForm,
  GitPullRequestExistingCard,
  GitPullRequestSuccessCard,
  GitPullRequestUnavailableSection,
} from "./GitPullRequestDialogSections";
import {
  evaluatePullRequestCreateGuard,
  evaluatePullRequestPushAndCreateGuard,
  needsPushBeforePullRequest,
  resolveUnavailableGuidance,
} from "./pullRequestModel";
import { pullRequestStore, usePullRequestStore } from "./pullRequestStore";

export interface GitPullRequestDialogBodyProps {
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  selectedTargetRemote?: string | null;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  generatingDraft?: boolean;
  generationError?: string | null;
  pushingBeforeCreate?: boolean;
  pushError?: string | null;
  confirmDefaultBranchPush?: boolean;
  requiresDefaultBranchPushConfirm?: boolean;
  creating: boolean;
  createResult: CreatePullRequestResult | null;
  createError: string | null;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;
  onTargetRemoteChange?: (remoteName: string) => void;
  onConfirmDefaultBranchPushChange?: (confirmed: boolean) => void;
  onBaseBranchChange: (baseBranch: string) => void;
  onTitleChange: (title: string) => void;
  onBodyChange: (body: string) => void;
  onDraftChange: (draft: boolean) => void;
  onGenerateDraft?: () => void;
  onCancelGenerateDraft?: () => void;
  onRecheck: () => void;
  onPushBranchFirst: () => void;
  onPushAndCreate?: () => void;
  onCancelPush?: () => void;
  onSubmit: () => void;
  onViewStatus: () => void;
  onOpenInBrowser: (url: string) => void;
  onClose: () => void;
}

// Renders pre-flight loading and prepare-error banners (including errors after a stale prepare result).
function GitPullRequestPrepareBanners({
  preparing,
  prepareResult,
  prepareError,
  prepareErrorId,
  onRecheck,
}: {
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {preparing && !prepareResult && (
        <div
          data-testid="pr-preparing-loading"
          className="flex items-center justify-center gap-2 rounded-xl bg-surface-recessed py-8 text-sm text-muted-foreground"
        >
          <AppSpinner className="size-4" />
          <span>{t("pullRequests.preparingMessage")}</span>
        </div>
      )}

      {prepareError && (
        <StatusAlert
          tone="destructive"
          data-testid="pr-prepare-error"
          icon={<AlertCircle />}
          title={t("pullRequests.prepareErrorTitle")}
          description={
            prepareErrorId
              ? `${prepareError} (${prepareErrorId})`
              : prepareError
          }
          className="rounded-xl py-2.5"
          action={
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="pr-recheck-action"
              onClick={onRecheck}
            >
              <RefreshCw />
              <span>{t("pullRequests.recheckAction")}</span>
            </Button>
          }
        />
      )}
    </>
  );
}

// Renders the unified modal footer actions matching the active PR lifecycle state.
function GitPullRequestDialogFooter({
  prepareResult,
  createResult,
  showUnavailable,
  showCreateForm,
  creating,
  pushingBeforeCreate,
  draft,
  hasCreateError,
  canSubmit,
  canPushAndCreate,
  onRecheck,
  onOpenInBrowser,
  onViewStatus,
  onClose,
  onPushAndCreate,
  onCancelPush,
  onSubmit,
}: {
  prepareResult: PreparePullRequestResult | null;
  createResult: CreatePullRequestResult | null;
  showUnavailable: boolean;
  showCreateForm: boolean;
  creating: boolean;
  pushingBeforeCreate: boolean;
  draft: boolean;
  hasCreateError: boolean;
  canSubmit: boolean;
  canPushAndCreate: boolean;
  onRecheck: () => void;
  onOpenInBrowser: (url: string) => void;
  onViewStatus: () => void;
  onClose: () => void;
  onPushAndCreate?: () => void;
  onCancelPush?: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const busy = creating || pushingBeforeCreate;
  const existingPr = prepareResult?.existingPullRequest ?? null;
  const showPushAndCreate =
    showCreateForm &&
    needsPushBeforePullRequest(prepareResult) &&
    Boolean(onPushAndCreate);
  const showCreateAlongsidePush =
    showPushAndCreate && Boolean(prepareResult?.branchPushed);
  const submitLabel = creating
    ? t("pullRequests.creatingAction")
    : draft
      ? t("pullRequests.createDraftAction")
      : hasCreateError
        ? t("pullRequests.createRetryAction")
        : t("pullRequests.createAction");
  const pushAndCreateLabel = pushingBeforeCreate
    ? t("pullRequests.pushingBeforeCreateAction")
    : creating
      ? t("pullRequests.creatingAction")
      : draft
        ? t("pullRequests.pushAndCreateDraftAction")
        : t("pullRequests.pushAndCreateAction");

  if (createResult) {
    return (
      <AppDialogFooter
        flush={false}
        className="shrink-0 flex-row items-center justify-end gap-2 bg-transparent"
      >
        <Button
          type="button"
          variant="outline"
          data-testid="pr-success-view-status"
          onClick={onViewStatus}
        >
          <Eye />
          <span>{t("pullRequests.viewStatusAndChecksAction")}</span>
        </Button>
        <Button
          type="button"
          data-testid="pr-success-open-browser"
          onClick={() => onOpenInBrowser(createResult.pullRequest.url)}
        >
          <ExternalLink />
          <span>{t("pullRequests.openInBrowserAction")}</span>
        </Button>
      </AppDialogFooter>
    );
  }

  if (existingPr) {
    return (
      <AppDialogFooter
        flush={false}
        className="shrink-0 flex-row items-center justify-end gap-2 bg-transparent"
      >
        <Button
          type="button"
          variant="outline"
          data-testid="pr-existing-view-status"
          onClick={onViewStatus}
        >
          <Eye />
          <span>{t("pullRequests.viewStatusAndChecksAction")}</span>
        </Button>
        <Button
          type="button"
          data-testid="pr-existing-open-browser"
          onClick={() => onOpenInBrowser(existingPr.url)}
        >
          <ExternalLink />
          <span>{t("pullRequests.openInBrowserAction")}</span>
        </Button>
      </AppDialogFooter>
    );
  }

  if (showUnavailable && prepareResult) {
    const guidance = prepareResult.unavailableReason
      ? resolveUnavailableGuidance(
          prepareResult.unavailableReason,
          prepareResult.host,
          prepareResult.compareUrl,
          prepareResult.forgeKind,
        )
      : null;
    return (
      <AppDialogFooter
        flush={false}
        className="shrink-0 flex-row items-center justify-end gap-2 bg-transparent"
      >
        <Button type="button" variant="outline" onClick={onClose}>
          {t("pullRequests.closeAction")}
        </Button>
        {guidance?.showCompareLink && prepareResult.compareUrl && (
          <Button
            type="button"
            variant="default"
            data-testid="pr-open-compare-url"
            onClick={() => onOpenInBrowser(prepareResult.compareUrl as string)}
          >
            <ExternalLink />
            <span>{t("pullRequests.openCompareLinkAction")}</span>
          </Button>
        )}
        {guidance?.canRecheck && (
          <Button
            type="button"
            variant="outline"
            data-testid="pr-recheck-action"
            onClick={onRecheck}
          >
            <RefreshCw />
            <span>{t("pullRequests.recheckAction")}</span>
          </Button>
        )}
      </AppDialogFooter>
    );
  }

  return (
    <AppDialogFooter
      flush={false}
      className="shrink-0 flex-row items-center justify-end gap-2 bg-transparent"
    >
      <Button
        type="button"
        variant="outline"
        data-testid={
          pushingBeforeCreate ? "pr-cancel-push" : "pr-cancel-action"
        }
        disabled={creating && !pushingBeforeCreate}
        onClick={pushingBeforeCreate && onCancelPush ? onCancelPush : onClose}
      >
        {showCreateForm
          ? t("pullRequests.cancelAction")
          : t("pullRequests.closeAction")}
      </Button>
      {showCreateForm &&
        (showPushAndCreate ? (
          <>
            {showCreateAlongsidePush && (
              <Button
                type="button"
                variant="outline"
                data-testid="pr-create-submit"
                disabled={!canSubmit}
                onClick={onSubmit}
              >
                {creating && !pushingBeforeCreate ? (
                  <AppSpinner />
                ) : (
                  <GitPullRequest />
                )}
                <span>{submitLabel}</span>
              </Button>
            )}
            <Button
              type="button"
              data-testid="pr-push-and-create-submit"
              disabled={!canPushAndCreate}
              onClick={onPushAndCreate}
            >
              {busy ? <AppSpinner /> : <GitPullRequest />}
              <span>{pushAndCreateLabel}</span>
            </Button>
          </>
        ) : (
          <Button
            type="button"
            data-testid="pr-create-submit"
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {creating ? <AppSpinner /> : <GitPullRequest />}
            <span>{submitLabel}</span>
          </Button>
        ))}
    </AppDialogFooter>
  );
}

// Renders the active PR dialog content section matching prepare/create lifecycle state.
function GitPullRequestDialogSectionsBody(props: {
  dialogProps: GitPullRequestDialogBodyProps;
  showUnavailable: boolean;
  showCreateForm: boolean;
  onSubmitShortcut?: () => void;
}) {
  const { dialogProps, showUnavailable, showCreateForm, onSubmitShortcut } =
    props;
  const existingPr = dialogProps.prepareResult?.existingPullRequest ?? null;

  return (
    <>
      <GitPullRequestPrepareBanners
        preparing={dialogProps.preparing}
        prepareResult={dialogProps.prepareResult}
        prepareError={dialogProps.prepareError}
        prepareErrorId={dialogProps.prepareErrorId}
        onRecheck={dialogProps.onRecheck}
      />
      {dialogProps.createResult && (
        <GitPullRequestSuccessCard result={dialogProps.createResult} />
      )}
      {!dialogProps.createResult && existingPr && (
        <GitPullRequestExistingCard pullRequest={existingPr} />
      )}
      {showUnavailable && dialogProps.prepareResult && (
        <GitPullRequestUnavailableSection prepare={dialogProps.prepareResult} />
      )}
      {showCreateForm && dialogProps.prepareResult && (
        <>
          <GitPullRequestBranchGuards
            prepare={dialogProps.prepareResult}
            baseBranch={dialogProps.baseBranch}
            disabled={
              dialogProps.creating ||
              Boolean(dialogProps.pushingBeforeCreate) ||
              dialogProps.preparing
            }
            onPushBranchFirst={dialogProps.onPushBranchFirst}
          />
          <GitPullRequestCreateForm
            prepare={dialogProps.prepareResult}
            selectedTargetRemote={dialogProps.selectedTargetRemote ?? null}
            baseBranch={dialogProps.baseBranch}
            title={dialogProps.title}
            body={dialogProps.body}
            draft={dialogProps.draft}
            generatingDraft={dialogProps.generatingDraft}
            generationError={dialogProps.generationError}
            disabled={
              dialogProps.creating ||
              Boolean(dialogProps.pushingBeforeCreate) ||
              dialogProps.preparing
            }
            pushError={dialogProps.pushError ?? null}
            requiresDefaultBranchPushConfirm={Boolean(
              dialogProps.requiresDefaultBranchPushConfirm,
            )}
            confirmDefaultBranchPush={Boolean(
              dialogProps.confirmDefaultBranchPush,
            )}
            createError={dialogProps.createError}
            createErrorCode={dialogProps.createErrorCode}
            createErrorId={dialogProps.createErrorId}
            onTargetRemoteChange={dialogProps.onTargetRemoteChange}
            onConfirmDefaultBranchPushChange={
              dialogProps.onConfirmDefaultBranchPushChange
            }
            onBaseBranchChange={dialogProps.onBaseBranchChange}
            onTitleChange={dialogProps.onTitleChange}
            onBodyChange={dialogProps.onBodyChange}
            onDraftChange={dialogProps.onDraftChange}
            onGenerateDraft={dialogProps.onGenerateDraft}
            onCancelGenerateDraft={dialogProps.onCancelGenerateDraft}
            onRecheck={dialogProps.onRecheck}
            onSubmitShortcut={onSubmitShortcut}
          />
        </>
      )}
    </>
  );
}

// Pure dialog body shared between the shell-mounted PR modal and static-markup tests.
export function GitPullRequestDialogBody(props: GitPullRequestDialogBodyProps) {
  const { t } = useTranslation();
  const pushingBeforeCreate = Boolean(props.pushingBeforeCreate);
  const submitBlocked = props.creating || Boolean(props.generatingDraft);
  const guard = useMemo(
    () =>
      evaluatePullRequestCreateGuard({
        prepare: props.prepareResult,
        baseBranch: props.baseBranch,
        title: props.title,
        preparing: props.preparing,
        creating: submitBlocked,
        pushingBeforeCreate,
      }),
    [
      props.baseBranch,
      props.prepareResult,
      props.preparing,
      props.title,
      pushingBeforeCreate,
      submitBlocked,
    ],
  );
  const canPushAndCreate = useMemo(
    () =>
      evaluatePullRequestPushAndCreateGuard({
        prepare: props.prepareResult,
        baseBranch: props.baseBranch,
        title: props.title,
        preparing: props.preparing,
        creating: submitBlocked,
        pushingBeforeCreate,
      }),
    [
      props.baseBranch,
      props.prepareResult,
      props.preparing,
      props.title,
      pushingBeforeCreate,
      submitBlocked,
    ],
  );

  const existingPr = props.prepareResult?.existingPullRequest ?? null;
  const hasPrepare =
    !props.createResult && !existingPr && props.prepareResult !== null;
  const showUnavailable =
    hasPrepare && props.prepareResult?.unavailableReason !== null;
  const showCreateForm =
    hasPrepare && props.prepareResult?.unavailableReason === null;

  return (
    <>
      <AppDialogHeader flush>
        <AppDialogTitle className="text-xl font-semibold">
          {t("pullRequests.dialogTitle")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("pullRequests.dialogDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-3.5 px-5 py-4">
        <GitPullRequestDialogSectionsBody
          dialogProps={props}
          showUnavailable={showUnavailable}
          showCreateForm={showCreateForm}
          onSubmitShortcut={
            canPushAndCreate && props.onPushAndCreate
              ? props.onPushAndCreate
              : guard.canSubmit
                ? props.onSubmit
                : undefined
          }
        />
      </AppDialogBody>

      <GitPullRequestDialogFooter
        prepareResult={props.prepareResult}
        createResult={props.createResult}
        showUnavailable={showUnavailable}
        showCreateForm={showCreateForm}
        creating={props.creating}
        pushingBeforeCreate={pushingBeforeCreate}
        draft={props.draft}
        hasCreateError={Boolean(props.createError)}
        canSubmit={guard.canSubmit}
        canPushAndCreate={canPushAndCreate}
        onRecheck={props.onRecheck}
        onOpenInBrowser={props.onOpenInBrowser}
        onViewStatus={props.onViewStatus}
        onClose={props.onClose}
        onPushAndCreate={props.onPushAndCreate}
        onCancelPush={props.onCancelPush}
        onSubmit={props.onSubmit}
      />
    </>
  );
}

// Shell-mounted controlled Pull Request dialog locked while submitting.
export function GitPullRequestDialog() {
  const { t } = useTranslation();
  const open = usePullRequestStore((state) => state.dialogOpen);
  const preparing = usePullRequestStore((state) => state.preparing);
  const prepareResult = usePullRequestStore((state) => state.prepareResult);
  const prepareError = usePullRequestStore((state) => state.prepareError);
  const prepareErrorId = usePullRequestStore((state) => state.prepareErrorId);
  const selectedTargetRemote = usePullRequestStore(
    (state) => state.selectedTargetRemote,
  );
  const baseBranch = usePullRequestStore((state) => state.baseBranch);
  const title = usePullRequestStore((state) => state.title);
  const body = usePullRequestStore((state) => state.body);
  const draft = usePullRequestStore((state) => state.draft);
  const generatingDraft = usePullRequestStore((state) => state.generatingDraft);
  const generationError = usePullRequestStore((state) => state.generationError);
  const pushingBeforeCreate = usePullRequestStore(
    (state) => state.pushingBeforeCreate,
  );
  const pushError = usePullRequestStore((state) => state.pushError);
  const confirmDefaultBranchPush = usePullRequestStore(
    (state) => state.confirmDefaultBranchPush,
  );
  const requiresDefaultBranchPushConfirm = usePullRequestStore(
    (state) => state.requiresDefaultBranchPushConfirm,
  );
  const creating = usePullRequestStore((state) => state.creating);
  const busy = creating || pushingBeforeCreate;
  const createResult = usePullRequestStore((state) => state.createResult);
  const createError = usePullRequestStore((state) => state.createError);
  const createErrorCode = usePullRequestStore((state) => state.createErrorCode);
  const createErrorId = usePullRequestStore((state) => state.createErrorId);

  // Opens an external PR or compare URL through the validated host opener.
  const handleOpenInBrowser = (url: string) => {
    void openExternalUrl(url).catch(() => {
      appToast.error(t("pullRequests.openExternalUrlFailed"));
    });
  };

  // Closes the PR modal and opens the Changes pane with the PR status & checks popover.
  const handleViewStatus = () => {
    openPullRequestStatusInChangesPane();
  };

  // Closes the PR modal and hands off directly to `GitPushDialog` to push first.
  const handlePushBranchFirst = () => {
    void handoffFromPullRequestToPush();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          pullRequestStore.getState().closePullRequestDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-pull-request-dialog"
        showCloseButton={!busy}
        className="flex max-h-[85dvh] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <GitPullRequestDialogBody
          preparing={preparing}
          prepareResult={prepareResult}
          prepareError={prepareError}
          prepareErrorId={prepareErrorId}
          selectedTargetRemote={selectedTargetRemote}
          baseBranch={baseBranch}
          title={title}
          body={body}
          draft={draft}
          generatingDraft={generatingDraft}
          generationError={generationError}
          pushingBeforeCreate={pushingBeforeCreate}
          pushError={pushError}
          confirmDefaultBranchPush={confirmDefaultBranchPush}
          requiresDefaultBranchPushConfirm={requiresDefaultBranchPushConfirm}
          creating={creating}
          createResult={createResult}
          createError={createError}
          createErrorCode={createErrorCode}
          createErrorId={createErrorId}
          onTargetRemoteChange={(remoteName) =>
            void pullRequestStore.getState().setTargetRemote(remoteName)
          }
          onConfirmDefaultBranchPushChange={(confirmed) =>
            pullRequestStore.getState().setConfirmDefaultBranchPush(confirmed)
          }
          onBaseBranchChange={(value) =>
            pullRequestStore.getState().setBaseBranch(value)
          }
          onTitleChange={(value) => pullRequestStore.getState().setTitle(value)}
          onBodyChange={(value) => pullRequestStore.getState().setBody(value)}
          onDraftChange={(value) => pullRequestStore.getState().setDraft(value)}
          onGenerateDraft={() =>
            void pullRequestStore.getState().generatePullRequestDraft()
          }
          onCancelGenerateDraft={() =>
            void pullRequestStore.getState().cancelPullRequestDraftGeneration()
          }
          onRecheck={() =>
            void pullRequestStore.getState().recheckPreparePullRequest()
          }
          onPushBranchFirst={handlePushBranchFirst}
          onPushAndCreate={() => void pushAndCreatePullRequestAndRefreshGit()}
          onCancelPush={() =>
            void pullRequestStore.getState().cancelPushBeforeCreate()
          }
          onSubmit={() =>
            void pullRequestStore.getState().submitCreatePullRequest()
          }
          onViewStatus={handleViewStatus}
          onOpenInBrowser={handleOpenInBrowser}
          onClose={() => pullRequestStore.getState().closePullRequestDialog()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
