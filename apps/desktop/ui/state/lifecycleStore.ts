/**
 * Authoritative desktop exit prompt, settlement state, and bounded startup recovery acknowledgements.
 * Lives in `ui/state/` so shell, threads, and updater share lifecycle state without cross-feature imports.
 */
import type {
  ExitPromptPayload,
  ReconciledTurn,
  RuntimeExitSummary,
  StartupVaultError,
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
  subscribeExitPromptDismissed,
  subscribeExitSettling,
} from "@/agent/shell";
import { upsertLruRecord } from "@/lib/utils";
import { useDraftStore } from "./draft/draftStore";
import { appToast } from "./toast";

export const MAX_DISMISSED_RECOVERY_IDS = 200;
export const MAX_DISMISSED_PROVIDER_NOTICE_KEYS = 256;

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
  exitPromptId: number | null;
  dismissedExitPromptId: number;
  exitSettling: boolean;
  reconciledTurns: ReconciledTurn[];
  uncleanExit: UncleanExitInfo | null;
  uncleanExitDismissed: boolean;
  dismissedUncleanRunId: string | null;
  vaultError: StartupVaultError | null;
  vaultErrorDismissedId: string | null;
  retryingVaultRecovery: boolean;
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  dismissedProviderNoticeOrder: string[];
  dismissedProviderNoticeKeys: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  retryVaultRecovery: () => Promise<void>;
  refreshVaultRecoveryIfNeeded: () => Promise<void>;
  clearVaultError: () => void;
  dismissVaultError: () => void;
  subscribe: () => Promise<() => void>;
  openExitPrompt: (payload: ExitPromptPayload) => void;
  dismissExitPrompt: (promptId: number) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: () => Promise<void>;
  confirmExit: () => Promise<void>;
  dismissUncleanExit: () => void;
  dismissRecoveryTurn: (turnId: string) => void;
  dismissProviderNotice: (threadId: string, noticeKey: string) => void;
}

