/**
 * Calm right-aligned numeric `px` input for Appearance typography settings (12–20px).
 * Commits clamped integer drafts on Enter or blur, reverts on Escape, and surfaces a
 * quiet ghost Reset action solely when the persisted value differs from the default.
 */

import { clamp } from "es-toolkit";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";

// Parses and clamps a numeric font-size input draft, returning null when non-numeric.
export function parseClampedFontSizeDraft(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(clamp(parsed, min, max));
}

interface FontSizeNumberControlProps {
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  ariaLabel: string;
  testIdPrefix: string;
  onCommit: (next: number) => unknown;
}

// Controlled numeric font-size input without flanking stepper chrome.
export function FontSizeNumberControl({
  value,
  min,
  max,
  defaultValue,
  ariaLabel,
  testIdPrefix,
  onCommit,
}: FontSizeNumberControlProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commitDraft = () => {
    const parsed = parseClampedFontSizeDraft(draft, min, max);
    if (parsed === null) {
      setDraft(String(value));
      return;
    }
    setDraft(String(parsed));
    if (parsed !== value) {
      void onCommit(parsed);
    }
  };

  return (
    <div className="flex items-center justify-end gap-2">
      {value !== defaultValue && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`${testIdPrefix}-reset`}
          onClick={() => void onCommit(defaultValue)}
          className="text-muted-foreground"
        >
          {t("settings.fontSizeResetAction")}
        </Button>
      )}
      <div className="relative w-28">
        <Input
          id={inputId}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          aria-label={ariaLabel}
          data-testid={`${testIdPrefix}-input`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commitDraft();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(String(value));
            }
          }}
          className="h-8 w-full rounded-lg border-input-border bg-input pr-8 text-right font-mono text-base tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-sm text-subtle-foreground">
          px
        </span>
      </div>
    </div>
  );
}
