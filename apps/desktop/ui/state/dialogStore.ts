/**
 * Dedicated Zustand store owning shell-level modal dialog open flags and the unified
 * blocking-modal scope set used by the shortcut system.
 * Mounted dialog overlays register into `activeModalScopes` via `<OverlayModalScope />` (`useModalScope`),
 * eliminating DOM sniffing and global mutable predicate callback registries.
 */

import type { BuiltinProvider, SetupTerminalAction } from "@pamu/contracts";
import { useEffect, useId } from "react";
import { create } from "zustand";

export interface DialogStoreState {
  commandPaletteOpen: boolean;
  aboutOpen: boolean;
  diagnosticBundleOpen: boolean;
  activeModalScopes: ReadonlySet<string>;
  activeFloatingOverlays: ReadonlyMap<string, HTMLElement | null>;
  setCommandPaletteOpen: (open: boolean) => void;
  setAboutOpen: (open: boolean) => void;
  setDiagnosticBundleOpen: (open: boolean) => void;
  enterModalScope: (scopeId: string) => void;
  leaveModalScope: (scopeId: string) => void;
  setModalScope: (scopeId: string, open: boolean) => void;
  enterFloatingOverlay: (scopeId: string, element?: HTMLElement | null) => void;
  leaveFloatingOverlay: (scopeId: string) => void;
}

// Reusable Zustand selector checking whether any blocking modal dialog is currently open.
export function selectIsBlockingModalOpen(state: DialogStoreState): boolean {
  return (
    state.commandPaletteOpen ||
    state.aboutOpen ||
    state.diagnosticBundleOpen ||
    state.activeModalScopes.size > 0
  );
}

// Single authoritative check returning whether any blocking modal dialog is currently open across the app.
export function isBlockingModalOpen(): boolean {
  return selectIsBlockingModalOpen(useDialogStore.getState());
}

// Zustand store tracking shell modal visibility and active modal scopes across all features.
export const useDialogStore = create<DialogStoreState>((set) => ({
  commandPaletteOpen: false,
  aboutOpen: false,
  diagnosticBundleOpen: false,
  activeModalScopes: new Set<string>(),
  activeFloatingOverlays: new Map<string, HTMLElement | null>(),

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

  // Tracks one open floating overlay element so native child WebViews yield only when overlapped.
  enterFloatingOverlay: (scopeId, element = null) =>
    set((state) => {
      if (
        state.activeFloatingOverlays.has(scopeId) &&
        state.activeFloatingOverlays.get(scopeId) === element
      ) {
        return state;
      }
      const next = new Map(state.activeFloatingOverlays);
      next.set(scopeId, element);
      return { activeFloatingOverlays: next };
    }),

  // Releases a floating overlay token when it closes or unmounts.
  leaveFloatingOverlay: (scopeId) =>
    set((state) => {
      if (!state.activeFloatingOverlays.has(scopeId)) return state;
      const next = new Map(state.activeFloatingOverlays);
      next.delete(scopeId);
      return { activeFloatingOverlays: next };
    }),
}));

// Registers a modal scope token on `useDialogStore` and returns its idempotent cleanup disposer.
export function activateModalScope(scopeId: string): () => void {
  useDialogStore.getState().enterModalScope(scopeId);
  return () => {
    useDialogStore.getState().leaveModalScope(scopeId);
  };
}

// React hook synchronizing a component-owned dialog's `open` boolean with the unified modal registry using a per-instance token.
export function useModalScope(scopeId: string, open: boolean): void {
  const instanceId = useId();
  useEffect(() => {
    if (!open) return;
    return activateModalScope(`${scopeId}:${instanceId}`);
  }, [instanceId, open, scopeId]);
}

// React hook registering an open floating overlay element (popover/menu/select/hovercard) for geometric occlusion checks.
export function useFloatingOverlayScope(
  scopeId: string,
  open: boolean,
  resolveElement?: () => HTMLElement | null,
): void {
  const instanceId = useId();
  useEffect(() => {
    if (!open) return;
    const token = `${scopeId}:${instanceId}`;
    const element = resolveElement ? resolveElement() : null;
    useDialogStore.getState().enterFloatingOverlay(token, element);
    return () => {
      useDialogStore.getState().leaveFloatingOverlay(token);
    };
  }, [instanceId, open, resolveElement, scopeId]);
}

export interface SetupTerminalRequest {
  provider: BuiltinProvider;
  action: SetupTerminalAction;
  providerName: string;
  command: string;
  label?: string;
  onExitRecheck?: () => unknown;
}

interface SetupTerminalStoreState {
  request: SetupTerminalRequest | null;
  openSetupTerminal: (request: SetupTerminalRequest) => void;
  closeSetupTerminal: () => void;
}

// Shared store coordinating the workspace-free provider setup terminal modal without coupling sibling features.
export const useSetupTerminalStore = create<SetupTerminalStoreState>((set) => ({
  request: null,
  openSetupTerminal: (request) => set({ request }),
  closeSetupTerminal: () => set({ request: null }),
}));

export type AddRepositoryTab = "github" | "url" | "local";

interface AddRepositoryDialogStoreState {
  open: boolean;
  initialTab: AddRepositoryTab;
  openAddRepositoryDialog: (tab?: AddRepositoryTab) => void;
  closeAddRepositoryDialog: () => void;
}

// Shared store coordinating the Add Repository modal across shell, workspace, and onboarding without coupling sibling features.
export const useAddRepositoryStore = create<AddRepositoryDialogStoreState>(
  (set) => ({
    open: false,
    initialTab: "github",
    openAddRepositoryDialog: (tab = "github") =>
      set({ open: true, initialTab: tab }),
    closeAddRepositoryDialog: () => set({ open: false }),
  }),
);

// Opens the unified Add Repository modal on the requested tab (defaults to GitHub).
export function openAddRepositoryDialog(
  tab: AddRepositoryTab = "github",
): void {
  useAddRepositoryStore.getState().openAddRepositoryDialog(tab);
}
