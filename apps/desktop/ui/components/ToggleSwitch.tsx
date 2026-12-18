/**
 * Accessible semantic-token toggle switch backed by CLI-owned `@/components/ui/switch`.
 * Preserves Pamu's concise `ToggleSwitchProps` interface and stops click propagation when nested inside clickable rows.
 */

import { cn } from "cn";
import { Switch } from "@/components/ui/switch";

export interface ToggleSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: "default" | "sm";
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
  size = "default",
  ariaLabel,
  id,
  testId,
  className,
}: ToggleSwitchProps) {
  return (
    <Switch
      id={id}
      size={size}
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
      className={cn(
        "cursor-pointer border-0 p-px data-checked:bg-primary data-unchecked:bg-primary/30 dark:data-checked:bg-primary dark:data-unchecked:bg-primary/30",
        size === "sm"
          ? "data-[size=sm]:h-4 data-[size=sm]:w-7 [&_[data-slot=switch-thumb]]:size-3.5 [&_[data-slot=switch-thumb]]:bg-primary-foreground [&_[data-slot=switch-thumb]]:data-checked:translate-x-[calc(100%-2px)]"
          : "data-[size=default]:h-[18px] data-[size=default]:w-8 [&_[data-slot=switch-thumb]]:size-4 [&_[data-slot=switch-thumb]]:bg-primary-foreground [&_[data-slot=switch-thumb]]:data-checked:translate-x-[calc(100%-2px)]",
        className,
      )}
    />
  );
}
