/**
 * Pull-request command shard of the Tauri desktop adapter Runtime side.
 * Maps branch PR status queries, creation pre-flight checks, duplicate-safe PR creation,
 * per-thread PR links, and PR-to-linked-thread reverse lookups onto their `pr_*` Rust IPC
 * commands through the injectable `TauriBridge`.
 */
import type {
  BranchPullRequestStatus,
  CreatePullRequestResult,
  PreparePullRequestResult,
  PullRequestLinkedThread,
  ThreadPullRequestLink,
} from "@pamu/contracts";
import type { AgentTransport } from "../../transport";
import { createBridgeInvoker, type TauriBridge } from "../bridge";

/** Pull-request status, pre-flight preparation, creation, and bidirectional thread-link commands. */
export type PullRequestCommands = Pick<
  AgentTransport,
  | "getBranchPullRequestStatus"
  | "preparePullRequest"
  | "createPullRequest"
  | "listThreadPullRequests"
  | "listPullRequestLinkedThreads"
>;

// Creates the pull-request command shard bound to `bridge`.
export function createPullRequestCommands(
  bridge: TauriBridge,
): PullRequestCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Returns the current branch's pull-request snapshot, review verdict, and deduplicated CI checks.
    getBranchPullRequestStatus: (request) =>
      invoke<BranchPullRequestStatus>("pr_get_branch_status", { request }),
    // Runs pre-flight PR readiness checks, detects open PRs, and resolves default base/title suggestions.
    preparePullRequest: (request) =>
      invoke<PreparePullRequestResult>("pr_prepare_create", { request }),
    // Creates a pull request or reuses an existing open PR (`opened_existing`) for the current branch.
    createPullRequest: (request) =>
      invoke<CreatePullRequestResult>("pr_create", { request }),
    // Lists persisted pull requests associated with a single local thread.
    listThreadPullRequests: (threadId) =>
      invoke<ThreadPullRequestLink[]>("pr_list_thread_links", { threadId }),
    // Reverse-looks up all non-deleted local threads associated with the given pull request.
    listPullRequestLinkedThreads: (request) =>
      invoke<PullRequestLinkedThread[]>("pr_list_linked_threads", { request }),
  };
}
