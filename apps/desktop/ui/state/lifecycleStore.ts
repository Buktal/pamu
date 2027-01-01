/**
 * Authoritative desktop exit prompt, settlement state, and bounded startup recovery acknowledgements.
 * Lives in `ui/state/` so shell, threads, and updater share lifecycle state without cross-feature imports.
 */
import type {
  ReconciledTurn,
  RuntimeExitSummary,
  UncleanExitInfo,
} from "@pamu/contracts";
import { create } from "zustand";
import {
  ackDraftsFlushed,
  ackExitPrompt,
  cancelAppExit,
  confirmAppExit,
  dismissUncleanExit as dismissUncleanExitHost,
  getStartupRecovery,
  subscribeExitPrompt,
  subscribeExitSettling,
} from "@/agent/shell";
import { upsertLruRecord } from "@/lib/utils";
import { useDraftStore } from "./draft/draftStore";
import { appToast } from "./toast";

export const MAX_DISMISSED_RECOVERY_IDS = 200;
export const MAX_DISMISSED_PROVIDER_NOTICE_KEYS = 256;
export const MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS = 256;
export const MAX_PENDING_WORKTREE_SETUPS = 64;
export const MAX_ELEVATED_TOP_ALERT_THREADS = 128;

export interface PendingWorktreeSetup {
  threadId: string;
  workspaceId: string;
  workspaceName: string;
  worktreePath: string;
  command: string;
}

// Builds a scoped storage key for one thread's dismissed runtime provider notice.
export function providerNoticeDismissKey(
  threadId: string,
  noticeKey: string,
): string {
  return `${threadId}\0${noticeKey}`;
}

// Appends one key to a bounded dismissal set via `upsertLruRecord`, evicting the oldest entry once `limit` is exceeded.
function recordBoundedDismissal(
  order: readonly string[],
  entries: Record<string, true>,
  key: string,
  limit: number,
): { order: string[]; entries: Record<string, true> } | null {
  if (entries[key]) return null;
  const next = upsertLruRecord(entries, order, key, true, key, limit);
  return { order: next.order, entries: next.record };
}

interface LifecycleStoreState {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  reconciledTurns: ReconciledTurn[];
  uncleanExit: UncleanExitInfo | null;
  uncleanExitDismissed: boolean;
  dismissedUncleanRunId: string | null;
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  dismissedProviderNoticeOrder: string[];
  dismissedProviderNoticeKeys: Record<string, true>;
  dismissedImportedOriginOrder: string[];
  dismissedImportedOriginThreadIds: Record<string, true>;
  pendingWorktreeSetupOrder: string[];
  pendingWorktreeSetupByThreadId: Record<string, PendingWorktreeSetup>;
  elevatedTopAlertOrder: string[];
  elevatedTopAlertThreadIds: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  subscribe: () => Promise<() => void>;
  openExitPrompt: (summary: RuntimeExitSummary) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: () => Promise<void>;
  confirmExit: () => Promise<void>;
  dismissUncleanExit: () => void;
  dismissRecoveryTurn: (turnId: string) => void;
  dismissProviderNotice: (threadId: string, noticeKey: string) => void;
  dismissImportedOrigin: (threadId: string) => void;
  setPendingWorktreeSetup: (setup: PendingWorktreeSetup) => void;
  clearPendingWorktreeSetup: (threadId: string) => void;
  setThreadTopAlertElevated: (threadId: string, elevated: boolean) => void;
}

// Subscribes to host exit-prompt and exit-settling events, cleaning up partial listeners on failure.
async function subscribeLifecycleEvents(
  get: () => LifecycleStoreState,
): Promise<() => void> {
  let active = true;
  const results = await Promise.allSettled([
    subscribeExitPrompt((summary) => {
      if (active) get().openExitPrompt(summary);
    }),
    subscribeExitSettling(() => {
      if (active) get().markExitSettling();
    }),
  ]);
  const unlisteners: Array<() => void> = [];
  let firstError: unknown = null;
  let failed = false;
  for (const result of results) {
    if (result.status === "fulfilled") {
      unlisteners.push(result.value);
    } else if (!failed) {
      failed = true;
      firstError = result.reason;
    }
  }
  if (failed) {
    active = false;
    for (const dispose of unlisteners) dispose();
    throw firstError;
  }
  return () => {
    active = false;
    for (const dispose of unlisteners) dispose();
  };
}

