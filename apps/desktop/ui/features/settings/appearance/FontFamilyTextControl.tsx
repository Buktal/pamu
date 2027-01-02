/**
 * Calm text input for custom UI, code, and terminal font-family preferences.
 * Commits normalized values strictly on Enter or blur (never per keystroke, avoiding terminal flicker),
 * reverts on Escape, resets to default stack when cleared, and validates against the strict allowlist.
 */

import { MAX_FONT_FAMILY_CHARS } from "@pamu/contracts";
import { cn } from "cn";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { useFontFamilyField } from "./useFontFamilyField";

export interface FontFamilyTextControlProps {
  value: string | null;
  placeholder: string;
  ariaLabel: string;
  testIdPrefix: string;
  onCommit: (next: string | null) => unknown;
}

// Controlled custom font-family input committing solely on blur or Enter with inline validation feedback.
export function FontFamilyTextControl({
  value,
  placeholder,
  ariaLabel,
  testIdPrefix,
  onCommit,
}: FontFamilyTextControlProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const errorId = useId();
  const field = useFontFamilyField({ value, onCommit });

  const errorMessage =
    field.errorKey === "too_long"
      ? t("settings.fontFamilyErrorTooLong", { max: MAX_FONT_FAMILY_CHARS })
      : field.errorKey === "invalid_chars"
        ? t("settings.fontFamilyErrorInvalidChars")
        : null;

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center justify-end gap-2">
        {value !== null && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`${testIdPrefix}-reset`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={field.handleReset}
            className="text-muted-foreground"
          >
            {t("settings.fontSizeResetAction")}
          </Button>
        )}
        <Input
          id={inputId}
          type="text"
          spellCheck={false}
          autoComplete="off"
          aria-label={ariaLabel}
          aria-invalid={errorMessage !== null}
          aria-describedby={errorMessage ? errorId : undefined}
          data-testid={`${testIdPrefix}-input`}
          placeholder={placeholder}
          value={field.draft}
          onChange={(event) => field.handleChange(event.target.value)}
          onBlur={field.handleBlur}
          onKeyDown={(event) =>
            field.handleKeyDown({
              key: event.key,
              isComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
              preventDefault: () => event.preventDefault(),
            })
          }
          className={cn(
            "h-8 w-56 rounded-lg border-input-border bg-input text-base sm:w-64",
            errorMessage &&
              "border-destructive focus-visible:border-destructive focus-visible:ring-destructive/30",
          )}
        />
      </div>
      {errorMessage && (
        <p
          id={errorId}
          role="alert"
          data-testid={`${testIdPrefix}-error`}
          className="max-w-64 text-right text-xs text-destructive-surface-foreground"
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
}
