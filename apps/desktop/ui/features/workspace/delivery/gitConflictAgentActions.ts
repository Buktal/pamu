/**
 * Pure structured prompt builders, active-thread availability guards, and Agent dispatch
 * helpers for handing off Git working-tree or worktree merge-back conflicts to the active thread.
 */
import type {
  GitOperationInProgress,
  GitStatusSnapshot,
  ThreadSnapshot,
  WorktreeMergeStrategy,
} from "@pamu/contracts";
import { fetchThreadSnapshot, sendTurn } from "@/agent/client";
import {
  threadProjectionStore,
  useThreadStructuralProjection,
} from "@/agent/projection";
import i18n, { extractErrorMessage, type TranslationKey } from "@/i18n";
import { isThreadWritable } from "@/lib/utils";
import { appToast, useNavigationStore, useThreadActivityStore } from "@/state";

/** Maximum character budget for one Git conflict prompt dispatched to the active thread. */
export const GIT_CONFLICT_PROMPT_MAX_CHARS = 16_000;

/** Maximum conflicted file paths enumerated in a single prompt before summarizing the remainder. */
export const MAX_CONFLICT_FILES_IN_PROMPT = 50;

export interface ConflictAgentDispatchAvailability {
  disabled: boolean;
  reasonKey: TranslationKey | null;
}

// Evaluates whether a Git conflict handoff can currently be sent to the active thread.
export function resolveConflictAgentDispatchAvailability(params: {
  activeThreadId: string | null;
  activeThreadBusy: boolean;
  threadWritable?: boolean;
  activeThreadWorkspaceId?: string | null;
  targetWorkspaceId?: string | null;
  activeThreadWorktreePath?: string | null;
  requireMainWorkspaceRoot?: boolean;
  dispatching?: boolean;
}): ConflictAgentDispatchAvailability {
  if (!params.activeThreadId) {
    return {
      disabled: true,
      reasonKey: "git.conflictAgentDisabledNoThread",
    };
  }
  if (
    params.targetWorkspaceId &&
    params.activeThreadWorkspaceId &&
    params.activeThreadWorkspaceId !== params.targetWorkspaceId
  ) {
    return {
      disabled: true,
      reasonKey: "git.conflictAgentDisabledWrongWorkspace",
    };
  }
  if (
    params.requireMainWorkspaceRoot &&
    params.activeThreadWorktreePath !== null
  ) {
    return {
      disabled: true,
      reasonKey: "git.conflictAgentDisabledWorktreeThread",
    };
  }
  if (params.threadWritable === false) {
    return {
      disabled: true,
      reasonKey: "git.conflictAgentDisabledReadOnly",
    };
  }
  if (params.activeThreadBusy) {
    return {
      disabled: true,
      reasonKey: "git.conflictAgentDisabledBusy",
    };
  }
  if (params.dispatching) {
    return { disabled: true, reasonKey: null };
  }
  return { disabled: false, reasonKey: null };
}

// Subscribes to active thread state and evaluates conflict handoff availability for `targetWorkspaceId`.
export function useConflictAgentAvailability(params: {
  dispatching: boolean;
  targetWorkspaceId?: string | null;
  requireMainWorkspaceRoot?: boolean;
}): ConflictAgentDispatchAvailability {
  const activeThreadId = useNavigationStore((state) => state.activeThreadId);
  const activeThreadBusy = useThreadActivityStore((state) =>
    activeThreadId
      ? Boolean(
          state.runningThreadIds[activeThreadId] ||
            state.pendingApprovalThreadIds[activeThreadId],
        )
      : false,
  );
  const activeProjection = useThreadStructuralProjection(activeThreadId);
  const activeThread = activeProjection?.snapshot?.thread ?? null;
  return resolveConflictAgentDispatchAvailability({
    activeThreadId,
    activeThreadBusy,
    threadWritable: activeThread ? isThreadWritable(activeThread) : undefined,
    activeThreadWorkspaceId: activeThread?.workspaceId ?? null,
    targetWorkspaceId: params.targetWorkspaceId ?? null,
    activeThreadWorktreePath: activeThread
      ? activeThread.worktreePath
      : undefined,
    requireMainWorkspaceRoot: params.requireMainWorkspaceRoot,
    dispatching: params.dispatching,
  });
}

// Truncates a generated prompt cleanly to `maxChars` with an explicit omission marker.
function boundConflictPrompt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n\n[...truncated to fit prompt budget]";
  const budget = Math.max(0, maxChars - marker.length);
  return `${text.slice(0, budget)}${marker}`;
}

// Formats up to `MAX_CONFLICT_FILES_IN_PROMPT` paths with an overflow count line when truncated.
function formatConflictFileList(files: readonly string[]): string {
  const cleaned = files
    .map((path) => path.trim())
    .filter((path) => path.length > 0);
  const shown = cleaned.slice(0, MAX_CONFLICT_FILES_IN_PROMPT);
  const lines = shown.map((path) => `- \`${path}\``);
  if (cleaned.length > shown.length) {
    lines.push(
      `- ...and ${cleaned.length - shown.length} more conflicted file(s)`,
    );
  }
  return lines.join("\n");
}

