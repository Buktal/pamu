/**
 * Shared cross-submodule utilities and window custom-event bus for Pamu's Managed Worktrees feature:
 * - Single source of truth for `"pamu:open-manage-worktrees"` and `"pamu:start-thread-in-worktree"` events
 * - Shared `<repoName> · <bucket>` label formatting (from structured fields or managed paths)
 * - Shared `WorktreeRemovalBlocker` -> `worktreeManage.blockers.*` translation key mapping
 */

import type {
  ManagedWorktreeInfo,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import { normalizeWorktreePath } from "@/lib/executionRoot";
import { useNavigationStore } from "@/state";

/** Custom event dispatched to open the Managed Worktrees dialog for a target workspace. */
export const OPEN_MANAGE_WORKTREES_EVENT = "pamu:open-manage-worktrees";

/** Custom event dispatched to start a new thread pre-bound to an existing managed worktree. */
export const START_THREAD_IN_WORKTREE_EVENT = "pamu:start-thread-in-worktree";

/** Payload attached to `pamu:open-manage-worktrees`. */
export interface OpenManageWorktreesDetail {
  workspaceId: string;
}

/** Payload attached to `pamu:start-thread-in-worktree`. */
export interface StartThreadInWorktreeDetail {
  workspaceId: string;
  worktreePath: string;
}

type StartInWorktreeListener = (detail: StartThreadInWorktreeDetail) => void;

const BLOCKER_TRANSLATION_KEYS: Record<
  WorktreeRemovalBlocker["kind"],
  TranslationKey
> = {
  creating: "worktreeManage.blockers.creating",
  active_turn: "worktreeManage.blockers.active_turn",
  queued_turn: "worktreeManage.blockers.queued_turn",
  pending_interaction: "worktreeManage.blockers.pending_interaction",
  active_terminal: "worktreeManage.blockers.active_terminal",
  unsaved_file: "worktreeManage.blockers.unsaved_file",
  removing: "worktreeManage.blockers.removing",
};

let pendingStartInWorktree: StartThreadInWorktreeDetail | null = null;
const startListeners = new Set<StartInWorktreeListener>();
let globalListenerInstalled = false;

// Resolves the default event bus target (`window` in browser/Tauri webviews, `globalThis` when EventTarget-capable).
export function getWorktreeEventBusTarget(): EventTarget | null {
  if (typeof window !== "undefined") return window;
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.addEventListener === "function" &&
    typeof globalThis.dispatchEvent === "function"
  ) {
    return globalThis;
  }
  return null;
}

// Handles incoming `pamu:start-thread-in-worktree` events, buffering the handoff and navigating to Home.
function handleWindowStartThreadInWorktree(event: Event): void {
  const detail = (event as CustomEvent<Partial<StartThreadInWorktreeDetail>>)
    .detail;
  const workspaceId = detail?.workspaceId?.trim();
  const worktreePath = detail?.worktreePath?.trim();
  if (!workspaceId || !worktreePath) return;

  const normalized: StartThreadInWorktreeDetail = {
    workspaceId,
    worktreePath,
  };
  pendingStartInWorktree = normalized;
  useNavigationStore.getState().startNewTask(workspaceId);
  for (const listener of [...startListeners]) {
    listener(normalized);
  }
}

// Ensures the global listener for `pamu:start-thread-in-worktree` is attached once.
export function ensureWorktreeWindowEventBridge(): void {
  if (globalListenerInstalled) return;
  const target = getWorktreeEventBusTarget();
  if (!target) return;
  target.addEventListener(
    START_THREAD_IN_WORKTREE_EVENT,
    handleWindowStartThreadInWorktree,
  );
  globalListenerInstalled = true;
}

// Dispatches `pamu:open-manage-worktrees` so any mounted Manage Worktrees dialog opens for `workspaceId`.
export function dispatchOpenManageWorktrees(
  workspaceId: string,
  target: EventTarget | null = getWorktreeEventBusTarget(),
): void {
  const trimmed = workspaceId.trim();
  if (!target || !trimmed) return;
  target.dispatchEvent(
    new CustomEvent<OpenManageWorktreesDetail>(OPEN_MANAGE_WORKTREES_EVENT, {
      detail: { workspaceId: trimmed },
    }),
  );
}

// Subscribes to `pamu:open-manage-worktrees` events and invokes `onOpen` with each non-empty workspace ID.
export function subscribeOpenManageWorktrees(
  onOpen: (workspaceId: string) => void,
  target: EventTarget | null = getWorktreeEventBusTarget(),
): () => void {
  if (!target) return () => {};
  const handleEvent = (event: Event) => {
    const detail = (event as CustomEvent<Partial<OpenManageWorktreesDetail>>)
      .detail;
    const workspaceId =
      typeof detail?.workspaceId === "string" ? detail.workspaceId.trim() : "";
    if (workspaceId) {
      onOpen(workspaceId);
    }
  };
  target.addEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleEvent);
  return () => {
    target.removeEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleEvent);
  };
}

// Dispatches `pamu:start-thread-in-worktree` to jump to Home with Worktree reuse pre-selected.
export function dispatchStartThreadInWorktree(
  workspaceId: string,
  worktreePath: string,
  target: EventTarget | null = getWorktreeEventBusTarget(),
): void {
  ensureWorktreeWindowEventBridge();
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent<StartThreadInWorktreeDetail>(
      START_THREAD_IN_WORKTREE_EVENT,
      {
        detail: { workspaceId, worktreePath },
      },
    ),
  );
}

// Consumes any buffered `pamu:start-thread-in-worktree` handoff matching `workspaceId`.
export function consumePendingStartInWorktree(
  workspaceId: string | null | undefined,
): string | null {
  ensureWorktreeWindowEventBridge();
  if (!workspaceId || !pendingStartInWorktree) return null;
  if (pendingStartInWorktree.workspaceId !== workspaceId) return null;
  const matched = pendingStartInWorktree.worktreePath;
  pendingStartInWorktree = null;
  return matched;
}

// Subscribes to live `pamu:start-thread-in-worktree` handoff notifications while HomeView is mounted.
export function subscribeStartThreadInWorktree(
  listener: StartInWorktreeListener,
): () => void {
  ensureWorktreeWindowEventBridge();
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
}

// Formats `<repoName> · <bucket>` from structured repo/bucket fields.
export function formatWorktreeLabelParts(
  worktree: Pick<ManagedWorktreeInfo, "repoName" | "bucket">,
): string {
  const repo = worktree.repoName.trim();
  const bucket = worktree.bucket.trim();
  if (repo && bucket) return `${repo} · ${bucket}`;
  return repo || bucket;
}

// Formats a managed worktree path `<root>/<bucket>/<repoName>` into `<repoName> · <bucket>`.
export function formatWorktreeLabel(
  worktreePath: string | null | undefined,
): string | null {
  const normalized = normalizeWorktreePath(worktreePath);
  if (!normalized) return null;
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  const repoName = segments[segments.length - 1];
  const bucket = segments[segments.length - 2];
  if (!repoName) return null;
  return formatWorktreeLabelParts({ repoName, bucket: bucket ?? "" });
}

// Maps a structured worktree removal blocker kind to its canonical `worktreeManage.blockers.*` translation key.
export function worktreeBlockerTranslationKey(
  kind: WorktreeRemovalBlocker["kind"],
): TranslationKey {
  return BLOCKER_TRANSLATION_KEYS[kind];
}

ensureWorktreeWindowEventBridge();
