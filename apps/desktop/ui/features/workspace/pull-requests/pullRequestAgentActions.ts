/**
 * Pure structured prompt builders and active-thread dispatch helpers for sending
 * PR review threads, failing CI checks, or bundled Auto-fix all requests to the agent.
 */
import type {
  PullRequestCheck,
  PullRequestCheckLogResult,
  PullRequestReviewThread,
  PullRequestSnapshot,
} from "@pamu/contracts";
import { fetchThreadSnapshot, sendTurn } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import type { TranslationKey } from "@/i18n";
import { isThreadWritable } from "@/lib/utils";
import { useNavigationStore, useThreadActivityStore } from "@/state";
import {
  formatPullRequestRef,
  groupPullRequestChecks,
  resolvePullRequestForgeKind,
} from "./pullRequestModel";
import {
  buildPullRequestCheckLogKey,
  type PullRequestCheckLogSlice,
} from "./pullRequestStoreState";

/** Maximum character budget for a single PR feedback prompt dispatched to the agent. */
export const PR_AGENT_PROMPT_MAX_CHARS = 24_000;

/** Maximum character budget for one CI check log excerpt inside a bundled Auto-fix prompt. */
const AUTO_FIX_PER_CHECK_LOG_MAX_CHARS = 4_000;

/** Maximum failing checks whose logs are fetched per Auto-fix run (aligned with prompt budget). */
const MAX_AUTO_FIX_CHECK_LOG_FETCHES = 20;

/** Dedicated budget allocated to failing CI checks when unresolved review threads are also present. */
const AUTO_FIX_CHECKS_SPLIT_BUDGET_CHARS = 12_000;

/** Dedicated budget allocated to unresolved review threads when failing CI checks are also present. */
const AUTO_FIX_THREADS_SPLIT_BUDGET_CHARS = 10_000;

/** Combined section budget when only one feedback category is present. */
const AUTO_FIX_SINGLE_SECTION_BUDGET_CHARS = 22_000;

export interface AgentDispatchAvailability {
  disabled: boolean;
  reasonKey: TranslationKey | null;
}

// Re-checks live active thread selection, writability, and idle status before or after async PR fetches.
export function canDispatchPullRequestToThread(
  targetThreadId: string,
): boolean {
  if (useNavigationStore.getState().activeThreadId !== targetThreadId) {
    return false;
  }
  const thread =
    threadProjectionStore.getState().projections[targetThreadId]?.snapshot
      ?.thread;
  if (thread && !isThreadWritable(thread)) {
    return false;
  }
  const activity = useThreadActivityStore.getState();
  return (
    !activity.runningThreadIds[targetThreadId] &&
    !activity.pendingApprovalThreadIds[targetThreadId]
  );
}

// Evaluates whether Send-to-agent / Auto-fix actions are currently allowed for the active thread.
export function resolveAgentDispatchAvailability(params: {
  activeThreadId: string | null;
  activeThreadBusy: boolean;
  threadWritable?: boolean;
  dispatching?: boolean;
}): AgentDispatchAvailability {
  if (!params.activeThreadId) {
    return {
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledNoThread",
    };
  }
  if (params.threadWritable === false) {
    return {
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledReadOnly",
    };
  }
  if (params.activeThreadBusy) {
    return {
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledBusy",
    };
  }
  if (params.dispatching) {
    return { disabled: true, reasonKey: null };
  }
  return { disabled: false, reasonKey: null };
}

// Formats a file:line anchor for one review thread (`path:line` or `path` when line is absent).
export function formatReviewThreadLocation(
  thread: Pick<PullRequestReviewThread, "path" | "line" | "originalLine">,
): string {
  const line = thread.line ?? thread.originalLine;
  if (!thread.path) return line ? `line ${line}` : "Pull request";
  return line !== null ? `${thread.path}:${line}` : thread.path;
}

// Truncates text cleanly to `maxChars` with a clear omission marker.
function boundPromptText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n\n[...truncated to fit prompt budget]";
  const budget = Math.max(0, maxChars - marker.length);
  return `${text.slice(0, budget)}${marker}`;
}

