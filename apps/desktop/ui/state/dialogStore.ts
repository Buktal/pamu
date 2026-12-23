/**
 * Dedicated Zustand store owning shell-level modal dialog open flags and the unified
 * blocking-modal scope set used by the shortcut system.
 * Mounted dialog overlays register into `activeModalScopes` via `<OverlayModalScope />` (`useModalScope`),
 * eliminating DOM sniffing and global mutable predicate callback registries.
 */

import { useEffect, useId } from "react";
import { create } from "zustand";

export interface DialogStoreState {
  commandPaletteOpen: boolean;
  aboutOpen: boolean;
  diagnosticBundleOpen: boolean;
  activeModalScopes: ReadonlySet<string>;
  setCommandPaletteOpen: (open: boolean) => void;
  setAboutOpen: (open: boolean) => void;
  setDiagnosticBundleOpen: (open: boolean) => void;
  enterModalScope: (scopeId: string) => void;
  leaveModalScope: (scopeId: string) => void;
  setModalScope: (scopeId: string, open: boolean) => void;
  reset: () => void;
}

// Single authoritative check returning whether any blocking modal dialog is currently open across the app.
export function isBlockingModalOpen(): boolean {
  const state = useDialogStore.getState();
  return (
    state.commandPaletteOpen ||
    state.aboutOpen ||
    state.diagnosticBundleOpen ||
    state.activeModalScopes.size > 0
  );
}

// Zustand store tracking shell modal visibility and active modal scopes across all features.
export const useDialogStore = create<DialogStoreState>((set) => ({
  commandPaletteOpen: false,
  aboutOpen: false,
  diagnosticBundleOpen: false,
  activeModalScopes: new Set<string>(),

  // Opens or closes the global Mod+K command palette and thread/file search dialog.
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),

  // Opens or closes the About & Diagnostics modal dialog.
  setAboutOpen: (aboutOpen) => set({ aboutOpen }),

  // Opens or closes the pre-export Diagnostic Bundle preview modal dialog.
  setDiagnosticBundleOpen: (diagnosticBundleOpen) =>
    set({ diagnosticBundleOpen }),

  // Marks one modal dialog scope as open so scoped shortcuts yield cleanly.
  enterModalScope: (scopeId) =>
    set((state) => {
      if (state.activeModalScopes.has(scopeId)) return state;
      const next = new Set(state.activeModalScopes);
      next.add(scopeId);
      return { activeModalScopes: next };
    }),

  // Releases a modal scope when its dialog closes or unmounts.
  leaveModalScope: (scopeId) =>
    set((state) => {
      if (!state.activeModalScopes.has(scopeId)) return state;
      const next = new Set(state.activeModalScopes);
      next.delete(scopeId);
      return { activeModalScopes: next };
    }),

  // Synchronizes a named modal scope's open boolean idempotently.
  setModalScope: (scopeId, open) =>
    set((state) => {
      const hasScope = state.activeModalScopes.has(scopeId);
      if (open === hasScope) return state;
      const next = new Set(state.activeModalScopes);
      if (open) {
        next.add(scopeId);
      } else {
        next.delete(scopeId);
      }
      return { activeModalScopes: next };
    }),

  // Resets shell dialog flags and transient modal scopes cleanly (primarily for tests).
  reset: () =>
    set({
      commandPaletteOpen: false,
      aboutOpen: false,
      diagnosticBundleOpen: false,
      activeModalScopes: new Set<string>(),
    }),
}));

// React hook synchronizing a component-owned dialog's `open` boolean with the unified modal registry using a per-instance token.
export function useModalScope(scopeId: string, open: boolean): void {
  const instanceId = useId();
  useEffect(() => {
    if (!open) return;
    const token = `${scopeId}:${instanceId}`;
    useDialogStore.getState().enterModalScope(token);
    return () => {
      useDialogStore.getState().leaveModalScope(token);
    };
  }, [instanceId, open, scopeId]);
}
