/**
 * Accessible semantic-token toggle switch built directly on `@base-ui/react/switch`.
 * Preserves Pamu's concise `ToggleSwitchProps` interface, avoids conflicting dark-mode thumb overrides,
 * and stops click propagation when nested inside clickable rows.
 */

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";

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

// Renders a keyboard-accessible switch backed directly by Base UI Switch with pure DESIGN.md semantic tokens.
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
    <SwitchPrimitive.Root
      id={id}
      data-slot="switch"
      data-size={size}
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
        "peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-0 p-px transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:ring-2 focus-visible:ring-ring data-checked:bg-switch-track-on not-data-disabled:data-checked:hover:bg-primary-hover data-unchecked:bg-switch-track-off not-data-disabled:data-unchecked:hover:bg-foreground/55 data-disabled:cursor-not-allowed data-disabled:opacity-50",
        size === "sm" ? "h-4 w-7" : "h-[18px] w-8",
        className,
      )}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block rounded-full bg-switch-thumb shadow-xs ring-0 transition-transform motion-reduce:transition-none dark:ring-1 dark:ring-background/25 data-unchecked:translate-x-0",
          size === "sm"
            ? "size-3.5 data-checked:translate-x-[calc(100%-2px)]"
            : "size-4 data-checked:translate-x-[calc(100%-2px)]",
        )}
      />
    </SwitchPrimitive.Root>
  );
}
