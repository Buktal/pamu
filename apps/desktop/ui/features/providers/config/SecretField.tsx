/**
 * Deep module owning zero-echo secret field state, 3-state patch compilation (`keep | set | clear`),
 * pure draft transitions, and the unified masked-secret editor UI reused across OpenCode password,
 * Antigravity API key, and sensitive environment variable rows.
 */

import type { SecretFieldPatch } from "@pamu/contracts";
import { Eye, EyeOff, Lock, RotateCcw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { cn } from "@/lib/utils";

export interface SecretFieldDraft {
  hasStoredSecret: boolean;
  mode: "keep" | "set" | "clear";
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

export interface SecretFieldProps {
  draft: SecretFieldDraft;
  onChange: (next: SecretFieldDraft) => void;
  disabled?: boolean;
  compact?: boolean;
  id?: string;
  label?: string;
  hint?: string;
  ariaLabel?: string;
  placeholder?: string;
  maskedBadgeTestId?: string;
  replaceTestId?: string;
  clearTestId?: string;
  keepTestId?: string;
  clearPendingTestId?: string;
  inputTestId?: string;
  toggleRevealTestId?: string;
  className?: string;
}

// Renders the 3-state zero-echo secret control (stored masked pill, pending-clear banner, or revealable password input).
export function SecretField({
  draft,
  onChange,
  disabled = false,
  compact = false,
  id,
  label,
  hint,
  ariaLabel,
  placeholder,
  maskedBadgeTestId,
  replaceTestId,
  clearTestId,
  keepTestId,
  clearPendingTestId,
  inputTestId,
  toggleRevealTestId,
  className,
}: SecretFieldProps) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);

  const isStoredKeep = draft.hasStoredSecret && draft.mode === "keep";
  const isStoredClear = draft.hasStoredSecret && draft.mode === "clear";
  // Only reveal freshly typed user input; stored secret states never expose a revealable buffer.
  const inputRevealed = revealed && !isStoredKeep && !isStoredClear;
  const resolvedPlaceholder =
    placeholder ?? t("provider.secretEnterNewPlaceholder");

  // Switches stored secret into overwrite mode with visibility reset to masked.
  const handleReplace = () => {
    setRevealed(false);
    onChange(beginReplaceSecret(draft));
  };

  // Marks stored secret for removal on save and hides any transient reveal state.
  const handleClear = () => {
    setRevealed(false);
    onChange(markClearSecret(draft));
  };

  // Cancels a pending replacement or clear edit and returns to `keep` mode.
  const handleKeep = () => {
    setRevealed(false);
    onChange(cancelSecretEdit(draft));
  };

  const control = isStoredKeep ? (
    <div
      className={cn(
        "flex min-w-0 items-center justify-between gap-2 border border-border-subtle bg-surface",
        compact ? "flex-1 rounded-md px-2.5 py-1" : "rounded-lg px-3 py-1.5",
      )}
    >
      <span
        data-testid={maskedBadgeTestId}
        className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono text-ui-xs text-muted-foreground"
      >
        <Lock className="size-3 shrink-0" />
        <span className="truncate">{t("provider.secretSavedMasked")}</span>
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={replaceTestId}
          disabled={disabled}
          onClick={handleReplace}
        >
          {t("provider.secretReplace")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={clearTestId}
          disabled={disabled}
          onClick={handleClear}
          className="text-destructive hover:text-destructive"
        >
          {t("provider.secretClear")}
        </Button>
      </div>
    </div>
  ) : isStoredClear ? (
    <StatusAlert
      tone="warning"
      density="compact"
      data-testid={clearPendingTestId}
      description={t("provider.secretWillClear")}
      action={
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={keepTestId}
          disabled={disabled}
          onClick={handleKeep}
        >
          <RotateCcw data-icon="inline-start" />
          {t("provider.secretKeep")}
        </Button>
      }
      className={cn(
        "items-center",
        compact ? "min-w-0 flex-1 rounded-md py-1" : "py-1.5",
      )}
    />
  ) : (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <AppInputGroup className={cn("h-8 flex-1", compact && "rounded-md")}>
        <AppInputGroupInput
          id={id}
          type={inputRevealed ? "text" : "password"}
          autoComplete="off"
          aria-label={ariaLabel ?? label}
          data-testid={inputTestId}
          disabled={disabled}
          value={draft.inputValue}
          onChange={(event) =>
            onChange(updateSecretInputValue(draft, event.target.value))
          }
          placeholder={resolvedPlaceholder}
          className="font-mono text-ui-sm"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            disabled={disabled}
            data-testid={toggleRevealTestId}
            aria-label={
              inputRevealed
                ? t("provider.secretHideValue")
                : t("provider.secretShowValue")
            }
            aria-pressed={inputRevealed}
            onClick={() => setRevealed((prev) => !prev)}
            className="text-muted-foreground hover:text-foreground"
          >
            {inputRevealed ? <EyeOff /> : <Eye />}
          </InputGroupButton>
        </InputGroupAddon>
      </AppInputGroup>
      {draft.hasStoredSecret && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={keepTestId}
          disabled={disabled}
          onClick={handleKeep}
          className="shrink-0 text-muted-foreground"
        >
          {t("provider.secretKeep")}
        </Button>
      )}
    </div>
  );

  if (compact && !label) {
    return (
      <div className={cn("flex min-w-0 flex-1 items-center", className)}>
        {control}
      </div>
    );
  }

  return (
    <FormField className={className}>
      {label ? (
        <FormFieldLabel
          htmlFor={isStoredKeep || isStoredClear ? undefined : id}
        >
          {label}
        </FormFieldLabel>
      ) : null}
      {control}
      {hint ? (
        <FormFieldDescription className="text-ui-xs">
          {hint}
        </FormFieldDescription>
      ) : null}
    </FormField>
  );
}
