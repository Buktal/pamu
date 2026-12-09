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
import { AlertCircle, GitPullRequest, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { gitWorkflowStore } from "@/features/git";
import { useLayoutStore, useNoticeStore } from "@/state";
import {
  GitPullRequestBranchGuards,
  GitPullRequestCreateForm,
  GitPullRequestExistingCard,
  GitPullRequestSuccessCard,
  GitPullRequestUnavailableSection,
} from "./GitPullRequestDialogSections";
import { evaluatePullRequestCreateGuard } from "./pullRequestModel";
import { pullRequestStore, usePullRequestStore } from "./pullRequestStore";

export interface GitPullRequestDialogBodyProps {
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  creating: boolean;
  createResult: CreatePullRequestResult | null;
  createError: string | null;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;
  onBaseBranchChange: (baseBranch: string) => void;
  onTitleChange: (title: string) => void;
  onBodyChange: (body: string) => void;
  onDraftChange: (draft: boolean) => void;
  onRecheck: () => void;
  onPushBranchFirst: () => void;
  onSubmit: () => void;
  onViewStatus: () => void;
  onOpenInBrowser: (url: string) => void;
  onClose: () => void;
}

// Renders pre-flight loading and prepare-error banners before a prepare payload arrives.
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
          className="flex items-center justify-center gap-2 rounded-xl border border-border-subtle bg-panel py-8 text-ui-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          <span>{t("pullRequests.preparingMessage")}</span>
        </div>
      )}

      {prepareError && !prepareResult && (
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

// Renders the modal footer actions matching whether the PR creation form is active.
function GitPullRequestDialogFooter({
  showCreateForm,
  creating,
  draft,
  hasCreateError,
  canSubmit,
  onClose,
  onSubmit,
}: {
  showCreateForm: boolean;
  creating: boolean;
  draft: boolean;
  hasCreateError: boolean;
  canSubmit: boolean;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const submitLabel = creating
    ? t("pullRequests.creatingAction")
    : draft
      ? t("pullRequests.createDraftAction")
      : hasCreateError
        ? t("pullRequests.createRetryAction")
        : t("pullRequests.createAction");

  return (
    <DialogFooter className="mx-0 mb-0 flex-row items-center justify-end gap-2 border-0 bg-transparent p-0 pt-1">
      <Button
        type="button"
        variant="secondary"
        disabled={creating}
        onClick={onClose}
      >
        {showCreateForm
          ? t("pullRequests.cancelAction")
          : t("pullRequests.closeAction")}
      </Button>
      {showCreateForm && (
        <Button
          type="button"
          data-testid="pr-create-submit"
          disabled={!canSubmit}
          onClick={onSubmit}
        >
          {creating ? <Spinner /> : <GitPullRequest />}
          <span>{submitLabel}</span>
        </Button>
      )}
    </DialogFooter>
  );
}

// Renders the active PR dialog content section matching prepare/create lifecycle state.
function GitPullRequestDialogSectionsBody(props: {
  dialogProps: GitPullRequestDialogBodyProps;
  showUnavailable: boolean;
  showCreateForm: boolean;
}) {
  const { dialogProps, showUnavailable, showCreateForm } = props;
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
        <GitPullRequestSuccessCard
          result={dialogProps.createResult}
          onViewStatus={dialogProps.onViewStatus}
          onOpenInBrowser={dialogProps.onOpenInBrowser}
        />
      )}
      {!dialogProps.createResult && existingPr && (
        <GitPullRequestExistingCard
          pullRequest={existingPr}
          onViewStatus={dialogProps.onViewStatus}
          onOpenInBrowser={dialogProps.onOpenInBrowser}
        />
      )}
      {showUnavailable && dialogProps.prepareResult && (
        <GitPullRequestUnavailableSection
          prepare={dialogProps.prepareResult}
          onRecheck={dialogProps.onRecheck}
          onOpenInBrowser={dialogProps.onOpenInBrowser}
        />
      )}
      {showCreateForm && dialogProps.prepareResult && (
        <>
          <GitPullRequestBranchGuards
            prepare={dialogProps.prepareResult}
            baseBranch={dialogProps.baseBranch}
            disabled={dialogProps.creating || dialogProps.preparing}
            onPushBranchFirst={dialogProps.onPushBranchFirst}
          />
          <GitPullRequestCreateForm
            prepare={dialogProps.prepareResult}
            baseBranch={dialogProps.baseBranch}
            title={dialogProps.title}
            body={dialogProps.body}
            draft={dialogProps.draft}
            disabled={dialogProps.creating || dialogProps.preparing}
            createError={dialogProps.createError}
            createErrorCode={dialogProps.createErrorCode}
            createErrorId={dialogProps.createErrorId}
            onBaseBranchChange={dialogProps.onBaseBranchChange}
            onTitleChange={dialogProps.onTitleChange}
            onBodyChange={dialogProps.onBodyChange}
            onDraftChange={dialogProps.onDraftChange}
            onRecheck={dialogProps.onRecheck}
          />
        </>
      )}
    </>
  );
}

