/**
 * Boundary validation and controller state model for Settings -> General default terminal shell.
 * Mirrors Rust `core/src/terminal/shell.rs::normalize_terminal_shell_input` and `MAX_TERMINAL_SHELL_CHARS`.
 */
import {
  MAX_TERMINAL_SHELL_CHARS,
  type TerminalShellInfo,
} from "@pamu/contracts";
import { normalizePathInput } from "@/agent/shell";

export type TerminalShellValidationErrorReason = "controlChars" | "tooLong";

export type TerminalShellErrorKey =
  | "settings.general.terminalShell.errorControlChars"
  | "settings.general.terminalShell.errorTooLong"
  | "settings.general.terminalShell.errorSaveFailed";

export type TerminalShellValidationResult =
  | {
      ok: true;
      value: string | null;
    }
  | {
      ok: false;
      reason: TerminalShellValidationErrorReason;
      errorKey:
        | "settings.general.terminalShell.errorControlChars"
        | "settings.general.terminalShell.errorTooLong";
    };

export interface TerminalShellSettingState {
  draft: string;
  savedShell: string | null;
  isDirty: boolean;
  saving: boolean;
  picking: boolean;
  loadingInfo: boolean;
  shellInfo: TerminalShellInfo | null;
  errorKey: TerminalShellErrorKey | null;
  savedNotice: boolean;
}

export interface TerminalShellSettingDeps {
  getSavedShell: () => string | null;
  saveShell: (shell: string | null) => Promise<boolean>;
  getTerminalShellInfo: () => Promise<TerminalShellInfo>;
  pickTerminalShell: () => Promise<string | null>;
}

export interface TerminalShellSettingController {
  getState: () => TerminalShellSettingState;
  subscribe: (listener: () => void) => () => void;
  setDraft: (value: string) => void;
  syncSavedShell: (savedShell: string | null) => void;
  refreshShellInfo: () => Promise<TerminalShellInfo | null>;
  save: () => Promise<boolean>;
  browse: () => Promise<boolean>;
  resetToAuto: () => Promise<boolean>;
}

const INVALID_SHELL_CONTROL_CHARS = /[\0\r\n]/;

// Validates and normalizes a user-entered terminal shell path against the Rust boundary rules.
export function validateTerminalShellInput(
  raw: string,
): TerminalShellValidationResult {
  if (INVALID_SHELL_CONTROL_CHARS.test(raw)) {
    return {
      ok: false,
      reason: "controlChars",
      errorKey: "settings.general.terminalShell.errorControlChars",
    };
  }

  const normalized = normalizePathInput(raw);
  if (normalized === null) {
    return { ok: true, value: null };
  }

  // Count Unicode scalar values to match Rust `str::chars().count()` exactly.
  if (Array.from(normalized).length > MAX_TERMINAL_SHELL_CHARS) {
    return {
      ok: false,
      reason: "tooLong",
      errorKey: "settings.general.terminalShell.errorTooLong",
    };
  }

  return { ok: true, value: normalized };
}

// Determines whether a draft value differs from the persisted setting after safe normalization.
function computeIsDirty(draft: string, savedShell: string | null): boolean {
  const checked = validateTerminalShellInput(draft);
  return checked.ok ? checked.value !== savedShell : true;
}

// Builds the initial controller state snapshot from the currently saved setting.
function createInitialState(
  initialSaved: string | null,
): TerminalShellSettingState {
  return {
    draft: initialSaved ?? "",
    savedShell: initialSaved,
    isDirty: false,
    saving: false,
    picking: false,
    loadingInfo: false,
    shellInfo: null,
    errorKey: null,
    savedNotice: false,
  };
}

// Produces the rollback state patch when host settings persistence fails or rejects.
function buildSaveFailurePatch(
  draft: string,
  currentSaved: string | null,
): Partial<TerminalShellSettingState> {
  return {
    saving: false,
    savedShell: currentSaved,
    isDirty: computeIsDirty(draft, currentSaved),
    errorKey: "settings.general.terminalShell.errorSaveFailed",
    savedNotice: false,
  };
}

