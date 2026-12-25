/**
 * Shared presentational layout for path-style rows in Settings -> General: label, one-line
 * description, optional reset, a single input line with Browse and Save, and inline feedback.
 */

import { cn } from "cn";
import { AlertTriangle, Check } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Button } from "@/components/Button";
import {
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";

export interface PathSettingFieldProps {
  /** Row test id; control test ids derive from `testIdPrefix`. */
  testId: string;
  testIdPrefix: string;
  label: string;
  description: string;
  value: string;
  placeholder: string;
  busy: boolean;
  saving: boolean;
  isDirty: boolean;
  canReset: boolean;
  resetLabel: string;
  saveLabel: string;
  browseLabel?: string;
  errorMessage: string | null;
  savedMessage: string | null;
  highlighted?: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onReset: () => void;
  onBrowse?: () => void;
  children?: ReactNode;
}

// Renders one flat path setting with all controls visible on a single input line.
export function PathSettingField({
  testId,
  testIdPrefix,
  label,
  description,
  value,
  placeholder,
  busy,
  saving,
  isDirty,
  canReset,
  resetLabel,
  saveLabel,
  browseLabel,
  errorMessage,
  savedMessage,
  highlighted = false,
  onChange,
  onSave,
  onReset,
  onBrowse,
  children,
}: PathSettingFieldProps) {
  const inputId = useId();
  const helperId = useId();
  const errorId = useId();
  const describedBy = errorMessage ? `${helperId} ${errorId}` : helperId;

  return (
    <FormField
      data-testid={testId}
      data-invalid={errorMessage !== null}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "gap-2.5 px-4 py-3 transition-colors",
        highlighted && "bg-selected",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <FieldContent className="min-w-0">
          <FormFieldLabel htmlFor={inputId}>{label}</FormFieldLabel>
          <FormFieldDescription id={helperId}>
            {description}
          </FormFieldDescription>
        </FieldContent>
        {canReset && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={`${testIdPrefix}-reset`}
            disabled={busy}
            onClick={onReset}
            className="text-muted-foreground"
          >
            {resetLabel}
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          data-testid={`${testIdPrefix}-input`}
          type="text"
          disabled={busy}
          value={value}
          aria-invalid={errorMessage !== null}
          aria-describedby={describedBy}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter" && isDirty && !busy) {
              event.preventDefault();
              onSave();
            }
          }}
          className={cn(
            "h-8 min-w-0 flex-1 rounded-lg border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground",
            errorMessage && "border-destructive",
          )}
        />
        {browseLabel && onBrowse && (
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid={`${testIdPrefix}-browse`}
            disabled={busy}
            onClick={onBrowse}
          >
            {browseLabel}
          </Button>
        )}
        {isDirty && (
          <Button
            type="button"
            variant="default"
            size="default"
            data-testid={`${testIdPrefix}-save`}
            disabled={busy}
            onClick={onSave}
          >
            {saving && <AppSpinner data-icon="inline-start" />}
            {saveLabel}
          </Button>
        )}
      </div>

      {children}

      {errorMessage && (
        <StatusAlert
          id={errorId}
          tone="destructive"
          data-testid={`${testIdPrefix}-error`}
          icon={<AlertTriangle />}
          description={errorMessage}
        />
      )}

      {savedMessage && !errorMessage && (
        <p
          data-testid={`${testIdPrefix}-saved-notice`}
          role="status"
          className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{savedMessage}</span>
        </p>
      )}
    </FormField>
  );
}