// Extracts deduplicated conflicted file paths across unstaged and staged change entries.
export function extractConflictedPathsFromStatus(
  status: Pick<GitStatusSnapshot, "unstaged" | "staged">,
): string[] {
  return Array.from(
    new Set(
      [...status.unstaged, ...status.staged]
        .filter((entry) => entry.kind === "conflicted")
        .map((entry) => entry.workspaceRelativePath ?? entry.path),
    ),
  );
}

// Builds a bounded prompt asking the active agent to resolve working-tree Git conflict markers.
export function buildWorkingTreeConflictPrompt(params: {
  operationInProgress: GitOperationInProgress | null;
  currentBranch: string | null;
  conflictedFiles: readonly string[];
}): string {
  const operationLabel = params.operationInProgress
    ? params.operationInProgress.replace("_", "-")
    : "Git";
  const branchText = params.currentBranch
    ? ` on branch \`${params.currentBranch}\``
    : "";
  const fileSection =
    params.conflictedFiles.length > 0
      ? `\n\nConflicted files:\n${formatConflictFileList(params.conflictedFiles)}`
      : "";
  const prompt = [
    `Please resolve the active ${operationLabel} conflicts${branchText}.${fileSection}`,
    "",
    "Inspect the conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in each affected file, resolve them cleanly while preserving the intended changes from both sides, stage the resolved files, and run relevant checks or tests. Do not push automatically.",
  ].join("\n");
  return boundConflictPrompt(prompt, GIT_CONFLICT_PROMPT_MAX_CHARS);
}

// Builds a bounded prompt for worktree merge-back conflicts where isolated preflight left the target untouched.
export function buildWorktreeMergeConflictPrompt(params: {
  sourceBranch: string;
  targetBranch: string;
  strategy: WorktreeMergeStrategy;
  worktreePath: string;
  mainRepoPath?: string | null;
  conflictFiles: readonly string[];
}): string {
  const trimmedMainRepo = params.mainRepoPath?.trim();
  const mainRepoPhrase = trimmedMainRepo
    ? ` in the main repository checkout (\`${trimmedMainRepo}\`)`
    : " in the main repository checkout";
  const fileSection =
    params.conflictFiles.length > 0
      ? `\n\nPredicted conflicting files:\n${formatConflictFileList(params.conflictFiles)}`
      : "";
  const prompt = [
    `Merging worktree branch \`${params.sourceBranch}\` (${params.worktreePath}) into \`${params.targetBranch}\`${mainRepoPhrase} using strategy \`${params.strategy}\` detected conflicts during isolated preflight. The target checkout has not been modified yet.${fileSection}`,
    "",
    `Please perform the \`${params.strategy}\` merge of \`${params.sourceBranch}\` into \`${params.targetBranch}\`${mainRepoPhrase}, inspect and resolve all conflict markers cleanly while preserving both intents, verify with relevant build/tests, and leave the result ready for review without pushing automatically.`,
  ].join("\n");
  return boundConflictPrompt(prompt, GIT_CONFLICT_PROMPT_MAX_CHARS);
}

// Verifies live active-thread writability/idle status (and optional main-root binding) and dispatches a conflict prompt.
export async function dispatchGitConflictPromptToActiveThread(params: {
  prompt: string | ((snapshot: ThreadSnapshot) => string);
  fallbackError: string;
  targetWorkspaceId?: string | null;
  requireMainWorkspaceRoot?: boolean;
}): Promise<boolean> {
  const threadId = useNavigationStore.getState().activeThreadId;
  if (!threadId) {
    appToast.error(params.fallbackError);
    return false;
  }
  const activity = useThreadActivityStore.getState();
  if (
    activity.runningThreadIds[threadId] ||
    activity.pendingApprovalThreadIds[threadId]
  ) {
    appToast.error(params.fallbackError);
    return false;
  }
  try {
    const snapshot = await fetchThreadSnapshot(threadId);
    if (
      params.requireMainWorkspaceRoot &&
      snapshot.thread.worktreePath !== null
    ) {
      appToast.error(String(i18n.t("git.conflictAgentDisabledWorktreeThread")));
      return false;
    }
    if (
      useNavigationStore.getState().activeThreadId !== threadId ||
      (Boolean(params.targetWorkspaceId) &&
        snapshot.thread.workspaceId !== params.targetWorkspaceId) ||
      !isThreadWritable(snapshot.thread) ||
      snapshot.requests.length > 0 ||
      snapshot.turns.some(
        (turn) =>
          turn.status === "starting" ||
          turn.status === "running" ||
          turn.status === "stopping",
      )
    ) {
      appToast.error(params.fallbackError);
      return false;
    }
    if (
      threadProjectionStore.getState().projections[threadId]?.hasNewerHistory
    ) {
      await threadProjectionStore.getState().jumpToLatestHistory(threadId);
    }
    const resolvedPrompt =
      typeof params.prompt === "function"
        ? params.prompt(snapshot)
        : params.prompt;
    await sendTurn({
      threadId,
      turnId: crypto.randomUUID(),
      input: {
        prompt: resolvedPrompt,
        attachments: [],
        references: [],
        skills: [],
        permissionMode: snapshot.thread.permissionMode,
        modelId: snapshot.thread.modelId ?? null,
        reasoningEffort: snapshot.thread.reasoningEffort ?? null,
      },
    });
    return true;
  } catch (error) {
    appToast.error(extractErrorMessage(error) || params.fallbackError);
    return false;
  }
}
