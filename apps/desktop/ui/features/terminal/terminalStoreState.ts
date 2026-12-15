/**
 * Pure per-execution-root terminal state types, label/size helpers, error classification,
 * tab reconciliation, and horizontal/vertical split-pane layout transitions.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import { clamp } from "es-toolkit";
import { hasCommandFailureCode } from "@/agent/errors";
import { extractErrorMessage } from "@/i18n";

export const DEFAULT_TERMINAL_DRAWER_SIZE = 32;
export const MIN_TERMINAL_DRAWER_SIZE = 18;
export const MAX_TERMINAL_DRAWER_SIZE = 70;

export type TerminalNoticeKind =
  | "executionRootLimit"
  | "globalLimit"
  | "writeTooLarge"
  | "error";

export interface TerminalInlineNotice {
  kind: TerminalNoticeKind;
  message: string;
  retryable?: boolean;
}

export type TerminalSplitOrientation = "horizontal" | "vertical";

export interface TerminalSplitLayout {
  orientation: TerminalSplitOrientation;
  paneTerminalIds: string[];
}

export interface ExecutionRootTerminalState {
  tabs: TerminalSessionInfo[];
  activeTerminalId: string | null;
  splitLayout?: TerminalSplitLayout | null;
  creating: boolean;
  notice: TerminalInlineNotice | null;
  creationError: string | null;
}

export const EMPTY_ROOT_TERMINAL_STATE: ExecutionRootTerminalState = {
  tabs: [],
  activeTerminalId: null,
  splitLayout: null,
  creating: false,
  notice: null,
  creationError: null,
};

// Clamps a persisted or dragged bottom drawer percentage height within safe bounds.
export function clampTerminalDrawerSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_TERMINAL_DRAWER_SIZE;
  return clamp(size, MIN_TERMINAL_DRAWER_SIZE, MAX_TERMINAL_DRAWER_SIZE);
}

// Allocates the smallest free stable tab label (`<workspace>`, `<workspace> 2`, ...) without renaming existing tabs.
export function allocateNextTabLabel(
  workspaceName: string,
  existingLabels: readonly string[],
): string {
  const baseName = workspaceName.trim() || "terminal";
  const used = new Set(existingLabels);
  if (!used.has(baseName)) {
    return baseName;
  }
  let index = 2;
  while (used.has(`${baseName} ${index}`)) {
    index += 1;
  }
  return `${baseName} ${index}`;
}

// Extracts a compact shell executable basename for the terminal header strip while preserving full path in tooltips.
export function formatShellDisplayName(shellPath: string): string {
  const trimmed = shellPath.trim();
  if (!trimmed) return "shell";
  const segments = trimmed.split(/[\\/]/).filter((part) => part.length > 0);
  const last = segments[segments.length - 1] ?? trimmed;
  return last.replace(/\.exe$/i, "");
}

// Classifies a backend terminal mutation error into root-cap, global-cap, write-limit, or generic notice.
export function classifyTerminalError(error: unknown): TerminalInlineNotice {
  const message = extractErrorMessage(error) ?? "Terminal operation failed";
  if (hasCommandFailureCode(error, "terminal_execution_root_limit_reached")) {
    return { kind: "executionRootLimit", message };
  }
  if (hasCommandFailureCode(error, "terminal_global_limit_reached")) {
    return { kind: "globalLimit", message };
  }
  if (hasCommandFailureCode(error, "terminal_write_too_large")) {
    return { kind: "writeTooLarge", message };
  }
  return { kind: "error", message };
}

// Returns the execution-root terminal slice or an immutable empty default.
export function getExecutionRootTerminalState(
  byRoot: Record<string, ExecutionRootTerminalState>,
  rootKey: string | null,
): ExecutionRootTerminalState {
  if (!rootKey) return EMPTY_ROOT_TERMINAL_STATE;
  return byRoot[rootKey] ?? EMPTY_ROOT_TERMINAL_STATE;
}

// Counts active (`starting` or `running`) terminal sessions currently tracked for one execution root.
export function getActiveTerminalCountForRoot(
  byRoot: Record<string, ExecutionRootTerminalState>,
  rootKey: string | null,
): number {
  const slice = getExecutionRootTerminalState(byRoot, rootKey);
  return slice.tabs.filter(
    (tab) => tab.status === "starting" || tab.status === "running",
  ).length;
}

// Filters a split layout down to unique existing tabs and collapses to null when fewer than 2 panes remain.
export function reconcileSplitLayout(
  tabs: readonly TerminalSessionInfo[],
  splitLayout: TerminalSplitLayout | null | undefined,
): TerminalSplitLayout | null {
  if (!splitLayout) return null;
  const tabIds = new Set(tabs.map((tab) => tab.terminalId));
  const uniqueValid: string[] = [];
  for (const id of splitLayout.paneTerminalIds) {
    if (tabIds.has(id) && !uniqueValid.includes(id)) {
      uniqueValid.push(id);
    }
  }
  if (uniqueValid.length < 2) {
    return null;
  }
  return {
    orientation: splitLayout.orientation,
    paneTerminalIds: uniqueValid,
  };
}

// Resolves the ordered list of visible terminal sessions (1 in single-pane mode, 2..N in split mode).
export function getVisibleTerminalPanes(
  slice: ExecutionRootTerminalState,
): TerminalSessionInfo[] {
  const split = reconcileSplitLayout(slice.tabs, slice.splitLayout);
  if (split) {
    const byId = new Map(slice.tabs.map((tab) => [tab.terminalId, tab]));
    const panes = split.paneTerminalIds
      .map((id) => byId.get(id))
      .filter((tab): tab is TerminalSessionInfo => tab !== undefined);
    if (panes.length >= 2) {
      return panes;
    }
  }
  const active =
    slice.tabs.find((tab) => tab.terminalId === slice.activeTerminalId) ??
    slice.tabs[0] ??
    null;
  return active ? [active] : [];
}

// Reconciles an execution-root slice with the authoritative list of sessions fetched from the host.
export function reconcileSyncedSlice(
  current: ExecutionRootTerminalState,
  sessions: TerminalSessionInfo[],
): ExecutionRootTerminalState {
  const activeStillExists =
    current.activeTerminalId !== null &&
    sessions.some((s) => s.terminalId === current.activeTerminalId);
  const nextSplit = reconcileSplitLayout(sessions, current.splitLayout);
  const nextActive = activeStillExists
    ? current.activeTerminalId
    : (nextSplit?.paneTerminalIds[0] ?? sessions[0]?.terminalId ?? null);
  return {
    ...current,
    tabs: sessions,
    activeTerminalId: nextActive,
    splitLayout: nextSplit,
    creationError: sessions.length > 0 ? null : current.creationError,
  };
}

// Inserts or updates a newly created terminal session in an execution-root slice and makes it active.
export function applyCreatedTab(
  slice: ExecutionRootTerminalState,
  created: TerminalSessionInfo,
): ExecutionRootTerminalState {
  const exists = slice.tabs.some(
    (tab) => tab.terminalId === created.terminalId,
  );
  const nextTabs = exists
    ? slice.tabs.map((tab) =>
        tab.terminalId === created.terminalId ? created : tab,
      )
    : [...slice.tabs, created];
  return {
    ...slice,
    creating: false,
    tabs: nextTabs,
    activeTerminalId: created.terminalId,
    splitLayout: reconcileSplitLayout(nextTabs, slice.splitLayout),
    notice: null,
    creationError: null,
  };
}

// Inserts a newly spawned terminal session as a visible split pane in `orientation` and focuses it.
export function applySplitCreatedTab(
  slice: ExecutionRootTerminalState,
  created: TerminalSessionInfo,
  orientation: TerminalSplitOrientation,
): ExecutionRootTerminalState {
  const withTab = applyCreatedTab(slice, created);
  const existingSplit = reconcileSplitLayout(slice.tabs, slice.splitLayout);
  const basePaneIds = existingSplit
    ? existingSplit.paneTerminalIds
    : slice.activeTerminalId &&
        slice.tabs.some((tab) => tab.terminalId === slice.activeTerminalId)
      ? [slice.activeTerminalId]
      : slice.tabs[0]
        ? [slice.tabs[0].terminalId]
        : [];
  const nextPaneIds = [...basePaneIds];
  if (!nextPaneIds.includes(created.terminalId)) {
    nextPaneIds.push(created.terminalId);
  }
  return {
    ...withTab,
    splitLayout:
      nextPaneIds.length >= 2
        ? { orientation, paneTerminalIds: nextPaneIds }
        : null,
  };
}

// Selects a terminal tab, focusing its pane if visible in a split or swapping it into the focused split slot.
export function applyTabSelection(
  slice: ExecutionRootTerminalState,
  terminalId: string,
): ExecutionRootTerminalState {
  if (!slice.tabs.some((tab) => tab.terminalId === terminalId)) {
    return slice;
  }
  const split = reconcileSplitLayout(slice.tabs, slice.splitLayout);
  if (!split || split.paneTerminalIds.includes(terminalId)) {
    return {
      ...slice,
      activeTerminalId: terminalId,
      splitLayout: split,
      notice: null,
    };
  }
  const replaceIdx = Math.max(
    0,
    split.paneTerminalIds.indexOf(slice.activeTerminalId ?? ""),
  );
  const nextPaneIds = [...split.paneTerminalIds];
  nextPaneIds[replaceIdx] = terminalId;
  return {
    ...slice,
    activeTerminalId: terminalId,
    splitLayout: {
      orientation: split.orientation,
      paneTerminalIds: nextPaneIds,
    },
    notice: null,
  };
}

// Records a create failure cleanly for both 0-tab roots (full error + Retry) and multi-tab roots (retryable notice).
export function applyCreateFailure(
  slice: ExecutionRootTerminalState,
  classified: TerminalInlineNotice,
): ExecutionRootTerminalState {
  if (slice.tabs.length === 0 && classified.kind === "error") {
    return {
      ...slice,
      creating: false,
      creationError: classified.message,
      notice: null,
    };
  }
  return {
    ...slice,
    creating: false,
    notice:
      classified.kind === "error"
        ? { ...classified, retryable: true }
        : classified,
  };
}

// Removes a closed tab, shrinks or collapses split panes cleanly, and chooses the nearest remaining active tab.
export function computeClosedTabTransition(
  current: ExecutionRootTerminalState,
  terminalId: string,
): {
  nextSlice: ExecutionRootTerminalState;
  shouldCollapseDrawer: boolean;
} | null {
  const closedIndex = current.tabs.findIndex(
    (tab) => tab.terminalId === terminalId,
  );
  if (closedIndex === -1) return null;
  const remaining = current.tabs.filter((tab) => tab.terminalId !== terminalId);
  const remainingPaneIds = (current.splitLayout?.paneTerminalIds ?? []).filter(
    (id) => id !== terminalId && remaining.some((tab) => tab.terminalId === id),
  );
  const nextSplit: TerminalSplitLayout | null =
    current.splitLayout && remainingPaneIds.length >= 2
      ? {
          orientation: current.splitLayout.orientation,
          paneTerminalIds: remainingPaneIds,
        }
      : null;

  let nextActive = current.activeTerminalId;
  if (current.activeTerminalId === terminalId) {
    const prevPaneIndex = (current.splitLayout?.paneTerminalIds ?? []).indexOf(
      terminalId,
    );
    if (prevPaneIndex >= 0 && remainingPaneIds.length > 0) {
      nextActive =
        remainingPaneIds[
          Math.min(prevPaneIndex, remainingPaneIds.length - 1)
        ] ?? null;
    } else {
      nextActive = remaining[Math.max(0, closedIndex - 1)]?.terminalId ?? null;
    }
  }

  return {
    shouldCollapseDrawer: remaining.length === 0,
    nextSlice: {
      ...current,
      tabs: remaining,
      activeTerminalId: nextActive,
      splitLayout: nextSplit,
      notice: null,
    },
  };
}

// Returns whether an execution-root slice has no tabs and no active creation or error banner.
export function isSliceEmptyAndIdle(
  slice: ExecutionRootTerminalState,
): boolean {
  return (
    !slice.creating &&
    slice.notice === null &&
    slice.creationError === null &&
    slice.tabs.length === 0
  );
}

// Returns whether a background root holds no live/starting tabs and no active creation/error state.
export function isInactiveExitedSlice(
  slice: ExecutionRootTerminalState,
): boolean {
  return (
    !slice.creating &&
    slice.notice === null &&
    slice.creationError === null &&
    (slice.tabs.length === 0 || slice.tabs.every((t) => t.status === "exited"))
  );
}

// Reconciles `byRoot` after syncing `activeRootKey`, sweeping empty or exited inactive background slices.
export function reconcileByRootAfterSync(
  prevByRoot: Record<string, ExecutionRootTerminalState>,
  activeRootKey: string,
  nextActiveSlice: ExecutionRootTerminalState,
): Record<string, ExecutionRootTerminalState> {
  const nextByRoot: Record<string, ExecutionRootTerminalState> = {};
  for (const [key, slice] of Object.entries(prevByRoot)) {
    if (key === activeRootKey) continue;
    if (!isInactiveExitedSlice(slice)) {
      nextByRoot[key] = slice;
    }
  }
  if (!isSliceEmptyAndIdle(nextActiveSlice)) {
    nextByRoot[activeRootKey] = nextActiveSlice;
  }
  return nextByRoot;
}

// Removes all matching execution-root slices from `byRoot`.
export function omitRootsMatching(
  prevByRoot: Record<string, ExecutionRootTerminalState>,
  predicate: (key: string) => boolean,
): Record<string, ExecutionRootTerminalState> | null {
  let changed = false;
  const nextByRoot: Record<string, ExecutionRootTerminalState> = {};
  for (const [key, slice] of Object.entries(prevByRoot)) {
    if (predicate(key)) {
      changed = true;
    } else {
      nextByRoot[key] = slice;
    }
  }
  return changed ? nextByRoot : null;
}
