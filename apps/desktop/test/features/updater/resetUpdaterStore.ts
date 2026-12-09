/**
 * Test-only state reset helper for the desktop updater Zustand store.
 * Keeps test-isolation helpers inside `apps/desktop/test/` instead of production `ui/` trees.
 */
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/updater/updaterStore";

// Resets updater store singleton state between unit tests.
export function resetUpdaterStoreForTesting(): void {
  useUpdaterStore.setState({
    hydrated: false,
    state: createInitialUpdateState(),
    dialogOpen: false,
    actionPending: false,
    savingUnsaved: false,
    pendingInstallConfirmation: null,
  });
}
