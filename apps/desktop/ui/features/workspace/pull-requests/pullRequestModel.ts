/**
 * Pure domain projection, grouping, and validation helpers for the Pull Requests feature.
 * Maps Rust contract enums (`PullRequestState`, `PullRequestReviewDecision`, `PullRequestChecksState`,
 * `PullRequestCheckStatus`, `PullRequestUnavailableReason`) onto DESIGN.md semantic tones,
 * i18n keys, grouped CI check slices, and create-form submit guards.
 */
import type {
  PreparePullRequestResult,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestForgeKind,
  PullRequestReviewDecision,
  PullRequestReviewerState,
  PullRequestState,
  PullRequestUnavailableReason,
} from "@pamu/contracts";
import type { StatusBadgeTone } from "@/components/StatusBadge";
import type { TranslationKey } from "@/i18n";

export interface PullRequestSemanticMeta {
  labelKey: TranslationKey;
  tone: StatusBadgeTone;
}

export interface PullRequestChecksStateMeta extends PullRequestSemanticMeta {
  dotClassName: string;
}

export interface GroupedPullRequestChecks {
  attention: PullRequestCheck[];
  running: PullRequestCheck[];
  completed: PullRequestCheck[];
  totalCount: number;
  attentionCount: number;
  runningCount: number;
  completedCount: number;
  canCollapseCompleted: boolean;
}

export interface PullRequestUnavailableGuidance {
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  commandHint: string | null;
  canRecheck: boolean;
  showCompareLink: boolean;
  tone: "warning" | "destructive" | "neutral";
}

export type PullRequestCreateBlockReason =
  | "preparing"
  | "creating"
  | "no_prepare"
  | "existing_pr"
  | "unavailable"
  | "head_equals_base"
  | "branch_not_pushed"
  | "empty_base"
  | "empty_title";

export interface PullRequestCreateGuard {
  canSubmit: boolean;
  blockReason: PullRequestCreateBlockReason | null;
}

const CHECK_STATUS_PRIORITY: Record<PullRequestCheckStatus, number> = {
  failure: 0,
  timed_out: 1,
  action_required: 2,
  cancelled: 3,
  in_progress: 4,
  pending: 5,
  queued: 6,
  success: 7,
  neutral: 8,
  skipped: 9,
};

// Formats a concise branch range label (`head -> base`) for headers and dialogs.
export function formatPullRequestBranchRange(
  headBranch: string,
  baseBranch: string,
): string {
  return `${headBranch} → ${baseBranch}`;
}

// Resolves a PR/MR forge kind from explicit metadata, URL path (`/-/merge_requests/`), or host.
export function resolvePullRequestForgeKind(target: {
  forgeKind?: PullRequestForgeKind | null;
  host?: string | null;
  url?: string | null;
}): PullRequestForgeKind {
  if (target.forgeKind && target.forgeKind !== "unknown") {
    return target.forgeKind;
  }
  const url = target.url?.toLowerCase() ?? "";
  if (url.includes("/-/merge_requests/") || url.includes("/merge_requests/")) {
    return "gitlab";
  }
  if (url.includes("/pull/")) {
    return "github";
  }
  const rawHost = target.host?.trim().toLowerCase() ?? "";
  const hostname = rawHost.startsWith("[")
    ? rawHost.slice(1, Math.max(1, rawHost.indexOf("]")))
    : (rawHost.split(":")[0] ?? "");
  if (
    hostname === "gitlab.com" ||
    hostname.startsWith("gitlab.") ||
    hostname.includes(".gitlab.")
  ) {
    return "gitlab";
  }
  if (hostname === "github.com") {
    return "github";
  }
  return target.forgeKind ?? "unknown";
}

// Formats the platform-native pull/merge request reference (`!19` on GitLab, `#42` on GitHub).
export function formatPullRequestRef(
  number: number,
  forgeKind?: PullRequestForgeKind | null,
): string {
  return forgeKind === "gitlab" ? `!${number}` : `#${number}`;
}