// Formats one review thread's location and comment history as Markdown lines.
function formatReviewThreadBlock(thread: PullRequestReviewThread): string {
  const location = formatReviewThreadLocation(thread);
  const outdatedSuffix = thread.isOutdated ? " (outdated)" : "";
  const comments = thread.comments
    .map((comment) => {
      const author = comment.authorName?.trim()
        ? `${comment.authorName.trim()} (@${comment.authorLogin})`
        : `@${comment.authorLogin}`;
      return `- **${author}**: ${comment.body}`;
    })
    .join("\n");
  return `### ${location}${outdatedSuffix}\n${comments}`;
}

// Formats one failing CI check's metadata and optional bounded failure log excerpt.
function formatCheckFailureBlock(
  check: PullRequestCheck,
  logResult?: PullRequestCheckLogResult | null,
  maxExcerptChars = PR_AGENT_PROMPT_MAX_CHARS,
): string {
  const lines: string[] = [`### ${check.name}`, `- Status: ${check.status}`];
  if (check.workflowName) {
    lines.push(`- Workflow: ${check.workflowName}`);
  }
  if (check.description) {
    lines.push(`- Description: ${check.description}`);
  }
  if (check.detailsUrl) {
    lines.push(`- Details: ${check.detailsUrl}`);
  }
  if (logResult?.available && logResult.excerpt) {
    const excerpt = boundPromptText(logResult.excerpt, maxExcerptChars);
    const truncNote = logResult.truncated ? " (tail excerpt, truncated)" : "";
    lines.push(`- Failure log${truncNote}:\n\`\`\`text\n${excerpt}\n\`\`\``);
  } else if (logResult?.message) {
    lines.push(`- Failure log: ${logResult.message}`);
  }
  return lines.join("\n");
}

// Formats a forge-aware label (`MR !19` on GitLab, `PR #42` on GitHub) for agent prompts.
function formatPromptPullRequestLabel(
  pr: Pick<PullRequestSnapshot, "number"> &
    Partial<Pick<PullRequestSnapshot, "forgeKind" | "host" | "url">>,
): string {
  const forgeKind = resolvePullRequestForgeKind(pr);
  const kindLabel = forgeKind === "gitlab" ? "MR" : "PR";
  return `${kindLabel} ${formatPullRequestRef(pr.number, forgeKind)}`;
}

// Assembles a bounded, structured prompt for addressing one unresolved PR/MR review thread.
export function buildReviewThreadPrompt(
  pr: Pick<
    PullRequestSnapshot,
    "number" | "title" | "headBranch" | "baseBranch"
  > &
    Partial<Pick<PullRequestSnapshot, "forgeKind" | "host" | "url">>,
  thread: PullRequestReviewThread,
): string {
  const prLabel = formatPromptPullRequestLabel(pr);
  const prompt = [
    `Please address the following unresolved review comment on ${prLabel} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`):`,
    "",
    formatReviewThreadBlock(thread),
    "",
    "Inspect the referenced code, apply the necessary fix, and verify with relevant tests.",
  ].join("\n");
  return boundPromptText(prompt, PR_AGENT_PROMPT_MAX_CHARS);
}

// Assembles a bounded, structured prompt for fixing one failing CI check with optional log excerpt.
export function buildCheckFailurePrompt(
  pr: Pick<
    PullRequestSnapshot,
    "number" | "title" | "headBranch" | "baseBranch"
  > &
    Partial<Pick<PullRequestSnapshot, "forgeKind" | "host" | "url">>,
  check: PullRequestCheck,
  logResult?: PullRequestCheckLogResult | null,
): string {
  const prLabel = formatPromptPullRequestLabel(pr);
  const prompt = [
    `Please investigate and fix the following failing CI check on ${prLabel} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`):`,
    "",
    formatCheckFailureBlock(check, logResult, 14_000),
    "",
    "Identify the root cause, fix it locally, and re-run the relevant checks/tests to confirm.",
  ].join("\n");
  return boundPromptText(prompt, PR_AGENT_PROMPT_MAX_CHARS);
}

