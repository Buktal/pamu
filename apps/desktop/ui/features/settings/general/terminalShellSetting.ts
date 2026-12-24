/**
 * Boundary validation and controller binding for Settings -> General default terminal shell.
 * Mirrors Rust `core/src/terminal/shell.rs::normalize_terminal_shell_input` and `MAX_TERMINAL_SHELL_CHARS`.
 */
import {
  MAX_TERMINAL_SHELL_CHARS,
  type TerminalShellInfo,
} from "@pamu/contracts";
import { getTerminalShellInfo, pickTerminalShell } from "@/agent/shell";
import { normalizePathInput, useSettingsStore } from "@/state";
import {
  createPathSettingController,
  type PathSettingController,
  type PathSettingState,
} from "./pathSettingController";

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

export type TerminalShellSettingState = PathSettingState<
  TerminalShellInfo,
  TerminalShellErrorKey
>;

export type TerminalShellSettingController = PathSettingController<
  TerminalShellInfo,
  TerminalShellErrorKey
>;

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

// Creates a framework-agnostic controller coordinating shell validation, native picking, save/rollback, and info refresh.
export function createTerminalShellSettingController(): TerminalShellSettingController {
  return createPathSettingController<TerminalShellInfo, TerminalShellErrorKey>({
    readSaved: () => useSettingsStore.getState().settings.terminalShell,
    validate: validateTerminalShellInput,
    persist: (value) => useSettingsStore.getState().setTerminalShell(value),
    pickPath: pickTerminalShell,
    loadInfo: getTerminalShellInfo,
    saveFailedErrorKey: "settings.general.terminalShell.errorSaveFailed",
  });
}
