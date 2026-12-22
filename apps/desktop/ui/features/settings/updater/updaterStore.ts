/** Host-synchronized update state, active-work confirmation, and verified installer handoff. */
import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  RuntimeExitSummary,
} from "@pamu/contracts";
import { create, type StoreApi } from "zustand";
import {
  checkForUpdates as checkHostForUpdates,
  downloadUpdate as downloadHostUpdate,
  getUpdateState,
  installUpdateAndRestart as installHostUpdateAndRestart,
  subscribeUpdateState,
} from "@/agent/shell";
import { extractErrorMessage } from "@/i18n";
import {
  useDialogStore,
  useDraftStore,
  useLifecycleStore,
  useWorkbenchSyncStore,
} from "@/state";
import { isUpdateDialogLocked } from "./updaterFormat";

export interface PendingUpdateInstallConfirmation {
  activeTurns: number;
  pendingApprovals: number;
  summary: RuntimeExitSummary;
}

interface UpdaterStoreState {
  hydrated: boolean;
  state: DesktopUpdateState;
  dialogOpen: boolean;
  actionPending: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  hydrate: () => Promise<DesktopUpdateState>;
  subscribe: () => Promise<() => void>;
  applyUpdateState: (next: DesktopUpdateState) => void;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdateAndRestart: (
    confirmed: boolean,
  ) => Promise<DesktopUpdateInstallOutcome>;
  setDialogOpen: (open: boolean) => void;
  clearPendingInstallConfirmation: () => void;
}

// Returns the initial updater snapshot before host hydration completes.
export function createInitialUpdateState(): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: false,
    packagingKind: "unknown",
    checkedAt: null,
    downloadProgress: null,
    messageCode: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
  };
}

type UpdaterStoreSet = StoreApi<UpdaterStoreState>["setState"];
type UpdaterStoreGet = StoreApi<UpdaterStoreState>["getState"];

// Runs a host update check while guarding against overlapping updater actions.
async function runCheckForUpdates(
  set: UpdaterStoreSet,
  get: UpdaterStoreGet,
): Promise<DesktopUpdateState> {
  if (get().actionPending) return get().state;
  set({ actionPending: true });
  try {
    const next = await checkHostForUpdates();
    get().applyUpdateState(next);
    set({ actionPending: false });
    return next;
  } catch (error) {
    const state: DesktopUpdateState = {
      ...get().state,
      status: "error",
      message: extractErrorMessage(error),
      errorContext: "check",
      canRetry: true,
    };
    set({ state, actionPending: false, pendingInstallConfirmation: null });
    return state;
  }
}

// Downloads an available update package from the native host while surfacing recoverable errors.
async function runDownloadUpdate(
  set: UpdaterStoreSet,
  get: UpdaterStoreGet,
): Promise<DesktopUpdateState> {
  if (get().actionPending) return get().state;
  set({ actionPending: true });
  try {
    const state = await downloadHostUpdate();
    set({
      hydrated: true,
      state,
      actionPending: false,
      pendingInstallConfirmation: null,
    });
    return state;
  } catch (error) {
    const previous = get().state;
    const state: DesktopUpdateState = {
      ...previous,
      status: previous.availableVersion ? "available" : "error",
      downloadProgress: null,
      message: extractErrorMessage(error),
      errorContext: "download",
      canRetry: true,
    };
    set({ state, actionPending: false });
    return state;
  }
}

// Flushes drafts, requests host installer handoff, and records active-work confirmation when needed.
async function runInstallUpdateAndRestart(
  set: UpdaterStoreSet,
  get: UpdaterStoreGet,
  confirmed: boolean,
): Promise<DesktopUpdateInstallOutcome> {
  if (get().actionPending) return { kind: "failed", state: get().state };
  set({ actionPending: true });
  try {
    await useDraftStore.getState().flushAllPendingDrafts();
    const outcome = await installHostUpdateAndRestart({ confirmed });
    if (outcome.kind === "needs_confirmation") {
      set({
        actionPending: false,
        dialogOpen: true,
        pendingInstallConfirmation: {
          activeTurns: outcome.activeTurns,
          pendingApprovals: outcome.pendingApprovals,
          summary: outcome.summary,
        },
      });
      return outcome;
    }
    if (!isUpdateDialogLocked(outcome.state.status))
      useLifecycleStore.getState().clearExitSettling();
    set({
      hydrated: true,
      state: outcome.state,
      actionPending: false,
      pendingInstallConfirmation: null,
    });
    return outcome;
  } catch (error) {
    useLifecycleStore.getState().clearExitSettling();
    const state: DesktopUpdateState = {
      ...get().state,
      message: extractErrorMessage(error),
      errorContext: "install",
      canRetry: true,
    };
    set({ state, actionPending: false, pendingInstallConfirmation: null });
    return { kind: "failed", state };
  }
}

// Delegates update checks, downloads, confirmation, and installation to the native host.
export const useUpdaterStore = create<UpdaterStoreState>((set, get) => ({
  hydrated: false,
  state: createInitialUpdateState(),
  dialogOpen: false,
  actionPending: false,
  pendingInstallConfirmation: null,
  hydrate: async () => {
    try {
      const next = await getUpdateState();
      get().applyUpdateState(next);
      return next;
    } catch {
      set({ hydrated: true });
      return get().state;
    }
  },
  subscribe: async () =>
    subscribeUpdateState((next) => get().applyUpdateState(next)),
  applyUpdateState: (next) => {
    if (
      (isUpdateDialogLocked(get().state.status) ||
        next.errorContext === "install") &&
      !isUpdateDialogLocked(next.status)
    )
      useLifecycleStore.getState().clearExitSettling();
    set((previous) => ({
      hydrated: true,
      state: next,
      pendingInstallConfirmation:
        next.status === "downloaded"
          ? previous.pendingInstallConfirmation
          : null,
    }));
  },
  checkForUpdates: () => runCheckForUpdates(set, get),
  downloadUpdate: () => runDownloadUpdate(set, get),
  installUpdateAndRestart: (confirmed) =>
    runInstallUpdateAndRestart(set, get, confirmed),
  setDialogOpen: (open) =>
    set((previous) =>
      !open && isUpdateDialogLocked(previous.state.status)
        ? previous
        : {
            dialogOpen: open,
            pendingInstallConfirmation: open
              ? previous.pendingInstallConfirmation
              : null,
          },
    ),
  clearPendingInstallConfirmation: () =>
    set({ pendingInstallConfirmation: null }),
}));

useUpdaterStore.subscribe((store) => {
  useDialogStore.getState().setModalScope("updater-dialog", store.dialogOpen);
  useWorkbenchSyncStore.getState().setHostUpdateMetadata({
    currentVersion: store.state.currentVersion || null,
    packagingKind: store.state.packagingKind,
  });
});
