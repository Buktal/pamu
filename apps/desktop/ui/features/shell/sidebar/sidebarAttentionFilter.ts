/**
 * Pure in-memory aggregation and urgency sorting for the sidebar "Pending / Unread" filter.
 * Evaluates running, pending-approval, unread-failed, and unread-complete threads across all
 * workspace groups regardless of collapse state or per-group pagination limits.
 */

import type { Thread } from "@pamu/contracts";
import type { WorkspaceThreadGroup } from "@/features/workspace/workspaceUtils";
import {
  resolveThreadLiveStatus,
  type ThreadLiveStatus,
  type ThreadUnreadOutcome,
} from "@/state";

export interface ThreadActivitySnapshot {
  runningThreadIds: Readonly<Record<string, true>>;
  pendingApprovalThreadIds: Readonly<Record<string, true>>;
  pendingSideChatApprovalByThreadId: Readonly<Record<string, string>>;
  unreadOutcomeByThreadId: Readonly<Record<string, ThreadUnreadOutcome>>;
}

const ATTENTION_STATUS_PRIORITY: Record<
  Exclude<ThreadLiveStatus, "idle">,
  number
> = {
  "pending-approval": 0,
  running: 1,
  "unread-failed": 2,
  "unread-complete": 3,
};

// Returns whether a single thread currently holds an active or unread live status.
export function isThreadAttentionActive(
  activity: ThreadActivitySnapshot,
  threadId: string,
): boolean {
  return resolveThreadLiveStatus(activity, threadId) !== "idle";
}

// Counts active (non-archived) attention threads across every workspace group.
export function countAttentionThreads(
  groups: readonly WorkspaceThreadGroup[],
  activity: ThreadActivitySnapshot,
): number {
  let count = 0;
  for (const group of groups) {
    for (const thread of group.threads) {
      if (
        thread.archivedAt === null &&
        isThreadAttentionActive(activity, thread.id)
      ) {
        count += 1;
      }
    }
  }
  return count;
}

// Compares two attention threads by live-status urgency first, then most recently updated.
function compareAttentionThreads(
  left: Thread,
  right: Thread,
  activity: ThreadActivitySnapshot,
): number {
  const leftStatus = resolveThreadLiveStatus(activity, left.id);
  const rightStatus = resolveThreadLiveStatus(activity, right.id);
  const leftRank =
    leftStatus === "idle" ? 99 : ATTENTION_STATUS_PRIORITY[leftStatus];
  const rightRank =
    rightStatus === "idle" ? 99 : ATTENTION_STATUS_PRIORITY[rightStatus];
  if (leftRank !== rightRank) return leftRank - rightRank;
  return right.updatedAt - left.updatedAt;
}

// Filters workspace groups down to active attention threads, omitting groups with zero matches.
export function filterAttentionWorkspaceGroups(
  groups: readonly WorkspaceThreadGroup[],
  activity: ThreadActivitySnapshot,
): WorkspaceThreadGroup[] {
  const filtered: WorkspaceThreadGroup[] = [];
  for (const group of groups) {
    const matching = group.threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          isThreadAttentionActive(activity, thread.id),
      )
      .sort((a, b) => compareAttentionThreads(a, b, activity));
    if (matching.length > 0) {
      filtered.push({ workspace: group.workspace, threads: matching });
    }
  }
  return filtered;
}
