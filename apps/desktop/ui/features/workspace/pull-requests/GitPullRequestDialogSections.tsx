/**
 * Pure presentational sections for `GitPullRequestDialog`: existing open PR continuation card,
 * pre-flight blocker and non-GitHub downgrade panels, branch push / head==base guards,
 * PR creation form (base branch, title, body, Draft toggle), and post-create success banner.
 */
import type {
  CommandFailureCode,
  CreatePullRequestResult,
  PreparePullRequestResult,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CloudUpload,
  ExternalLink,
  Eye,
  GitPullRequest,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppTextarea, FormFieldLabel } from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  resolveChecksStateMeta,
  resolvePullRequestStateMeta,
  resolveReviewDecisionMeta,
  resolveUnavailableGuidance,
} from "./pullRequestModel";

// Renders the "Open PR already exists" continuation card preventing duplicate PR creation.
export function GitPullRequestExistingCard({
  pullRequest,
  onViewStatus,
  onOpenInBrowser,
}: {
  pullRequest: PullRequestSnapshot;
  onViewStatus: () => void;
  onOpenInBrowser: (url: string) => void;
}) {
  const { t } = useTranslation();
  const stateMeta = resolvePullRequestStateMeta(
    pullRequest.state,
    pullRequest.isDraft,
  );
  const reviewMeta = resolveReviewDecisionMeta(pullRequest.reviewDecision);
  const checksMeta = resolveChecksStateMeta(pullRequest.checksState);

  return (
    <div
      data-testid="pr-existing-card"
      className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4"
    >
      <StatusAlert
        tone="info"
        icon={<GitPullRequest />}
        title={t("pullRequests.existingPrTitle")}
        description={t("pullRequests.existingPrDescription")}
        className="rounded-lg py-2"
      />

      <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-mono text-sm font-medium text-muted-foreground">
              #{pullRequest.number}
            </span>
            <span className="min-w-0 truncate text-base font-medium text-card-foreground">
              {pullRequest.title}
            </span>
          </div>
          <StatusBadge tone={stateMeta.tone} shape="pill">
            {t(stateMeta.labelKey)}
          </StatusBadge>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono">
            <span className="truncate">{pullRequest.headBranch}</span>
            <ArrowRight className="size-3 shrink-0 text-subtle-foreground" />
            <span className="truncate">{pullRequest.baseBranch}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
            <span className="text-git-added">+{pullRequest.additions}</span>
            <span className="text-git-deleted">-{pullRequest.deletions}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <StatusBadge tone={reviewMeta.tone}>
            {t(reviewMeta.labelKey)}
          </StatusBadge>
          <StatusBadge tone={checksMeta.tone}>
            {t(checksMeta.labelKey)}
          </StatusBadge>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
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
          onClick={() => onOpenInBrowser(pullRequest.url)}
        >
          <ExternalLink />
          <span>{t("pullRequests.openInBrowserAction")}</span>
        </Button>
      </div>
    </div>
  );
}

