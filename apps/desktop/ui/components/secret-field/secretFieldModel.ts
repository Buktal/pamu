/**
 * Pure zero-echo secret field state machine and 3-state patch compiler (`keep | set | clear`)
 * shared across Provider Instance credentials, sensitive env vars, and External MCP secrets.
 */

import type { SecretFieldPatch } from "@pamu/contracts";

export type SecretEditMode = "keep" | "set" | "clear";

export interface SecretFieldDraft {
  hasStoredSecret: boolean;
  mode: SecretEditMode;
  inputValue: string;
}

// Initializes a zero-echo SecretFieldDraft from a secret-free opaque reference.
export function createSecretFieldDraft(
  secretRef: string | null | undefined,
): SecretFieldDraft {
  return {
    hasStoredSecret: Boolean(secretRef && secretRef.trim().length > 0),
    mode: "keep",
    inputValue: "",
  };
}

// Compiles a SecretFieldDraft into a 3-state SecretFieldPatch (`keep | set | clear`) without echoing stored values.
export function compileSecretFieldPatch(
  draft: SecretFieldDraft,
): SecretFieldPatch {
  if (draft.mode === "clear") {
    return { action: "clear" };
  }
  if (draft.mode === "set") {
    const value = draft.inputValue.trim();
    if (value.length > 0) {
      return { action: "set", value };
    }
    return draft.hasStoredSecret ? { action: "keep" } : { action: "clear" };
  }
  return { action: "keep" };
}

// Transitions a stored secret draft into explicit overwrite mode with a blank input buffer.
export function beginReplaceSecret(draft: SecretFieldDraft): SecretFieldDraft {
  return {
    ...draft,
    mode: "set",
    inputValue: "",
  };
}

// Marks a stored secret draft for explicit removal on save while wiping any typed input.
export function markClearSecret(draft: SecretFieldDraft): SecretFieldDraft {
  return {
    ...draft,
    mode: "clear",
    inputValue: "",
  };
}

// Cancels a pending replacement or clear operation and restores untouched `keep` mode.
export function cancelSecretEdit(draft: SecretFieldDraft): SecretFieldDraft {
  return {
    ...draft,
    mode: "keep",
    inputValue: "",
  };
}

// Records new secret text entered by the user and switches the draft into `set` mode.
export function updateSecretInputValue(
  draft: SecretFieldDraft,
  value: string,
): SecretFieldDraft {
  return {
    ...draft,
    mode: "set",
    inputValue: value,
  };
}