// Pure dialog body shared between the shell-mounted PR modal and static-markup tests.
export function GitPullRequestDialogBody(props: GitPullRequestDialogBodyProps) {
  const { t } = useTranslation();
  const guard = useMemo(
    () =>
      evaluatePullRequestCreateGuard({
        prepare: props.prepareResult,
        baseBranch: props.baseBranch,
        title: props.title,
        preparing: props.preparing,
        creating: props.creating,
      }),
    [
      props.baseBranch,
      props.creating,
      props.prepareResult,
      props.preparing,
      props.title,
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
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <AppDialogTitle className="flex items-center gap-2 text-ui-lg font-medium">
          <GitPullRequest className="size-4 text-muted-foreground" />
          <span>{t("pullRequests.dialogTitle")}</span>
        </AppDialogTitle>
        <AppDialogDescription>
          {t("pullRequests.dialogDescription")}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3.5 px-6 pb-6">
        <GitPullRequestDialogSectionsBody
          dialogProps={props}
          showUnavailable={showUnavailable}
          showCreateForm={showCreateForm}
        />

        <GitPullRequestDialogFooter
          showCreateForm={showCreateForm}
          creating={props.creating}
          draft={props.draft}
          hasCreateError={Boolean(props.createError)}
          canSubmit={guard.canSubmit}
          onClose={props.onClose}
          onSubmit={props.onSubmit}
        />
      </div>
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
  const baseBranch = usePullRequestStore((state) => state.baseBranch);
  const title = usePullRequestStore((state) => state.title);
  const body = usePullRequestStore((state) => state.body);
  const draft = usePullRequestStore((state) => state.draft);
  const creating = usePullRequestStore((state) => state.creating);
  const createResult = usePullRequestStore((state) => state.createResult);
  const createError = usePullRequestStore((state) => state.createError);
  const createErrorCode = usePullRequestStore((state) => state.createErrorCode);
  const createErrorId = usePullRequestStore((state) => state.createErrorId);

  // Opens an external PR or compare URL through the validated host opener.
  const handleOpenInBrowser = (url: string) => {
    void openExternalUrl(url).catch(() => {
      useNoticeStore
        .getState()
        .setErrorMessage(t("pullRequests.openExternalUrlFailed"));
    });
  };

  // Closes the PR modal and opens the Changes pane with the PR status & checks popover.
  const handleViewStatus = () => {
    useLayoutStore.getState().openSidePaneTab("changes");
    pullRequestStore.getState().openStatusPopover();
  };

  // Closes the PR modal and hands off directly to `GitPushDialog` to push first.
  const handlePushBranchFirst = () => {
    pullRequestStore.getState().closePullRequestDialog();
    void gitWorkflowStore.getState().openPushDialog();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !creating) {
          pullRequestStore.getState().closePullRequestDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-pull-request-dialog"
        showCloseButton={!creating}
        className="max-w-lg gap-0 overflow-hidden p-0"
      >
        <GitPullRequestDialogBody
          preparing={preparing}
          prepareResult={prepareResult}
          prepareError={prepareError}
          prepareErrorId={prepareErrorId}
          baseBranch={baseBranch}
          title={title}
          body={body}
          draft={draft}
          creating={creating}
          createResult={createResult}
          createError={createError}
          createErrorCode={createErrorCode}
          createErrorId={createErrorId}
          onBaseBranchChange={(value) =>
            pullRequestStore.getState().setBaseBranch(value)
          }
          onTitleChange={(value) => pullRequestStore.getState().setTitle(value)}
          onBodyChange={(value) => pullRequestStore.getState().setBody(value)}
          onDraftChange={(value) => pullRequestStore.getState().setDraft(value)}
          onRecheck={() =>
            void pullRequestStore.getState().recheckPreparePullRequest()
          }
          onPushBranchFirst={handlePushBranchFirst}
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
