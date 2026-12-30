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
import type { TranslationKey } from "@/i18n";
import { groupPullRequestChecks } from "./pullRequestModel";
import {
  buildPullRequestCheckLogKey,
  type PullRequestCheckLogSlice,
} from "./pullRequestStoreState";

/** Maximum character budget for a single PR feedback prompt dispatched to the agent. */
export const PR_AGENT_PROMPT_MAX_CHARS = 24_000;

/** Maximum character budget for one CI check log excerpt inside a bundled Auto-fix prompt. */
const AUTO_FIX_PER_CHECK_LOG_MAX_CHARS = 4_000;

export interface AgentDispatchAvailability {
  disabled: boolean;
  reasonKey: TranslationKey | null;
}

// Evaluates whether Send-to-agent / Auto-fix actions are currently allowed for the active thread.
export function resolveAgentDispatchAvailability(params: {
  activeThreadId: string | null;
  activeThreadBusy: boolean;
  dispatching?: boolean;
}): AgentDispatchAvailability {
  if (!params.activeThreadId) {
    return {
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledNoThread",
    };
  }
  if (params.activeThreadBusy || params.dispatching) {
    return {
      disabled: true,
      reasonKey: "pullRequests.sendToAgentDisabledBusy",
    };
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

// Assembles a bounded, structured prompt for addressing one unresolved PR review thread.
export function buildReviewThreadPrompt(
  pr: Pick<
    PullRequestSnapshot,
    "number" | "title" | "headBranch" | "baseBranch"
  >,
  thread: PullRequestReviewThread,
): string {
  const prompt = [
    `Please address the following unresolved review comment on PR #${pr.number} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`):`,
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
  >,
  check: PullRequestCheck,
  logResult?: PullRequestCheckLogResult | null,
): string {
  const prompt = [
    `Please investigate and fix the following failing CI check on PR #${pr.number} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`):`,
    "",
    formatCheckFailureBlock(check, logResult, 14_000),
    "",
    "Identify the root cause, fix it locally, and re-run the relevant checks/tests to confirm.",
  ].join("\n");
  return boundPromptText(prompt, PR_AGENT_PROMPT_MAX_CHARS);
}

// Assembles one bounded prompt bundling all unresolved review threads and failing CI checks.
export function buildAutoFixAllPrompt(params: {
  pr: PullRequestSnapshot;
  reviewThreads: readonly PullRequestReviewThread[];
  failingChecks: readonly PullRequestCheck[];
  checkLogsByKey: Record<string, PullRequestCheckLogSlice>;
}): string {
  const { pr, reviewThreads, failingChecks, checkLogsByKey } = params;
  const sections: string[] = [
    `Please address all open feedback and failing CI checks on PR #${pr.number} (${pr.title}, \`${pr.headBranch}\` -> \`${pr.baseBranch}\`).`,
  ];

  if (failingChecks.length > 0) {
    sections.push("", `## Failing CI checks (${failingChecks.length})`);
    for (const check of failingChecks) {
      const key = buildPullRequestCheckLogKey(pr, check);
      const logResult = checkLogsByKey[key]?.result ?? null;
      sections.push(
        "",
        formatCheckFailureBlock(
          check,
          logResult,
          AUTO_FIX_PER_CHECK_LOG_MAX_CHARS,
        ),
      );
    }
  }

  if (reviewThreads.length > 0) {
    sections.push(
      "",
      `## Unresolved review comments (${reviewThreads.length})`,
    );
    for (const thread of reviewThreads) {
      sections.push("", formatReviewThreadBlock(thread));
    }
  }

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
  loadReviewThreads: (
    pr: PullRequestSnapshot,
  ) => Promise<{ threads: PullRequestReviewThread[] } | null>;
  loadCheckLog: (
    pr: PullRequestSnapshot,
    check: PullRequestCheck,
  ) => Promise<PullRequestCheckLogResult | null>;
  getCheckLogsByKey: () => Record<string, PullRequestCheckLogSlice>;
}): Promise<void> {
  const failingChecks = groupPullRequestChecks(params.pr.checks).attention;
  const [threadsResult] = await Promise.all([
    params.loadReviewThreads(params.pr),
    Promise.allSettled(
      failingChecks.map((check) => params.loadCheckLog(params.pr, check)),
    ),
  ]);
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
}
