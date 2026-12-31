/**
 * Accessible semantic-token toggle switch composed over the CLI-owned `@/components/ui/switch` primitive.
 * Preserves Pamu's concise `ToggleSwitchProps` interface and stops click propagation inside clickable rows.
 */

import type { AriaAttributes } from "react";
import { Switch } from "@/components/ui/switch";
import { useFormFieldA11y } from "@/lib/formFieldContext";

export interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: "default" | "sm";
  ariaLabel: string;
  "aria-describedby"?: string;
  "aria-invalid"?: AriaAttributes["aria-invalid"];
  id?: string;
  testId?: string;
  className?: string;
}

// Renders a keyboard-accessible switch backed by `@/components/ui/switch` with click isolation and FormField ARIA wiring.
export function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled = false,
  size = "default",
  ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  id,
  testId,
  className,
}: ToggleSwitchProps) {
  const fieldA11y = useFormFieldA11y({
    id,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  });
  return (
    <Switch
      size={size}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className}
      {...fieldA11y}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onCheckedChange={(nextChecked) => {
        if (!disabled) onCheckedChange(nextChecked);
      }}
    />
  );
}