// Appends formatted blocks within a dedicated character budget and reports any omitted items.
function appendBudgetedSection<T>(params: {
  sections: string[];
  heading: string;
  items: readonly T[];
  budgetChars: number;
  omissionNoun: string;
  formatItem: (item: T) => string;
}): void {
  const { sections, heading, items, budgetChars, omissionNoun, formatItem } =
    params;
  if (items.length === 0) return;

  const blockLines: string[] = [heading];
  let usedChars = heading.length;
  let includedCount = 0;

  for (const item of items) {
    const formatted = formatItem(item);
    const additionChars = formatted.length + 2;
    if (usedChars + additionChars > budgetChars && includedCount > 0) {
      break;
    }
    const bounded =
      usedChars + additionChars > budgetChars
        ? boundPromptText(formatted, Math.max(0, budgetChars - usedChars - 2))
        : formatted;
    blockLines.push("", bounded);
    usedChars += bounded.length + 2;
    includedCount += 1;
  }

  const omittedCount = items.length - includedCount;
  if (omittedCount > 0) {
    blockLines.push(
      "",
      `[...${omittedCount} additional ${omissionNoun}(s) omitted to fit prompt budget]`,
    );
  }
  sections.push("", ...blockLines);
}

// Assembles one bounded prompt bundling all unresolved review threads and failing CI checks.
export function buildAutoFixAllPrompt(params: {
  pr: PullRequestSnapshot;
  reviewThreads: readonly PullRequestReviewThread[];
  failingChecks: readonly PullRequestCheck[];
  checkLogsByKey: Record<string, PullRequestCheckLogSlice>;
}): string {
  const { pr, reviewThreads, failingChecks, checkLogsByKey } = params;
  const prLabel = formatPromptPullRequestLabel(pr);
  const sections: string[] = [
    `Please address all open feedback and failing CI checks on ${prLabel} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`).`,
  ];
  const hasBoth = failingChecks.length > 0 && reviewThreads.length > 0;
  const checksBudget = hasBoth
    ? AUTO_FIX_CHECKS_SPLIT_BUDGET_CHARS
    : AUTO_FIX_SINGLE_SECTION_BUDGET_CHARS;
  const threadsBudget = hasBoth
    ? AUTO_FIX_THREADS_SPLIT_BUDGET_CHARS
    : AUTO_FIX_SINGLE_SECTION_BUDGET_CHARS;
  const perCheckExcerptCap = Math.min(
    AUTO_FIX_PER_CHECK_LOG_MAX_CHARS,
    Math.max(
      400,
      Math.floor(checksBudget / Math.max(1, failingChecks.length)) - 300,
    ),
  );

  appendBudgetedSection({
    sections,
    heading: `## Failing CI checks (${failingChecks.length})`,
    items: failingChecks,
    budgetChars: checksBudget,
    omissionNoun: "failing CI check",
    formatItem: (check) => {
      const key = buildPullRequestCheckLogKey(pr, check);
      const logResult = checkLogsByKey[key]?.result ?? null;
      return formatCheckFailureBlock(check, logResult, perCheckExcerptCap);
    },
  });

  appendBudgetedSection({
    sections,
    heading: `## Unresolved review comments (${reviewThreads.length})`,
    items: reviewThreads,
    budgetChars: threadsBudget,
    omissionNoun: "unresolved review comment",
    formatItem: (thread) => formatReviewThreadBlock(thread),
  });

  sections.push(
    "",
    "Fix each issue systematically and verify your changes with relevant build, lint, and test commands.",
  );
  return boundPromptText(sections.join("\n"), PR_AGENT_PROMPT_MAX_CHARS);
}

