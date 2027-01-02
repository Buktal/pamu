/**
 * Safe WebView/DOM `localStorage` adapter implementing Zustand's `StateStorage`.
 * Resolves `localStorage` dynamically at access time so non-DOM runtimes and tests
 * that swap `globalThis.localStorage` degrade cleanly without throwing on quota errors.
 */
import type { StateStorage } from "zustand/middleware";

// Resolves browser `localStorage` dynamically when running in a WebView or DOM test environment.
function readLocalStorage(): Storage | null {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

// Zustand `StateStorage` wrapper that guards unavailable or quota-exceeded `localStorage`.
export const safeLocalStorage: StateStorage = {
  getItem: (name) => readLocalStorage()?.getItem(name) ?? null,
  setItem: (name, value) => {
    try {
      readLocalStorage()?.setItem(name, value);
    } catch {
      // Keep in-memory state functional if storage quota is exceeded or unavailable.
    }
  },
  removeItem: (name) => {
    try {
      readLocalStorage()?.removeItem(name);
    } catch {
      // Ignore unavailable storage during cleanup.
    }
  },
};