// Subscribes to host exit-prompt, dismissal, and exit-settling events, cleaning up partial listeners on failure.
async function subscribeLifecycleEvents(
  get: () => LifecycleStoreState,
): Promise<() => void> {
  let active = true;
  const results = await Promise.allSettled([
    subscribeExitPrompt((payload) => {
      if (active) get().openExitPrompt(payload);
    }),
    subscribeExitPromptDismissed((payload) => {
      if (active) get().dismissExitPrompt(payload.promptId);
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

type LifecycleStoreSetter = (
  partial:
    | Partial<LifecycleStoreState>
    | ((state: LifecycleStoreState) => Partial<LifecycleStoreState>),
) => void;

// Opens one monotonic exit prompt when it has not already been dismissed or superseded.
function openExitPromptState(
  set: LifecycleStoreSetter,
  get: () => LifecycleStoreState,
  payload: ExitPromptPayload,
) {
  const state = get();
  if (
    payload.promptId <= state.dismissedExitPromptId ||
    (state.exitPromptId !== null && payload.promptId < state.exitPromptId)
  ) {
    return;
  }
  void useDraftStore.getState().flushAllPendingDrafts();
  set({
    exitPrompt: payload.summary,
    exitPromptId: payload.promptId,
    exitSettling: payload.summary.shuttingDown,
  });
  void ackExitPrompt(payload.promptId).catch(() => {});
}

// Records a dismissed exit prompt watermark and clears any matching or older active prompt.
function dismissExitPromptState(
  state: LifecycleStoreState,
  promptId: number,
): Partial<LifecycleStoreState> {
  const nextDismissed = Math.max(state.dismissedExitPromptId, promptId);
  if (state.exitPromptId !== null && state.exitPromptId <= nextDismissed) {
    return {
      dismissedExitPromptId: nextDismissed,
      exitPrompt: null,
      exitPromptId: null,
      exitSettling: false,
    };
  }
  return { dismissedExitPromptId: nextDismissed };
}

// Cancels the currently visible exit prompt via host IPC and advances the dismissal watermark.
async function cancelExitAction(
  set: LifecycleStoreSetter,
  get: () => LifecycleStoreState,
) {
  if (get().exitSettling) return;
  const promptId = get().exitPromptId;
  if (promptId === null) {
    set({ exitPrompt: null });
    return;
  }
  try {
    await cancelAppExit(promptId);
    set((state) => ({
      exitPrompt: null,
      exitPromptId: null,
      dismissedExitPromptId: Math.max(state.dismissedExitPromptId, promptId),
    }));
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
  }
}

// Flushes drafts and confirms the active exit prompt with the desktop host.
async function confirmExitAction(
  set: LifecycleStoreSetter,
  get: () => LifecycleStoreState,
) {
  if (get().exitSettling) return;
  const promptId = get().exitPromptId;
  if (promptId === null) return;
  set((state) => ({
    exitSettling: true,
    exitPrompt: state.exitPrompt
      ? { ...state.exitPrompt, shuttingDown: true }
      : null,
  }));
  try {
    await useDraftStore.getState().flushAllPendingDrafts();
    await confirmAppExit(promptId);
  } catch (error) {
    get().clearExitSettling();
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
  }
}

// Fetches startup recovery metadata (reconciled turns, unclean exit, settings recovery, vault error).
async function loadStartupRecoveryAction(
  set: LifecycleStoreSetter,
  get: () => LifecycleStoreState,
) {
  try {
    const recovery = await getStartupRecovery();
    const dismissedRunId = get().dismissedUncleanRunId;
    const dismissedVaultId = get().vaultErrorDismissedId;
    const nextVaultError = recovery.vaultError ?? null;
    set({
      reconciledTurns: recovery.reconciledTurns,
      uncleanExit: recovery.uncleanExit,
      uncleanExitDismissed:
        recovery.uncleanExit !== null &&
        recovery.uncleanExit.previousRunId === dismissedRunId,
      vaultError: nextVaultError,
      vaultErrorDismissedId:
        nextVaultError !== null && nextVaultError.errorId === dismissedVaultId
          ? dismissedVaultId
          : null,
    });
    notifySettingsRecoveryOnce(recovery.settingsRecovery);
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
  }
}

export const useLifecycleStore = create<LifecycleStoreState>((set, get) => ({
  exitPrompt: null,
  exitPromptId: null,
  dismissedExitPromptId: 0,
  exitSettling: false,
  reconciledTurns: [],
  uncleanExit: null,
  uncleanExitDismissed: false,
  dismissedUncleanRunId: null,
  vaultError: null,
  vaultErrorDismissedId: null,
  retryingVaultRecovery: false,
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},
  dismissedProviderNoticeOrder: [],
  dismissedProviderNoticeKeys: {},
  loadStartupRecovery: () => loadStartupRecoveryAction(set, get),
  retryVaultRecovery: async () => {
    if (get().retryingVaultRecovery) return;
    set({ retryingVaultRecovery: true, vaultErrorDismissedId: null });
    try {
      await get().loadStartupRecovery();
    } finally {
      set({ retryingVaultRecovery: false });
    }
  },
  refreshVaultRecoveryIfNeeded: async () => {
    if (get().vaultError === null) return;
    await get().loadStartupRecovery();
  },
  clearVaultError: () => {
    set({ vaultError: null, vaultErrorDismissedId: null });
  },
  dismissVaultError: () => {
    const errorId = get().vaultError?.errorId ?? null;
    set({ vaultErrorDismissedId: errorId });
  },
  subscribe: () => subscribeLifecycleEvents(get),
  openExitPrompt: (payload) => openExitPromptState(set, get, payload),
  dismissExitPrompt: (promptId) =>
    set((state) => dismissExitPromptState(state, promptId)),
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
  cancelExit: () => cancelExitAction(set, get),
  confirmExit: () => confirmExitAction(set, get),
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
    set((state) => {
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
    }),
  dismissProviderNotice: (threadId, noticeKey) =>
    set((state) => {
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
    }),
}));