// Formats a `glab` CLI command hint, using `GITLAB_HOST` for ported self-hosted instances.
function formatGlabHostCommand(
  subcommand: string,
  host: string | null,
): string {
  if (!host || host.toLowerCase() === "gitlab.com") {
    return `glab ${subcommand}`;
  }
  if (host.includes(":")) {
    return `GITLAB_HOST=${host} glab ${subcommand}`;
  }
  return `glab ${subcommand} --hostname ${host}`;
}

// Maps PR lifecycle state and draft flag onto a DESIGN.md semantic badge tone and i18n label key.
export function resolvePullRequestStateMeta(
  state: PullRequestState,
  isDraft: boolean,
): PullRequestSemanticMeta {
  if (state === "draft" || (state === "open" && isDraft)) {
    return { labelKey: "pullRequests.stateDraft", tone: "neutral" };
  }
  if (state === "open") {
    return { labelKey: "pullRequests.stateOpen", tone: "success" };
  }
  if (state === "merged") {
    return { labelKey: "pullRequests.stateMerged", tone: "info" };
  }
  return { labelKey: "pullRequests.stateClosed", tone: "destructive" };
}

// Maps aggregate PR review decision onto a semantic badge tone and i18n label key.
export function resolveReviewDecisionMeta(
  decision: PullRequestReviewDecision,
): PullRequestSemanticMeta {
  switch (decision) {
    case "approved":
      return { labelKey: "pullRequests.reviewApproved", tone: "success" };
    case "changes_requested":
      return {
        labelKey: "pullRequests.reviewChangesRequested",
        tone: "destructive",
      };
    case "review_required":
      return { labelKey: "pullRequests.reviewRequired", tone: "warning" };
    default:
      return { labelKey: "pullRequests.reviewNone", tone: "neutral" };
  }
}

// Maps an individual reviewer's latest review state onto a semantic badge tone and i18n label key.
export function resolveReviewerStateMeta(
  state: PullRequestReviewerState,
): PullRequestSemanticMeta {
  switch (state) {
    case "approved":
      return { labelKey: "pullRequests.reviewerApproved", tone: "success" };
    case "changes_requested":
      return {
        labelKey: "pullRequests.reviewerChangesRequested",
        tone: "destructive",
      };
    case "commented":
      return { labelKey: "pullRequests.reviewerCommented", tone: "info" };
    case "pending":
      return { labelKey: "pullRequests.reviewerPending", tone: "warning" };
    default:
      return { labelKey: "pullRequests.reviewerDismissed", tone: "neutral" };
  }
}

// Maps rolled-up CI checks state onto a semantic tone, label key, and DESIGN.md status dot token.
export function resolveChecksStateMeta(
  checksState: PullRequestChecksState,
): PullRequestChecksStateMeta {
  switch (checksState) {
    case "passing":
      return {
        labelKey: "pullRequests.checksPassing",
        tone: "success",
        dotClassName: "bg-success",
      };
    case "failing":
      return {
        labelKey: "pullRequests.checksFailing",
        tone: "destructive",
        dotClassName: "bg-destructive",
      };
    case "pending":
      return {
        labelKey: "pullRequests.checksPending",
        tone: "warning",
        dotClassName: "bg-warning",
      };
    default:
      return {
        labelKey: "pullRequests.checksNone",
        tone: "neutral",
        dotClassName: "bg-subtle-foreground",
      };
  }
}