// Handles native file picking, client boundary validation, and persistence for one picked shell path.
async function runBrowseFlow(params: {
  deps: TerminalShellSettingDeps;
  getState: () => TerminalShellSettingState;
  updateState: (partial: Partial<TerminalShellSettingState>) => void;
  commitValue: (
    value: string | null,
    nextDraftOnSuccess: string,
  ) => Promise<boolean>;
}): Promise<boolean> {
  const { deps, getState, updateState, commitValue } = params;
  if (getState().saving || getState().picking) return false;
  updateState({ picking: true, errorKey: null, savedNotice: false });

  let picked: string | null = null;
  try {
    picked = await deps.pickTerminalShell();
  } catch {
    updateState({
      picking: false,
      errorKey: "settings.general.terminalShell.errorSaveFailed",
    });
    return false;
  }

  updateState({ picking: false });
  if (picked === null) return false;

  const validated = validateTerminalShellInput(picked);
  if (!validated.ok) {
    updateState({
      draft: picked,
      isDirty: true,
      errorKey: validated.errorKey,
      savedNotice: false,
    });
    return false;
  }

  const nextDraft = validated.value ?? "";
  updateState({
    draft: nextDraft,
    isDirty: computeIsDirty(nextDraft, getState().savedShell),
  });
  return commitValue(validated.value, nextDraft);
}

// Creates a framework-agnostic controller coordinating shell validation, native picking, save/rollback, and info refresh.
export function createTerminalShellSettingController(
  deps: TerminalShellSettingDeps,
): TerminalShellSettingController {
  let state = createInitialState(deps.getSavedShell());
  let infoRequestSeq = 0;
  const listeners = new Set<() => void>();

  // Applies a partial state update and notifies subscribed views.
  const updateState = (partial: Partial<TerminalShellSettingState>): void => {
    state = { ...state, ...partial };
    for (const listener of listeners) {
      listener();
    }
  };

  // Refreshes effective shell resolution info from the host, ignoring stale in-flight responses.
  const refreshShellInfo = async (): Promise<TerminalShellInfo | null> => {
    const seq = ++infoRequestSeq;
    updateState({ loadingInfo: true });
    try {
      const info = await deps.getTerminalShellInfo();
      if (seq === infoRequestSeq) {
        updateState({ shellInfo: info, loadingInfo: false });
      }
      return info;
    } catch {
      if (seq === infoRequestSeq) {
        updateState({ loadingInfo: false });
      }
      return null;
    }
  };

  // Persists one already-validated shell value, syncing draft/saved state and refreshing host resolution info.
  const commitValidatedValue = async (
    value: string | null,
    nextDraftOnSuccess: string,
  ): Promise<boolean> => {
    updateState({ saving: true, errorKey: null, savedNotice: false });
    try {
      const ok = await deps.saveShell(value);
      const currentSaved = deps.getSavedShell();
      if (!ok) {
        updateState(buildSaveFailurePatch(state.draft, currentSaved));
        return false;
      }
      updateState({
        saving: false,
        savedShell: currentSaved,
        draft: nextDraftOnSuccess,
        isDirty: false,
        errorKey: null,
        savedNotice: true,
      });
      await refreshShellInfo();
      return true;
    } catch {
      updateState(buildSaveFailurePatch(state.draft, deps.getSavedShell()));
      return false;
    }
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setDraft: (value) => {
      updateState({
        draft: value,
        isDirty: computeIsDirty(value, state.savedShell),
        errorKey: null,
        savedNotice: false,
      });
    },
    syncSavedShell: (savedShell) => {
      if (savedShell === state.savedShell) return;
      const nextDraft = state.isDirty ? state.draft : (savedShell ?? "");
      updateState({
        savedShell,
        draft: nextDraft,
        isDirty: computeIsDirty(nextDraft, savedShell),
      });
    },
    refreshShellInfo,
    save: async () => {
      if (state.saving || state.picking) return false;
      const validated = validateTerminalShellInput(state.draft);
      if (!validated.ok) {
        updateState({ errorKey: validated.errorKey, savedNotice: false });
        return false;
      }
      return commitValidatedValue(validated.value, validated.value ?? "");
    },
    browse: () =>
      runBrowseFlow({
        deps,
        getState: () => state,
        updateState,
        commitValue: commitValidatedValue,
      }),
    resetToAuto: async () => {
      if (state.saving || state.picking) return false;
      return commitValidatedValue(null, "");
    },
  };
}