// Dispatches a structured PR prompt to the currently active agent thread using its execution settings.
export async function dispatchPullRequestPromptToActiveThread(params: {
  activeThreadId: string;
  prompt: string;
}): Promise<void> {
  const snapshot = await fetchThreadSnapshot(params.activeThreadId);
  const thread = snapshot.thread;
  if (!isThreadWritable(thread)) {
    throw new Error("Target thread is not writable");
  }
  const hasPendingRequests = (snapshot.requests?.length ?? 0) > 0;
  const hasActiveTurn =
    snapshot.turns?.some(
      (turn) =>
        turn.status === "running" ||
        turn.status === "starting" ||
        turn.status === "stopping",
    ) ?? false;
  if (hasPendingRequests || hasActiveTurn) {
    throw new Error("Target thread is currently busy");
  }
  await sendTurn({
    threadId: params.activeThreadId,
    turnId: crypto.randomUUID(),
    input: {
      prompt: params.prompt,
      attachments: [],
      references: [],
      skills: [],
      permissionMode: thread.permissionMode,
      modelId: thread.modelId,
      reasoningEffort: thread.reasoningEffort,
    },
  });
}

// Loads unresolved review threads and failing check logs on demand, then dispatches an Auto-fix all prompt.
export async function runPullRequestAutoFixAll(params: {
  pr: PullRequestSnapshot;
  activeThreadId: string;
  canDispatch?: () => boolean;
  loadReviewThreads: (
    pr: PullRequestSnapshot,
  ) => Promise<{ threads: PullRequestReviewThread[] } | null>;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
  ) => Promise<PullRequestCheckLogResult | null>;
  getCheckLogsByKey: () => Record<string, PullRequestCheckLogSlice>;
}): Promise<boolean> {
  const failingChecks = groupPullRequestChecks(params.pr.checks).attention;
  const checksToFetch = failingChecks.slice(0, MAX_AUTO_FIX_CHECK_LOG_FETCHES);
  // Concurrency is bounded centrally by `pullRequestStore.loadCheckLog`'s Semaphore.
  const [threadsResult] = await Promise.all([
    params.loadReviewThreads(params.pr),
    Promise.allSettled(
      checksToFetch.map(async (check) => {
        if (params.canDispatch && !params.canDispatch()) {
          return null;
        }
        return await params.loadCheckLog(params.pr, check);
      }),
    ),
  ]);
  if (params.canDispatch && !params.canDispatch()) {
    return false;
  }
  const prompt = buildAutoFixAllPrompt({
    pr: params.pr,
    reviewThreads: threadsResult?.threads ?? [],
    failingChecks,
    checkLogsByKey: params.getCheckLogsByKey(),
  });
  await dispatchPullRequestPromptToActiveThread({
    activeThreadId: params.activeThreadId,
    prompt,
  });
  return true;
}

// Executes Auto-fix all guarded by the shared per-thread PR dispatch lock across surfaces.
export async function runLockedPullRequestAutoFixAll(params: {
  pr: PullRequestSnapshot;
  threadId: string;
  tryBeginDispatch: (threadId: string, kind: "autofix" | "single") => boolean;
  endDispatch: (threadId: string) => void;
  loadReviewThreads: (
    pr: PullRequestSnapshot,
  ) => Promise<{ threads: PullRequestReviewThread[] } | null>;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
  ) => Promise<PullRequestCheckLogResult | null>;
  getCheckLogsByKey: () => Record<string, PullRequestCheckLogSlice>;
}): Promise<boolean> {
  if (
    !canDispatchPullRequestToThread(params.threadId) ||
    !params.tryBeginDispatch(params.threadId, "autofix")
  ) {
    return false;
  }
  try {
    return await runPullRequestAutoFixAll({
      pr: params.pr,
      activeThreadId: params.threadId,
      canDispatch: () => canDispatchPullRequestToThread(params.threadId),
      loadReviewThreads: params.loadReviewThreads,
      loadCheckLog: params.loadCheckLog,
      getCheckLogsByKey: params.getCheckLogsByKey,
    });
  } finally {
    params.endDispatch(params.threadId);
  }
}

