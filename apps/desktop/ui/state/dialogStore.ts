/**
 * Dedicated Zustand store owning shell-level modal dialog open flags and the unified
 * blocking-modal scope registry used by the shortcut system (eliminating DOM `data-slot` sniffing
 * and scattered multi-store modal checks).
 */

import { useEffect, useId } from "react";
import { create } from "zustand";

export interface DialogStoreState {
  searchDialogOpen: boolean;
  aboutOpen: boolean;
  diagnosticBundleOpen: boolean;
  activeModalScopes: ReadonlySet<string>;
  setSearchDialogOpen: (open: boolean) => void;
  setAboutOpen: (open: boolean) => void;
  setDiagnosticBundleOpen: (open: boolean) => void;
  enterModalScope: (scopeId: string) => void;
  leaveModalScope: (scopeId: string) => void;
  reset: () => void;
}

const modalPredicates = new Map<string, () => boolean>();

// Registers an external store-driven modal predicate so headless tests and shortcuts observe it uniformly.
export function registerModalPredicate(
  id: string,
  predicate: () => boolean,
): () => void {
  modalPredicates.set(id, predicate);
  return () => {
    if (modalPredicates.get(id) === predicate) {
      modalPredicates.delete(id);
    }
  };
}

// Single authoritative check returning whether any blocking modal dialog is currently open across the app.
export function isBlockingModalOpen(): boolean {
  const state = useDialogStore.getState();
  if (
    state.searchDialogOpen ||
    state.aboutOpen ||
    state.diagnosticBundleOpen ||
    state.activeModalScopes.size > 0
  ) {
    return true;
  }
  for (const predicate of modalPredicates.values()) {
    if (predicate()) return true;
  }
  return false;
}

// Zustand store tracking shell modal visibility and active component-owned modal scopes.
export const useDialogStore = create<DialogStoreState>((set) => ({
  searchDialogOpen: false,
  aboutOpen: false,
  diagnosticBundleOpen: false,
  activeModalScopes: new Set<string>(),

  // Opens or closes the global workspace/thread full-text search dialog.
  setSearchDialogOpen: (searchDialogOpen) => set({ searchDialogOpen }),

  // Opens or closes the About & Diagnostics modal dialog.
  setAboutOpen: (aboutOpen) => set({ aboutOpen }),

  // Opens or closes the pre-export Diagnostic Bundle preview modal dialog.
  setDiagnosticBundleOpen: (diagnosticBundleOpen) =>
    set({ diagnosticBundleOpen }),

  // Marks one component-owned modal dialog as open so scoped shortcuts yield cleanly.
  enterModalScope: (scopeId) =>
    set((state) => {
      if (state.activeModalScopes.has(scopeId)) return state;
      const next = new Set(state.activeModalScopes);
      next.add(scopeId);
      return { activeModalScopes: next };
    }),

  // Releases a component-owned modal scope when the dialog closes or unmounts.
  leaveModalScope: (scopeId) =>
    set((state) => {
      if (!state.activeModalScopes.has(scopeId)) return state;
      const next = new Set(state.activeModalScopes);
      next.delete(scopeId);
      return { activeModalScopes: next };
    }),

  // Resets shell dialog flags and transient modal scopes cleanly (primarily for tests).
  reset: () =>
    set({
      searchDialogOpen: false,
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