// Maps a single CI check's normalized execution/conclusion status onto a semantic tone and label key.
export function resolveCheckStatusMeta(
  status: PullRequestCheckStatus,
): PullRequestSemanticMeta {
  switch (status) {
    case "success":
      return { labelKey: "pullRequests.checkStatusSuccess", tone: "success" };
    case "failure":
      return {
        labelKey: "pullRequests.checkStatusFailure",
        tone: "destructive",
      };
    case "timed_out":
      return {
        labelKey: "pullRequests.checkStatusTimedOut",
        tone: "destructive",
      };
    case "cancelled":
      return {
        labelKey: "pullRequests.checkStatusCancelled",
        tone: "destructive",
      };
    case "action_required":
      return {
        labelKey: "pullRequests.checkStatusActionRequired",
        tone: "warning",
      };
    case "in_progress":
      return {
        labelKey: "pullRequests.checkStatusInProgress",
        tone: "warning",
      };
    case "pending":
      return { labelKey: "pullRequests.checkStatusPending", tone: "warning" };
    case "queued":
      return { labelKey: "pullRequests.checkStatusQueued", tone: "warning" };
    case "neutral":
      return { labelKey: "pullRequests.checkStatusNeutral", tone: "neutral" };
    default:
      return { labelKey: "pullRequests.checkStatusSkipped", tone: "neutral" };
  }
}

