/**
 * Unified masked-secret editor UI backed by `secretFieldModel` (`keep | set | clear`),
 * reused across Provider Instance credentials, sensitive env vars, and External MCP forms.
 */

import { cn } from "cn";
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
import {
  beginReplaceSecret,
  cancelSecretEdit,
  markClearSecret,
  type SecretFieldDraft,
  updateSecretInputValue,
} from "./secretFieldModel";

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

  const handleReplace = () => {
    setRevealed(false);
    onChange(beginReplaceSecret(draft));
  };

  const handleClear = () => {
    setRevealed(false);
    onChange(markClearSecret(draft));
  };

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
        className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono text-xs text-muted-foreground"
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
          className="text-destructive-surface-foreground hover:text-destructive-surface-foreground"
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
          className="font-mono text-sm"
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
        <FormFieldDescription className="text-xs">{hint}</FormFieldDescription>
      ) : null}
    </FormField>
  );
}
