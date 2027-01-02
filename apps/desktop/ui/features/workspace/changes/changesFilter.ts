// Pure test-file path matching and persisted Workspace Changes filter preferences.
// Matches `*.test.*`, `*.spec.*`, `*_test.*`, `tests.rs`, `__tests__`, `test`, and `tests`
// directories consistently across working-tree and Branch vs Base diffs.
import { z } from "zod";
import { create } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import { normalizeRelativePath } from "@/lib/executionRoot";

export const CHANGES_PREFS_STORAGE_KEY = "pamu.workspaceChangesPrefs.v1";

const TEST_DIRECTORY_SEGMENTS = new Set(["__tests__", "test", "tests"]);
const TEST_FILE_NAME_PATTERN =
  /(?:^.+\.test\..+$)|(?:^.+\.spec\..+$)|(?:^.+_test\..+$)|(?:^tests\.rs$)/;

const PersistedChangesPrefsSchema = z.object({
  hideTestFiles: z.boolean(),
});

export interface WorkspaceChangesPrefsState {
  hideTestFiles: boolean;
  setHideTestFiles: (hide: boolean) => void;
  toggleHideTestFiles: () => void;
  reset: () => void;
}

// Resolves WebView or DOM test `localStorage` dynamically without throwing in non-DOM runtimes.
function readLocalStorage(): Storage | null {
  if (typeof window !== "undefined" && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== "undefined" && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

const changesPrefsStorage: StateStorage = {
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

// Returns whether a repo-relative path matches Pamu's test-file filter rule set.
export function isTestChangePath(rawPath: string): boolean {
  const normalized = normalizeRelativePath(rawPath).toLowerCase();
  if (!normalized) return false;
  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (TEST_DIRECTORY_SEGMENTS.has(segments[i] ?? "")) {
      return true;
    }
  }
  return TEST_FILE_NAME_PATTERN.test(fileName);
}

// Filters a change entry list when `hideTestFiles` is enabled and reports how many entries were hidden.
export function filterChangeEntries<T extends { path: string }>(
  entries: readonly T[],
  hideTestFiles: boolean,
): { visible: T[]; hiddenCount: number } {
  if (!hideTestFiles || entries.length === 0) {
    return { visible: [...entries], hiddenCount: 0 };
  }
  const visible: T[] = [];
  let hiddenCount = 0;
  for (const entry of entries) {
    if (isTestChangePath(entry.path)) {
      hiddenCount += 1;
    } else {
      visible.push(entry);
    }
  }
  return { visible, hiddenCount };
}

// Persisted Zustand store owning Workspace Changes filter preferences across app restarts.
export const useWorkspaceChangesPrefsStore =
  create<WorkspaceChangesPrefsState>()(
    persist(
      (set) => ({
        hideTestFiles: false,
        setHideTestFiles: (hideTestFiles) => set({ hideTestFiles }),
        toggleHideTestFiles: () =>
          set((state) => ({ hideTestFiles: !state.hideTestFiles })),
        reset: () => set({ hideTestFiles: false }),
      }),
      {
        name: CHANGES_PREFS_STORAGE_KEY,
        storage: createJSONStorage(() => changesPrefsStorage),
        partialize: (state) => ({ hideTestFiles: state.hideTestFiles }),
        merge: (persisted, current) => {
          const parsed = PersistedChangesPrefsSchema.safeParse(persisted);
          if (!parsed.success) return current;
          return { ...current, hideTestFiles: parsed.data.hideTestFiles };
        },
      },
    ),
  );