// Sorts checks deterministically by severity priority, required flag, and lowercase check name.
function sortChecks(checks: readonly PullRequestCheck[]): PullRequestCheck[] {
  return [...checks].sort((a, b) => {
    const statusDelta =
      CHECK_STATUS_PRIORITY[a.status] - CHECK_STATUS_PRIORITY[b.status];
    if (statusDelta !== 0) return statusDelta;
    if (a.isRequired !== b.isRequired) return a.isRequired ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

// Groups deduplicated CI checks into `attention`, `running`, and collapsible `completed` slices.
export function groupPullRequestChecks(
  checks: readonly PullRequestCheck[],
): GroupedPullRequestChecks {
  const attentionRaw: PullRequestCheck[] = [];
  const runningRaw: PullRequestCheck[] = [];
  const completedRaw: PullRequestCheck[] = [];

  for (const check of checks) {
    if (check.group === "attention") {
      attentionRaw.push(check);
    } else if (check.group === "running") {
      runningRaw.push(check);
    } else {
      completedRaw.push(check);
    }
  }

  const attention = sortChecks(attentionRaw);
  const running = sortChecks(runningRaw);
  const completed = sortChecks(completedRaw);

  return {
    attention,
    running,
    completed,
    totalCount: checks.length,
    attentionCount: attention.length,
    runningCount: running.length,
    completedCount: completed.length,
    canCollapseCompleted: completed.length > 0,
  };
}

// Maps provider-specific CLI permission, timeout, and general failure reasons for GitLab or GitHub.
function resolveCliErrorGuidance(
  reason: "gh_permission_denied" | "gh_timeout" | "gh_failed",
  isGitLab: boolean,
  normalizedHost: string | null,
): PullRequestUnavailableGuidance {
  const isCustomGhHost =
    normalizedHost !== null && normalizedHost.toLowerCase() !== "github.com";
  if (reason === "gh_permission_denied") {
    return isGitLab
      ? {
          titleKey: "pullRequests.unavailableGlabPermissionDeniedTitle",
          descriptionKey:
            "pullRequests.unavailableGlabPermissionDeniedDescription",
          commandHint: formatGlabHostCommand("auth status", normalizedHost),
          canRecheck: true,
          showCompareLink: false,
          tone: "destructive",
        }
      : {
          titleKey: "pullRequests.unavailableGhPermissionDeniedTitle",
          descriptionKey:
            "pullRequests.unavailableGhPermissionDeniedDescription",
          commandHint: isCustomGhHost
            ? `gh auth refresh --hostname ${normalizedHost} -s repo`
            : "gh auth refresh -s repo",
          canRecheck: true,
          showCompareLink: false,
          tone: "destructive",
        };
  }
  if (reason === "gh_timeout") {
    return {
      titleKey: isGitLab
        ? "pullRequests.unavailableGlabTimeoutTitle"
        : "pullRequests.unavailableGhTimeoutTitle",
      descriptionKey: isGitLab
        ? "pullRequests.unavailableGlabTimeoutDescription"
        : "pullRequests.unavailableGhTimeoutDescription",
      commandHint: null,
      canRecheck: true,
      showCompareLink: false,
      tone: "warning",
    };
  }
  return {
    titleKey: isGitLab
      ? "pullRequests.unavailableGlabFailedTitle"
      : "pullRequests.unavailableGhFailedTitle",
    descriptionKey: isGitLab
      ? "pullRequests.unavailableGlabFailedDescription"
      : "pullRequests.unavailableGhFailedDescription",
    commandHint: isGitLab
      ? formatGlabHostCommand("auth status", normalizedHost)
      : "gh auth status",
    canRecheck: true,
    showCompareLink: false,
    tone: "destructive",
  };
}

// Maps CLI installation and authentication unavailability reasons for GitHub (`gh`) and GitLab (`glab`).
function resolveCliAuthGuidance(
  reason:
    | "gh_not_installed"
    | "gh_unauthenticated"
    | "glab_not_installed"
    | "glab_unauthenticated",
  normalizedHost: string | null,
): PullRequestUnavailableGuidance {
  const isCustomGhHost =
    normalizedHost !== null && normalizedHost.toLowerCase() !== "github.com";
  switch (reason) {
    case "gh_not_installed":
      return {
        titleKey: "pullRequests.unavailableGhNotInstalledTitle",
        descriptionKey: "pullRequests.unavailableGhNotInstalledDescription",
        commandHint: "gh --version && gh auth login",
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
    case "gh_unauthenticated":
      return {
        titleKey: "pullRequests.unavailableGhUnauthenticatedTitle",
        descriptionKey: "pullRequests.unavailableGhUnauthenticatedDescription",
        commandHint: isCustomGhHost
          ? `gh auth login --hostname ${normalizedHost}`
          : "gh auth login",
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
    case "glab_not_installed":
      return {
        titleKey: "pullRequests.unavailableGlabNotInstalledTitle",
        descriptionKey: "pullRequests.unavailableGlabNotInstalledDescription",
        commandHint: "glab --version && glab auth login",
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
    case "glab_unauthenticated":
      return {
        titleKey: "pullRequests.unavailableGlabUnauthenticatedTitle",
        descriptionKey:
          "pullRequests.unavailableGlabUnauthenticatedDescription",
        commandHint: formatGlabHostCommand("auth login", normalizedHost),
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
  }
}

// Maps every `PullRequestUnavailableReason` to localized recovery copy, terminal command hints, and fallback actions.
export function resolveUnavailableGuidance(
  reason: PullRequestUnavailableReason,
  host?: string | null,
  compareUrl?: string | null,
  forgeKind?: PullRequestForgeKind | null,
): PullRequestUnavailableGuidance {
  const normalizedHost = host?.trim() || null;
  const resolvedForge = resolvePullRequestForgeKind({
    forgeKind,
    host: normalizedHost,
  });
  const isGitLab = resolvedForge === "gitlab";

  switch (reason) {
    case "gh_not_installed":
    case "gh_unauthenticated":
    case "glab_not_installed":
    case "glab_unauthenticated":
      return resolveCliAuthGuidance(reason, normalizedHost);
    case "gh_permission_denied":
    case "gh_timeout":
      return resolveCliErrorGuidance(reason, isGitLab, normalizedHost);
    case "unsupported_host": {
      const hasCompareUrl = Boolean(compareUrl?.trim());
      return {
        titleKey: "pullRequests.unavailableUnsupportedHostTitle",
        descriptionKey: hasCompareUrl
          ? "pullRequests.unavailableUnsupportedHostDescription"
          : "pullRequests.unavailableUnsupportedHostNoLinkDescription",
        commandHint: null,
        canRecheck: false,
        showCompareLink: hasCompareUrl,
        tone: "neutral",
      };
    }
    case "no_remote":
      return {
        titleKey: "pullRequests.unavailableNoRemoteTitle",
        descriptionKey: "pullRequests.unavailableNoRemoteDescription",
        commandHint: "git remote add origin <url>",
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
    case "detached_head":
      return {
        titleKey: "pullRequests.unavailableDetachedHeadTitle",
        descriptionKey: "pullRequests.unavailableDetachedHeadDescription",
        commandHint: null,
        canRecheck: true,
        showCompareLink: false,
        tone: "warning",
      };
    case "not_repository":
      return {
        titleKey: "pullRequests.unavailableNotRepositoryTitle",
        descriptionKey: "pullRequests.unavailableNotRepositoryDescription",
        commandHint: null,
        canRecheck: false,
        showCompareLink: false,
        tone: "neutral",
      };
    default:
      return resolveCliErrorGuidance("gh_failed", isGitLab, normalizedHost);
  }
}

// Resolves the effective remote head branch name used by PR comparison and server-side validation.
export function resolveEffectivePullRequestHeadBranch(
  prepare: PreparePullRequestResult,
): string | null {
  return prepare.pushedRemoteBranch ?? prepare.headBranch;
}

// Returns whether the selected base branch illegally equals the head branch (same-repo PRs only).
export function isPullRequestHeadEqualBase(
  prepare: PreparePullRequestResult,
  baseBranch: string,
): boolean {
  const trimmedBase = baseBranch.trim();
  if (!trimmedBase || prepare.isCrossRepoFork) return false;
  const effectiveHead = resolveEffectivePullRequestHeadBranch(prepare);
  return Boolean(
    (effectiveHead && trimmedBase === effectiveHead) ||
      (prepare.headEqualsBase && trimmedBase === prepare.defaultBaseBranch),
  );
}

// Evaluates whether submitting `createPullRequest` is currently allowed from pre-flight and form state.
export function evaluatePullRequestCreateGuard(params: {
  prepare: PreparePullRequestResult | null;
  baseBranch: string;
  title: string;
  preparing: boolean;
  creating: boolean;
  pushingBeforeCreate?: boolean;
}): PullRequestCreateGuard {
  if (params.preparing) {
    return { canSubmit: false, blockReason: "preparing" };
  }
  if (params.creating || params.pushingBeforeCreate) {
    return { canSubmit: false, blockReason: "creating" };
  }
  const prepare = params.prepare;
  if (!prepare) {
    return { canSubmit: false, blockReason: "no_prepare" };
  }
  if (prepare.existingPullRequest !== null) {
    return { canSubmit: false, blockReason: "existing_pr" };
  }
  if (prepare.unavailableReason !== null) {
    return { canSubmit: false, blockReason: "unavailable" };
  }
  const trimmedBase = params.baseBranch.trim();
  if (!trimmedBase) {
    return { canSubmit: false, blockReason: "empty_base" };
  }
  if (isPullRequestHeadEqualBase(prepare, trimmedBase)) {
    return { canSubmit: false, blockReason: "head_equals_base" };
  }
  if (!prepare.branchPushed) {
    return { canSubmit: false, blockReason: "branch_not_pushed" };
  }
  if (!params.title.trim()) {
    return { canSubmit: false, blockReason: "empty_title" };
  }
  return { canSubmit: true, blockReason: null };
}

// Returns whether the branch has unpushed history (never pushed yet or local commits ahead of upstream).
export function needsPushBeforePullRequest(
  prepare: PreparePullRequestResult | null,
): boolean {
  if (!prepare) return false;
  return !prepare.branchPushed || prepare.aheadCount > 0;
}

// Evaluates whether inline "Push & Create PR" is enabled for an unpushed or ahead branch.
export function evaluatePullRequestPushAndCreateGuard(params: {
  prepare: PreparePullRequestResult | null;
  baseBranch: string;
  title: string;
  preparing: boolean;
  creating: boolean;
  pushingBeforeCreate: boolean;
}): boolean {
  if (params.preparing || params.creating || params.pushingBeforeCreate) {
    return false;
  }
  const prepare = params.prepare;
  if (
    !prepare ||
    prepare.unavailableReason !== null ||
    prepare.existingPullRequest !== null ||
    !needsPushBeforePullRequest(prepare) ||
    !prepare.headBranch ||
    !prepare.pushRemoteName
  ) {
    return false;
  }
  const trimmedBase = params.baseBranch.trim();
  if (!trimmedBase || isPullRequestHeadEqualBase(prepare, trimmedBase)) {
    return false;
  }
  return params.title.trim().length > 0;
}