// Renders pre-flight unavailable blockers (`gh` CLI/auth/permission or non-GitHub downgrade with compare link).
export function GitPullRequestUnavailableSection({
  prepare,
  onRecheck,
  onOpenInBrowser,
}: {
  prepare: PreparePullRequestResult;
  onRecheck: () => void;
  onOpenInBrowser: (url: string) => void;
}) {
  const { t } = useTranslation();
  if (!prepare.unavailableReason) return null;

  const guidance = resolveUnavailableGuidance(
    prepare.unavailableReason,
    prepare.host,
    prepare.compareUrl,
  );
  const isUnsupportedHost = prepare.unavailableReason === "unsupported_host";

  return (
    <div
      data-testid={
        isUnsupportedHost ? "pr-unsupported-host" : "pr-unavailable-alert"
      }
      data-unavailable-reason={prepare.unavailableReason}
      className="flex flex-col gap-3"
    >
      <StatusAlert
        tone={guidance.tone}
        icon={
          guidance.tone === "destructive" ? <AlertCircle /> : <AlertTriangle />
        }
        title={t(guidance.titleKey)}
        description={
          <div className="flex flex-col gap-1">
            <span>{t(guidance.descriptionKey)}</span>
            {prepare.message && (
              <span
                className={cn(
                  "break-words font-mono text-xs",
                  guidance.tone === "neutral"
                    ? "text-muted-foreground"
                    : "text-current",
                )}
              >
                {prepare.message}
              </span>
            )}
          </div>
        }
        className="rounded-xl py-2.5"
      />

      {guidance.commandHint && (
        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-panel p-3">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Terminal className="size-3.5" />
            <span>{t("pullRequests.commandHintLabel")}</span>
          </span>
          <code className="block rounded-lg border border-border-subtle bg-card px-2.5 py-2 font-mono text-xs text-card-foreground select-all">
            {guidance.commandHint}
          </code>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {guidance.showCompareLink && prepare.compareUrl && (
          <Button
            type="button"
            variant="default"
            data-testid="pr-open-compare-url"
            onClick={() => onOpenInBrowser(prepare.compareUrl as string)}
          >
            <ExternalLink />
            <span>{t("pullRequests.openCompareLinkAction")}</span>
          </Button>
        )}
        {guidance.canRecheck && (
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
      </div>
    </div>
  );
}

// Renders the compact Push-first button shared by unpushed, ahead, and behind PR guard alerts.
function PullRequestPushFirstButton({
  testId,
  disabled,
  onClick,
}: {
  testId: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
    >
      <CloudUpload />
      <span>{t("pullRequests.pushBranchFirstAction")}</span>
    </Button>
  );
}

// Renders `head == base`, unpushed-branch blocker, ahead-commits, or behind-remote warning banners.
export function GitPullRequestBranchGuards({
  prepare,
  baseBranch,
  disabled,
  onPushBranchFirst,
}: {
  prepare: PreparePullRequestResult;
  baseBranch: string;
  disabled: boolean;
  onPushBranchFirst: () => void;
}) {
  const { t } = useTranslation();
  const trimmedBase = baseBranch.trim();
  const headEqualsBase =
    (prepare.headBranch !== null && trimmedBase === prepare.headBranch) ||
    (prepare.headEqualsBase && trimmedBase === prepare.defaultBaseBranch);

  return (
    <>
      {headEqualsBase && (
        <StatusAlert
          tone="destructive"
          data-testid="pr-head-equals-base-alert"
          icon={<AlertCircle />}
          title={t("pullRequests.headEqualsBaseTitle")}
          description={t("pullRequests.headEqualsBaseDescription", {
            branch: prepare.headBranch ?? trimmedBase,
          })}
          className="rounded-xl py-2.5"
        />
      )}

      {!prepare.branchPushed && (
        <StatusAlert
          tone="warning"
          data-testid="pr-branch-not-pushed-alert"
          icon={<CloudUpload />}
          title={t("pullRequests.branchNotPushedTitle")}
          description={t("pullRequests.branchNotPushedDescription")}
          className="rounded-xl py-2.5"
          action={
            <PullRequestPushFirstButton
              testId="pr-push-first-action"
              disabled={disabled}
              onClick={onPushBranchFirst}
            />
          }
        />
      )}

      {prepare.branchPushed && prepare.aheadCount > 0 && (
        <StatusAlert
          tone="warning"
          data-testid="pr-branch-ahead-alert"
          icon={<CloudUpload />}
          title={t("pullRequests.branchAheadTitle", {
            count: prepare.aheadCount,
          })}
          description={t("pullRequests.branchAheadDescription")}
          className="rounded-xl py-2.5"
          action={
            <PullRequestPushFirstButton
              testId="pr-push-first-action"
              disabled={disabled}
              onClick={onPushBranchFirst}
            />
          }
        />
      )}

      {prepare.behindCount > 0 && (
        <StatusAlert
          tone="warning"
          data-testid="pr-branch-behind-alert"
          icon={<AlertTriangle />}
          title={t("pullRequests.branchBehindTitle", {
            count: prepare.behindCount,
          })}
          description={t("pullRequests.branchBehindDescription")}
          className="rounded-xl py-2.5"
          action={
            <PullRequestPushFirstButton
              testId="pr-behind-push-action"
              disabled={disabled}
              onClick={onPushBranchFirst}
            />
          }
        />
      )}
    </>
  );
}

// Renders the read-only head branch and editable target base branch inputs for PR creation.
function GitPullRequestBranchRangeFields({
  headBranch,
  baseBranch,
  disabled,
  onBaseBranchChange,
}: {
  headBranch: string | null;
  baseBranch: string;
  disabled: boolean;
  onBaseBranchChange: (value: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-border-subtle bg-panel p-3 sm:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-1">
        <FormFieldLabel className="text-xs text-muted-foreground">
          {t("pullRequests.headBranchLabel")}
        </FormFieldLabel>
        <div className="flex h-8 items-center rounded-lg border border-border-subtle bg-card px-2.5 font-mono text-sm text-card-foreground">
          <span className="truncate">{headBranch ?? "—"}</span>
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <FormFieldLabel
          htmlFor="pr-base-branch-input"
          className="text-xs text-muted-foreground"
        >
          {t("pullRequests.baseBranchLabel")}
        </FormFieldLabel>
        <Input
          id="pr-base-branch-input"
          data-testid="pr-base-branch-input"
          value={baseBranch}
          disabled={disabled}
          placeholder={t("pullRequests.baseBranchPlaceholder")}
          onChange={(event) => onBaseBranchChange(event.target.value)}
          className="h-8 rounded-lg border-input-border bg-input font-mono text-sm text-foreground"
        />
      </div>
      <p className="col-span-full m-0 text-xs text-muted-foreground">
        {t("pullRequests.baseBranchHelper")}
      </p>
    </div>
  );
}

// Renders the submission error alert with optional Re-check button for auth/permission failures.
function GitPullRequestCreateErrorAlert({
  createError,
  createErrorCode,
  createErrorId,
  onRecheck,
}: {
  createError: string;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const showPermissionRecheck =
    createErrorCode === "pull_request_permission_denied" ||
    createErrorCode === "pull_request_gh_unauthenticated" ||
    createErrorCode === "pull_request_gh_not_installed";

  return (
    <StatusAlert
      tone="destructive"
      data-testid="pr-create-error"
      icon={<AlertCircle />}
      title={t("pullRequests.createErrorTitle")}
      description={
        createErrorId ? `${createError} (${createErrorId})` : createError
      }
      className="rounded-xl py-2.5"
      action={
        showPermissionRecheck ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="pr-error-recheck-action"
            onClick={onRecheck}
          >
            <RefreshCw />
            <span>{t("pullRequests.recheckAction")}</span>
          </Button>
        ) : undefined
      }
    />
  );
}

interface GitPullRequestCreateFormProps {
  prepare: PreparePullRequestResult;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  disabled: boolean;
  createError: string | null;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;
  onBaseBranchChange: (value: string) => void;
  onTitleChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  onDraftChange: (draft: boolean) => void;
  onRecheck: () => void;
  onSubmitShortcut?: () => void;
}

// Renders the interactive PR creation form with base branch, title, body, Draft toggle, and error alert.
export function GitPullRequestCreateForm(props: GitPullRequestCreateFormProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    if (
      props.onSubmitShortcut &&
      isModEnterSubmit(event.nativeEvent, platform)
    ) {
      event.preventDefault();
      props.onSubmitShortcut();
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <GitPullRequestBranchRangeFields
        headBranch={props.prepare.headBranch}
        baseBranch={props.baseBranch}
        disabled={props.disabled}
        onBaseBranchChange={props.onBaseBranchChange}
      />

      <div className="flex flex-col gap-1.5">
        <FormFieldLabel
          htmlFor="pr-title-input"
          className="text-sm font-medium"
        >
          {t("pullRequests.titleLabel")}
        </FormFieldLabel>
        <Input
          id="pr-title-input"
          data-testid="pr-title-input"
          value={props.title}
          disabled={props.disabled}
          placeholder={t("pullRequests.titlePlaceholder")}
          onKeyDown={handleKeyDown}
          onChange={(event) => props.onTitleChange(event.target.value)}
          className="rounded-lg border-input-border bg-input text-sm text-foreground"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <FormFieldLabel htmlFor="pr-body-input" className="text-sm font-medium">
          {t("pullRequests.bodyLabel")}
        </FormFieldLabel>
        <AppTextarea
          id="pr-body-input"
          data-testid="pr-body-input"
          value={props.body}
          disabled={props.disabled}
          placeholder={t("pullRequests.bodyPlaceholder")}
          onKeyDown={handleKeyDown}
          onChange={(event) => props.onBodyChange(event.target.value)}
          className="field-sizing-fixed min-h-24 max-h-44 rounded-lg border-input-border bg-input text-sm text-foreground"
        />
      </div>

      <div className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle bg-panel px-3.5 py-2.5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <FormFieldLabel
            htmlFor="pr-draft-switch"
            className="cursor-pointer text-sm font-medium text-foreground"
          >
            {t("pullRequests.draftLabel")}
          </FormFieldLabel>
          <span className="text-xs text-muted-foreground">
            {t("pullRequests.draftDescription")}
          </span>
        </div>
        <ToggleSwitch
          id="pr-draft-switch"
          testId="pr-draft-switch"
          ariaLabel={t("pullRequests.draftLabel")}
          checked={props.draft}
          disabled={props.disabled}
          onCheckedChange={props.onDraftChange}
        />
      </div>

      {props.createError && (
        <GitPullRequestCreateErrorAlert
          createError={props.createError}
          createErrorCode={props.createErrorCode}
          createErrorId={props.createErrorId}
          onRecheck={props.onRecheck}
        />
      )}
    </div>
  );
}

// Renders the post-create / opened-existing success card with one-click status and browser actions.
export function GitPullRequestSuccessCard({
  result,
  onViewStatus,
  onOpenInBrowser,
}: {
  result: CreatePullRequestResult;
  onViewStatus: () => void;
  onOpenInBrowser: (url: string) => void;
}) {
  const { t } = useTranslation();
  const pr = result.pullRequest;
  const titleKey =
    result.outcome === "opened_existing"
      ? "pullRequests.createSuccessExistingTitle"
      : "pullRequests.createSuccessCreatedTitle";

  return (
    <div
      data-testid="pr-create-success"
      className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4"
    >
      <StatusAlert
        tone="success"
        icon={<CheckCircle2 />}
        title={t(titleKey, { number: pr.number })}
        description={t("pullRequests.createSuccessDescription")}
        className="rounded-lg py-2.5"
      />
      <div className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-card px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-medium text-muted-foreground">
            #{pr.number}
          </span>
          <span className="truncate text-base font-medium text-card-foreground">
            {pr.title}
          </span>
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {pr.headBranch} → {pr.baseBranch}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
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
          onClick={() => onOpenInBrowser(pr.url)}
        >
          <ExternalLink />
          <span>{t("pullRequests.openInBrowserAction")}</span>
        </Button>
      </div>
    </div>
  );
}