let settingsRecoveryNotified = false;

// Displays the startup tolerant settings recovery toast at most once per renderer session.
function notifySettingsRecoveryOnce(
  settingsRecovery: Awaited<
    ReturnType<typeof getStartupRecovery>
  >["settingsRecovery"],
) {
  if (!settingsRecovery || settingsRecoveryNotified) return;
  settingsRecoveryNotified = true;
  const noticeKey =
    settingsRecovery.kind === "quarantined"
      ? "errors.settingsRecoveredQuarantined"
      : "errors.settingsRecoveredPartial";
  appToast.infoKey(noticeKey, { timeout: 8_000 });
}

// Pure state-transition helpers for bounded lifecycle maps so the store creator stays compact.
function applyDismissRecoveryTurn(
  state: LifecycleStoreState,
  turnId: string,
): Partial<LifecycleStoreState> | LifecycleStoreState {
  const next = recordBoundedDismissal(
    state.dismissedRecoveryOrder,
    state.dismissedRecoveryTurnIds,
    turnId,
    MAX_DISMISSED_RECOVERY_IDS,
  );
  if (!next) return state;
  return {
    dismissedRecoveryOrder: next.order,
    dismissedRecoveryTurnIds: next.entries,
  };
}

function applyDismissProviderNotice(
  state: LifecycleStoreState,
  threadId: string,
  noticeKey: string,
): Partial<LifecycleStoreState> | LifecycleStoreState {
  const next = recordBoundedDismissal(
    state.dismissedProviderNoticeOrder,
    state.dismissedProviderNoticeKeys,
    providerNoticeDismissKey(threadId, noticeKey),
    MAX_DISMISSED_PROVIDER_NOTICE_KEYS,
  );
  if (!next) return state;
  return {
    dismissedProviderNoticeOrder: next.order,
    dismissedProviderNoticeKeys: next.entries,
  };
}

function applyDismissImportedOrigin(
  state: LifecycleStoreState,
  threadId: string,
): Partial<LifecycleStoreState> | LifecycleStoreState {
  const next = recordBoundedDismissal(
    state.dismissedImportedOriginOrder,
    state.dismissedImportedOriginThreadIds,
    threadId,
    MAX_DISMISSED_IMPORTED_ORIGIN_THREAD_IDS,
  );
  if (!next) return state;
  return {
    dismissedImportedOriginOrder: next.order,
    dismissedImportedOriginThreadIds: next.entries,
  };
}

function applySetPendingWorktreeSetup(
  state: LifecycleStoreState,
  setup: PendingWorktreeSetup,
): Partial<LifecycleStoreState> {
  const next = upsertLruRecord(
    state.pendingWorktreeSetupByThreadId,
    state.pendingWorktreeSetupOrder,
    setup.threadId,
    setup,
    setup.threadId,
    MAX_PENDING_WORKTREE_SETUPS,
  );
  return {
    pendingWorktreeSetupOrder: next.order,
    pendingWorktreeSetupByThreadId: next.record,
  };
}

function applyClearPendingWorktreeSetup(
  state: LifecycleStoreState,
  threadId: string,
): Partial<LifecycleStoreState> | LifecycleStoreState {
  if (!(threadId in state.pendingWorktreeSetupByThreadId)) return state;
  const nextByThread = { ...state.pendingWorktreeSetupByThreadId };
  delete nextByThread[threadId];
  return {
    pendingWorktreeSetupByThreadId: nextByThread,
    pendingWorktreeSetupOrder: state.pendingWorktreeSetupOrder.filter(
      (id) => id !== threadId,
    ),
  };
}