// Re-fetches check logs for expanded attention checks; store-level Semaphore(3) limits concurrency.
export async function runBoundedCheckLogRefreshes(params: {
  pr: PullRequestSnapshot;
  checks: readonly PullRequestCheck[];
  isStillValid: () => boolean;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
    options: { forceRefresh: true },
  ) => Promise<PullRequestCheckLogResult | null>;
}): Promise<void> {
  if (!params.isStillValid()) return;
  await Promise.allSettled(
    params.checks.map((check) =>
      params.loadCheckLog(params.pr, check, { forceRefresh: true }),
    ),
  );
}

// Dispatches a single PR prompt under the shared per-thread dispatch lock.
export async function dispatchLockedSinglePullRequestPrompt(params: {
  activeThreadId: string | null;
  prompt: string;
  tryBeginDispatch: (threadId: string, kind: "autofix" | "single") => boolean;
  endDispatch: (threadId: string) => void;
}): Promise<"dispatched" | "skipped"> {
  if (
    !params.activeThreadId ||
    !canDispatchPullRequestToThread(params.activeThreadId) ||
    !params.tryBeginDispatch(params.activeThreadId, "single")
  ) {
    return "skipped";
  }
  const targetThreadId = params.activeThreadId;
  try {
    await dispatchPullRequestPromptToActiveThread({
      activeThreadId: targetThreadId,
      prompt: params.prompt,
    });
    return "dispatched";
  } finally {
    params.endDispatch(targetThreadId);
  }
}

// Loads a check failure log if uncached and dispatches it under the shared per-thread dispatch lock.
export async function dispatchLockedPullRequestCheckPrompt(params: {
  activeThreadId: string | null;
  pr: PullRequestSnapshot;
  check: PullRequestCheck;
  cachedLogResult?: PullRequestCheckLogResult | null;
  tryBeginDispatch: (threadId: string, kind: "autofix" | "single") => boolean;
  endDispatch: (threadId: string) => void;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
  ) => Promise<PullRequestCheckLogResult | null>;
}): Promise<"dispatched" | "skipped"> {
  if (
    !params.activeThreadId ||
    !canDispatchPullRequestToThread(params.activeThreadId) ||
    !params.tryBeginDispatch(params.activeThreadId, "single")
  ) {
    return "skipped";
  }
  const targetThreadId = params.activeThreadId;
  try {
    const logResult =
      params.cachedLogResult ??
      (await params.loadCheckLog(params.pr, params.check));
    if (!canDispatchPullRequestToThread(targetThreadId)) {
      return "skipped";
    }
    await dispatchPullRequestPromptToActiveThread({
      activeThreadId: targetThreadId,
      prompt: buildCheckFailurePrompt(params.pr, params.check, logResult),
    });
    return "dispatched";
  } finally {
    params.endDispatch(targetThreadId);
  }
}

// Refreshes PR status and re-fetches logs for expanded attention checks while session guards still hold.
export async function refreshPullRequestPopoverChecks(params: {
  expandedSnapshot: ReadonlySet<string>;
  getCheckRowKey: (check: PullRequestCheck) => string;
  isStillValid: (nextPr?: PullRequestSnapshot | null) => boolean;
  refreshBranchStatus: () => Promise<{
    pullRequest: PullRequestSnapshot | null;
  } | null>;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
    options: { forceRefresh: true },
  ) => Promise<PullRequestCheckLogResult | null>;
  onExpandedKeysChange: (keys: Set<string>) => void;
}): Promise<void> {
  const refreshed = await params.refreshBranchStatus();
  if (!params.isStillValid()) return;
  const nextPr = refreshed?.pullRequest;
  if (!nextPr) {
    params.onExpandedKeysChange(new Set());
    return;
  }
  if (!params.isStillValid(nextPr)) return;
  const attentionChecks = groupPullRequestChecks(nextPr.checks).attention;
  const matching = attentionChecks.filter((check) =>
    params.expandedSnapshot.has(params.getCheckRowKey(check)),
  );
  params.onExpandedKeysChange(
    new Set(matching.map((check) => params.getCheckRowKey(check))),
  );
  await runBoundedCheckLogRefreshes({
    pr: nextPr,
    checks: matching,
    isStillValid: () => params.isStillValid(nextPr),
    loadCheckLog: params.loadCheckLog,
  });
}
