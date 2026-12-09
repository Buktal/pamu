/**
 * Accessible semantic-token toggle switch backed by CLI-owned `@/components/ui/switch`.
 * Preserves Pamu's concise `ToggleSwitchProps` interface and stops click propagation when nested inside clickable rows.
 */

import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  id?: string;
  testId?: string;
  className?: string;
}

// Renders a keyboard-accessible switch backed by Base UI Switch with DESIGN.md semantic tokens.
export function ToggleSwitch({
  checked,
  onCheckedChange,
  disabled = false,
  ariaLabel,
  id,
  testId,
  className,
}: ToggleSwitchProps) {
  return (
    <Switch
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onCheckedChange={(nextChecked) => {
        if (!disabled) onCheckedChange(nextChecked);
      }}
      className={cn("cursor-pointer", className)}
    />
  );
}