function applySetThreadTopAlertElevated(
  state: LifecycleStoreState,
  threadId: string,
  elevated: boolean,
): Partial<LifecycleStoreState> | LifecycleStoreState {
  const currentlyElevated = Boolean(state.elevatedTopAlertThreadIds[threadId]);
  if (currentlyElevated === elevated) return state;
  if (!elevated) {
    const nextEntries = { ...state.elevatedTopAlertThreadIds };
    delete nextEntries[threadId];
    return {
      elevatedTopAlertThreadIds: nextEntries,
      elevatedTopAlertOrder: state.elevatedTopAlertOrder.filter(
        (id) => id !== threadId,
      ),
    };
  }
  const next = upsertLruRecord(
    state.elevatedTopAlertThreadIds,
    state.elevatedTopAlertOrder,
    threadId,
    true,
    threadId,
    MAX_ELEVATED_TOP_ALERT_THREADS,
  );
  return {
    elevatedTopAlertOrder: next.order,
    elevatedTopAlertThreadIds: next.record,
  };
}

export const useLifecycleStore = create<LifecycleStoreState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
  reconciledTurns: [],
  uncleanExit: null,
  uncleanExitDismissed: false,
  dismissedUncleanRunId: null,
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},
  dismissedProviderNoticeOrder: [],
  dismissedProviderNoticeKeys: {},
  dismissedImportedOriginOrder: [],
  dismissedImportedOriginThreadIds: {},
  pendingWorktreeSetupOrder: [],
  pendingWorktreeSetupByThreadId: {},
  elevatedTopAlertOrder: [],
  elevatedTopAlertThreadIds: {},
  loadStartupRecovery: async () => {
    try {
      const recovery = await getStartupRecovery();
      const dismissedRunId = get().dismissedUncleanRunId;
      set({
        reconciledTurns: recovery.reconciledTurns,
        uncleanExit: recovery.uncleanExit,
        uncleanExitDismissed:
          recovery.uncleanExit !== null &&
          recovery.uncleanExit.previousRunId === dismissedRunId,
      });
      notifySettingsRecoveryOnce(recovery.settingsRecovery);
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
    }
  },
  subscribe: () => subscribeLifecycleEvents(get),
  openExitPrompt: (exitPrompt) => {
    void useDraftStore.getState().flushAllPendingDrafts();
    set({ exitPrompt, exitSettling: exitPrompt.shuttingDown });
    void ackExitPrompt().catch(() => {});
  },
  markExitSettling: () => {
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    }));
    void useDraftStore
      .getState()
      .flushAllPendingDrafts()
      .catch(() => {})
      .finally(() => {
        void ackDraftsFlushed().catch(() => {});
      });
  },
  clearExitSettling: () =>
    set((state) => ({
      exitSettling: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: false }
        : null,
    })),
  cancelExit: async () => {
    if (get().exitSettling) return;
    try {
      await cancelAppExit();
      set({ exitPrompt: null });
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
  },
  confirmExit: async () => {
    if (get().exitSettling) return;
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    }));
    try {
      await useDraftStore.getState().flushAllPendingDrafts();
      await confirmAppExit();
    } catch (error) {
      get().clearExitSettling();
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
  },
  dismissUncleanExit: () => {
    const previousRunId = get().uncleanExit?.previousRunId ?? null;
    set({
      uncleanExitDismissed: true,
      dismissedUncleanRunId: previousRunId,
    });
    Promise.resolve()
      .then(() => dismissUncleanExitHost())
      .catch(() => {});
  },
  dismissRecoveryTurn: (turnId) =>
    set((state) => applyDismissRecoveryTurn(state, turnId)),
  dismissProviderNotice: (threadId, noticeKey) =>
    set((state) => applyDismissProviderNotice(state, threadId, noticeKey)),
  dismissImportedOrigin: (threadId) =>
    set((state) => applyDismissImportedOrigin(state, threadId)),
  setPendingWorktreeSetup: (setup) =>
    set((state) => applySetPendingWorktreeSetup(state, setup)),
  clearPendingWorktreeSetup: (threadId) =>
    set((state) => applyClearPendingWorktreeSetup(state, threadId)),
  setThreadTopAlertElevated: (threadId, elevated) =>
    set((state) => applySetThreadTopAlertElevated(state, threadId, elevated)),
}));
